/**
 * Opt-in link between a research loop and a researcher-pool registry project
 * (#28–#38, #42). A linked loop keeps the engine's write-ahead turns, markers,
 * dispatch ledger, capability holds and approval gates, and adds:
 *
 *   - a roster snapshot and a nonce in every "Next" (#28, #35);
 *   - v2 assignment envelopes addressed to stable researcher IDs (#35);
 *   - the shared scheduler and per-conversation leases, with the fencing token
 *     checked right before every send (#36);
 *   - no new dispatch while a coordinator rollover is in progress (#31);
 *   - independent Drive delivery receipts (#37);
 *   - receipts sent to the coordinator and the master register gate before the
 *     next "Next" (#38).
 *
 * Unlinked projects never reach this code. Everything here is pure or takes
 * its ports as arguments; the engine owns state and persistence.
 */
import type { DeliveryReportV2 } from '../orchestration/assignmentProtocol';
import { ASSIGNMENT_PROTOCOL } from '../orchestration/assignmentProtocol';
import type { DeliveryCheck, DeliveryReceipt, DriveReadPort } from '../orchestration/deliveryReceipt';
import type { LeaseStore } from '../orchestration/leases';
import { DEFAULT_MASTER_TEMPLATE, renderMasterPrompt, type PromptLibrary, type PromptVersion } from '../orchestration/promptLibrary';
import type { SheetsReadPort } from '../orchestration/registerGate';
import type { RegistryProject, ResearcherAgent, RosterSnapshot } from '../orchestration/registry';
import type { RegistryStore } from '../orchestration/RegistryStore';
import type { RolloverManager } from '../orchestration/rollover';
import { DEFAULT_SCHEDULER_CONFIG, type SchedulerConfig, type SchedulerStateStore } from '../orchestration/scheduler';
import type { VerifyResult } from './DriveVerifier';
import { driveFolderUrl } from './identity';
import type { LoopAssignment, PublicationReport, VerifiedArtifact } from './types';

export interface LoopOrchestrationDeps {
  registry: RegistryStore;
  scheduler: { store: SchedulerStateStore; config?: SchedulerConfig; poolId?: string };
  leases: LeaseStore;
  /** Read-only Drive access for baselines and receipts. */
  drive: DriveReadPort;
  /** Read-only Sheets access for the master register gate. */
  sheets: SheetsReadPort;
  /** Without it, "Next" is never held for a rollover (tests, or no rollover support). */
  rollover?: Pick<RolloverManager, 'isFrozen' | 'get' | 'begin' | 'captureConversation' | 'prepareHandoff' | 'handoffText' | 'recordSubmit' | 'reconcileSubmit' | 'verify' | 'activate' | 'rollback'>;
  /** Master prompt versions (#30); the built-in template is used when absent or unset. */
  prompts?: Pick<PromptLibrary, 'resolve'>;
  /** This worker's lease holder identity (opaque, local). */
  holder?: string;
  /** Random source for wave nonces (deterministic in tests). */
  random?: () => number;
}

export const schedulerConfigOf = (d: LoopOrchestrationDeps): SchedulerConfig => d.scheduler.config ?? DEFAULT_SCHEDULER_CONFIG;

/** Lease time: the research timeout plus a margin; renewed while the research runs. */
export const leaseTtl = (researchTimeoutMs: number) => researchTimeoutMs + 10 * 60_000;

/** Why a registry project cannot drive this loop, or undefined. */
export function linkProblem(rp: RegistryProject | undefined, coordinatorUrl: string, sameConversation: (a: string, b: string) => boolean): string | undefined {
  if (!rp) return 'No such researcher-pool project.';
  if (rp.archived) return 'That researcher-pool project is archived.';
  if (!sameConversation(rp.coordinator.active.conversationUrl, coordinatorUrl)) return "The pool's active coordinator is not this loop's coordinator conversation. Use Replace coordinator to change it.";
  if (!rp.drive.folderId) return 'The pool has no authorized Drive folder.';
  if (!rp.drive.registerSpreadsheetId || !rp.drive.registerRange) return 'The pool has no master register (spreadsheet and range): "Next" could never pass the register gate.';
  if (!rp.researchers.some((r) => r.enabled && r.conversationUrl)) return 'The pool has no enabled researcher with a conversation.';
  return undefined;
}

/** The master prompt version to brief the coordinator with. */
export async function masterPromptVersion(d: LoopOrchestrationDeps, projectId: string, now: number): Promise<PromptVersion> {
  const v = await d.prompts?.resolve(projectId);
  return v ?? { kind: 'version', id: 'builtin#1', scope: 'global', version: 1, schema: 1, template: DEFAULT_MASTER_TEMPLATE, digest: 'builtin', createdAt: now };
}

/** The one-time protocol briefing that precedes a linked loop's first "Next" (per coordinator generation). */
export function briefing(v: PromptVersion, rp: RegistryProject, roster: RosterSnapshot, pending: { assignmentId: string; agentId: string; waveId: string }[]): string {
  const rendered = renderMasterPrompt(v, { project: rp, roster, pending, governanceLinks: [] });
  return [`This project now uses the ${ASSIGNMENT_PROTOCOL} assignment protocol with a researcher pool.`, '', rendered.text].join('\n');
}

/** The research prompt for one v2 assignment. The document must carry the assignment ID: the receipt checks it. */
export function researcherPrompt(
  a: { assignmentId: string; agentId: string; waveId: string; wave: number; objective: string; prompt: string; deliverables: string[]; expectedFile: string; driveFolderId: string; evidenceIds: string[]; completionRequirements: string[] },
  r: Pick<ResearcherAgent, 'label' | 'role'>,
  marker: string,
  documentFormat?: string,
): string {
  const report = { type: 'delivery_receipt', assignment_id: a.assignmentId, agent_id: a.agentId, wave_id: a.waveId, document_title: a.expectedFile, drive_url: 'https://docs.google.com/document/d/…', file_id: '…', evidence_ids: a.evidenceIds, status: 'published' };
  return [
    `[Assignment ${a.assignmentId} · wave ${a.waveId} (${a.wave}) · ${r.label} · ref ${marker}]`,
    ...(r.role ? [`Your role: ${r.role}`] : []),
    ...(a.objective ? [`Objective: ${a.objective}`] : []),
    '',
    a.prompt,
    '',
    '---',
    ...(a.deliverables.length ? [`Deliverables: ${a.deliverables.join('; ')}`] : []),
    ...(a.completionRequirements.length ? [`Completion requirements: ${a.completionRequirements.join('; ')}`] : []),
    ...(documentFormat ? [`Document format: ${documentFormat}`] : []),
    'When the research is complete:',
    `1. Publish it with your Google Drive integration as one Google Doc named exactly "${a.expectedFile}" in this folder: ${driveFolderUrl(a.driveFolderId)}`,
    `2. Write the assignment ID ${a.assignmentId}${a.evidenceIds.length ? ` and the evidence IDs ${a.evidenceIds.join(', ')}` : ''} in the document.`,
    '3. End your reply with this JSON block, filled in with the real document title, URL and file id:',
    '```json',
    JSON.stringify(report),
    '```',
    'If you could not publish, set "status" to "failed" and say why. Do not report a document that does not exist.',
  ].join('\n');
}

export function researcherFollowup(a: Pick<LoopAssignment, 'expectedFile' | 'driveFolderId'> & { v2: { assignmentId: string } }, marker: string, problem: string): string {
  return [
    `[Assignment ${a.v2.assignmentId} · ref ${marker}]`,
    `The document for assignment ${a.v2.assignmentId} could not be verified in Google Drive: ${problem}`,
    `Please publish it now as a Google Doc named exactly "${a.expectedFile}" in ${driveFolderUrl(a.driveFolderId)}, with the assignment ID written in it, then reply with the delivery_receipt JSON block (assignment_id, agent_id, wave_id, document_title, drive_url, file_id, evidence_ids, status).`,
  ].join('\n');
}

/** The v2 report, shown where the legacy report is shown. */
export function legacyReport(r: DeliveryReportV2): PublicationReport {
  return { ...(r.waveId && { researchId: r.waveId }), ...(r.agentId && { agent: r.agentId }), ...(r.title && { title: r.title }), ...(r.url && { url: r.url }), ...(r.fileId && { fileId: r.fileId }), status: r.status };
}

export function artifactOf(r: DeliveryReceipt): VerifiedArtifact {
  return {
    fileId: r.fileId,
    name: r.name,
    mimeType: r.mimeType,
    webViewLink: `https://docs.google.com/document/d/${r.fileId}/edit`,
    modifiedTime: r.revision.modifiedTime,
    method: r.method,
    content: r.content,
    ...(r.contentChars !== undefined && { contentChars: r.contentChars }),
    verifiedAt: r.verifiedAt,
  };
}

/** A receipt check in the shape the engine's verification loop already handles. */
export function asVerifyResult(c: DeliveryCheck): VerifyResult & { receipt?: DeliveryReceipt } {
  switch (c.status) {
    case 'verified':
      return { status: 'verified', artifact: artifactOf(c.receipt), notes: c.notes, receipt: c.receipt };
    case 'missing':
      return { status: 'missing', message: c.message };
    case 'ambiguous':
      return { status: 'ambiguous', message: c.message, candidates: c.candidates };
    case 'rejected':
      return { status: 'rejected', message: c.message };
    case 'inaccessible':
      return { status: 'error', message: c.message, auth: c.reason === 'auth' || c.reason === 'denied' };
  }
}

/**
 * Whether an assignment no longer holds the wave back: done, or (for an
 * optional researcher only) definitively failed or timed out. Required work
 * that is missing, uncertain or waiting always blocks (#21).
 */
export function resolvedForBarrier(a: LoopAssignment): boolean {
  if (a.status === 'completed') return true;
  return !!a.v2 && !a.v2.required && (a.status === 'failed' || a.status === 'timed_out');
}
