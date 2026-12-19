/**
 * Milestone 7: the continuous research loop (see docs/RESEARCH-LOOP.md).
 *
 * A ChatGPT conversation (the coordinator) hands out research assignments.
 * The extension types them into fixed Perplexity and Gemini conversations,
 * waits for each agent to publish its document to Google Drive, checks the
 * document in Drive itself, and only then sends "Next" to the coordinator.
 */

import type { OpsView } from './opsView';
import type { DeliveryReportV2 } from '../orchestration/assignmentProtocol';
import type { DeliveryReceipt as PoolReceipt, FolderBaseline } from '../orchestration/deliveryReceipt';
import type { RegisterRow } from '../orchestration/registerGate';
import type { RosterSnapshot } from '../orchestration/registry';

export const LOOP_AGENTS = ['perplexity', 'gemini'] as const;
export type LoopAgent = (typeof LOOP_AGENTS)[number];
/** The three chat sessions a loop drives. */
export type LoopSessionKey = 'coordinator' | LoopAgent;
export type LoopPlatform = 'chatgpt' | 'perplexity' | 'gemini';

export const SESSION_PLATFORM: Record<LoopSessionKey, LoopPlatform> = { coordinator: 'chatgpt', perplexity: 'perplexity', gemini: 'gemini' };
export const SESSION_LABEL: Record<LoopSessionKey, string> = { coordinator: 'ChatGPT', perplexity: 'Perplexity', gemini: 'Gemini' };

export interface LoopAgentConfig {
  /** The persistent conversation the agent's prompts go to. Never replaced by a new chat. */
  url?: string;
  role: string;
  enabled: boolean;
  /** Where the URL came from: typed by the user (wins) or proposed by the coordinator. */
  urlSource?: 'user' | 'coordinator';
}

export interface DriveVerificationSettings {
  /**
   * `metadata`: file exists, is not trashed, sits in the folder, is newer than the
   * assignment and is not empty (drive.metadata.readonly).
   * `content`: also reads the document text (drive.readonly) and checks its length.
   */
  mode: 'metadata' | 'content';
  /** With `content`: the document must have at least this many characters. */
  minChars: number;
  /** How long to keep checking Drive after an agent finished, before asking the user. */
  publicationTimeoutMs: number;
}

export interface LoopConfig {
  projectName: string;
  description?: string;
  coordinatorUrl: string;
  agents: Record<LoopAgent, LoopAgentConfig>;
  /** Google Drive folder id (parsed from a folder URL or typed). */
  driveFolderId?: string;
  driveFolderSource?: 'user' | 'coordinator';
  documentFormat?: string;
  workflowInstructions?: string;
  completionCriteria?: string;
  verification: DriveVerificationSettings;
  /** How long an agent may research before it is marked timed out. */
  researchTimeoutMs: number;
  /** How long the coordinator may take to answer. */
  coordinatorTimeoutMs: number;
  /** Delivery receipt and register policy for "Next" (#8, #37, #38; see ./legacyPool.ts). Absent: default receipt checks, no register. */
  deliveryGate?: DeliveryGateSettings;
}

export type LoopStatus = 'draft' | 'running' | 'paused' | 'awaiting_user' | 'completed' | 'stopped' | 'failed';

/** What the loop is doing, independent of whether it is paused. */
export type LoopPhase =
  | 'configured'
  | 'initializing'
  | 'confirming_config'
  | 'checking_sessions'
  | 'ready'
  | 'requesting_next'
  | 'researching'
  /** Linked projects (#42): verified receipts sent to the coordinator; "Next" waits for the register gate. */
  | 'reconciling'
  | 'completed';

export interface SessionCheckResult {
  ok: boolean;
  at: number;
  message: string;
  url?: string;
}

/** Values the coordinator proposed at initialisation, waiting for the user to accept them. */
export interface ProposedConfig {
  perplexityUrl?: string;
  geminiUrl?: string;
  driveFolderId?: string;
  warnings: string[];
}

export interface LoopProject {
  /** Local preference; opening tabs never authorizes sending messages. */
  autoOpenOnSave?: boolean;
  tabOpenWarning?: string;
  id: string;
  config: LoopConfig;
  status: LoopStatus;
  phase: LoopPhase;
  /** When the one-time initialisation was accepted. */
  initializedAt?: number;
  /** Set while the user must accept coordinator-provided URLs or folder. */
  proposed?: ProposedConfig;
  sessionChecks: Partial<Record<LoopSessionKey, SessionCheckResult>>;
  /** Browser tabs the loop uses (ids change after a browser restart; the URL is what counts). */
  tabs: Partial<Record<LoopSessionKey, number>>;
  /** The round being worked on (latest). */
  currentRoundId?: string;
  /** Coordinator turn waiting for a reply outside a round (initialisation, corrections). */
  pendingTurnId?: string;
  /** Automatic corrections asked of the coordinator in the current step. */
  corrections: number;
  /** Why the loop waits for the user, when it is not an assignment's own state. */
  blockedReason?: string;
  /** Rounds keep going automatically after verification (the loop); off: one round per "Start". */
  autoContinue: boolean;
  /** Bounded continuous mode (#40): rounds started automatically before the loop waits for the owner. Absent: unbounded (legacy). */
  autoContinueLimit?: number;
  /** Rounds started automatically since the owner last started the loop or changed the mode. */
  autoRoundsStarted?: number;
  completion?: { at: number; summary: string; deliverables: string[]; flagged?: string };
  /** What each conversation has been observed to be able to do (#41, see ./capabilities.ts). */
  capabilities?: Partial<Record<LoopSessionKey, Partial<Record<CapabilityKind, CapabilityRecord>>>>;
  /**
   * Opt-in link to a researcher-pool registry project (see ./orchestrationLink.ts).
   * Absent: the legacy two-agent loop, unchanged.
   */
  orchestration?: LoopOrchestrationLink;
  /** Browser tabs of pool researchers, by stable researcher ID (linked projects only). */
  researcherTabs?: Record<string, number>;
  /** Unlinked loops with a master register (#8): register rows of the last snapshot that opened the gate. */
  registerSnapshot?: RegisterRow[];
  createdAt: number;
  updatedAt: number;
}

export interface LoopOrchestrationLink {
  registryProjectId: string;
  linkedAt: number;
  /** Coordinator generation that has been given the v2 protocol briefing. */
  briefedGeneration?: number;
  /** Register rows of the last snapshot that opened the gate (#38). */
  registerSnapshot?: RegisterRow[];
  /** Last session check of each pool researcher's conversation, by researcher ID. */
  researcherChecks?: Record<string, SessionCheckResult>;
  /** A round was asked for while the pool still needed its session check: it starts once the check passes. */
  roundAfterCheck?: boolean;
  /** The coordinator rollover (#31) this loop is running, until it is activated or rolled back. */
  rollover?: LoopRolloverRun;
}

/** Engine-side progress of a rollover: the intent itself lives in the rollover store. */
export interface LoopRolloverRun {
  intentId: string;
  /** Tab showing the new conversation. */
  tabId?: number;
  /** Conversation counts right before the handoff was typed. */
  baseline?: { userCount: number; assistantCount: number };
  /** Reply being written: its hash and since when it is unchanged. */
  poll?: { hash: string; since: number };
  /** The activation or rollback has been applied to the loop. */
  settled?: boolean;
}

export type CapabilityKind = 'drive_publish' | 'session_access' | 'quota' | 'ui';
export type CapabilityState = 'unknown' | 'available' | 'partial' | 'blocked';
export interface CapabilityRecord {
  state: CapabilityState;
  /** What was observed, in words (untrusted page text is truncated). */
  evidence: string;
  at: number;
  /** For quota: new prompts are held until this time. */
  until?: number;
}

/* ------------------------------------------------------------------ */
/* Chat turns: every message the extension types into a conversation   */
/* ------------------------------------------------------------------ */

export type TurnKind = 'init' | 'next' | 'correction' | 'research' | 'publication_followup' | 'check' | 'receipts';

export type TurnState =
  /** Not sent. */
  | 'pending'
  /** Write-ahead: the extension is typing / clicking Send. After a crash this is checked against the page. */
  | 'submitting'
  /** Sent; the reply is awaited. */
  | 'submitted'
  | 'replied'
  /** May or may not have been sent: never re-sent without the user's confirmation. */
  | 'uncertain'
  | 'timed_out'
  | 'failed'
  /** Sign-in, CAPTCHA, missing permission or a changed conversation: the user must act. */
  | 'blocked';

export interface TurnBaseline {
  userCount: number;
  assistantCount: number;
}

export interface ChatTurn {
  id: string;
  projectId: string;
  roundId?: string;
  assignmentId?: string;
  session: LoopSessionKey;
  kind: TurnKind;
  /** The exact text typed into the conversation. */
  text: string;
  /** Unique text inside `text` that identifies the message in the conversation (idempotency key). */
  marker?: string;
  /** The conversation URL the turn was sent to. */
  url: string;
  /** Linked projects: the pool researcher (stable ID) whose conversation this is. */
  researcherId?: string;
  state: TurnState;
  attempts: number;
  baseline?: TurnBaseline;
  /** Completion detection: hash of the last reply text seen, and since when it is unchanged. */
  poll?: { hash: string; since: number; length: number };
  reply?: string;
  error?: string;
  /** Why a `blocked` turn waits: sign-in/CAPTCHA/permission, a different conversation, or something else. */
  blockKind?: 'auth' | 'conversation' | 'other';
  /** Dispatch ledger (#39, see ./dispatch.ts): fingerprint of `text` fixed when the turn was recorded. */
  fingerprint?: string;
  /** `platform:key` of the conversation the turn was prepared for. */
  conversationKey?: string;
  /** How the send was confirmed, once it was. */
  ack?: { at: number; via: DispatchAckVia };
  /** Every typing attempt and reconciliation, oldest first (capped). */
  attemptLog?: DispatchAttempt[];
  createdAt: number;
  submittedAt?: number;
  repliedAt?: number;
  deadline?: number;
  updatedAt: number;
}

/**
 * send_verified: the page showed the new message right after Send;
 * page_confirmed: after an unclear Send, a second look found it;
 * found_in_history: after a restart (or before typing) the marker or text was already in the conversation;
 * user_confirmed: a person checked the conversation.
 */
export type DispatchAckVia = 'send_verified' | 'page_confirmed' | 'found_in_history' | 'user_confirmed';

export interface DispatchAttempt {
  at: number;
  outcome:
    /** Typing failed or Send was refused before the click: nothing went out. */
    | 'not_sent'
    | 'sent'
    /** Send was clicked but the page did not confirm it. */
    | 'unclear'
    /** The worker stopped between the write-ahead and the outcome. */
    | 'interrupted'
    | 'found_in_history'
    | 'not_found_after_restart'
    | 'refused_intent'
    | 'user_sent'
    | 'user_not_sent'
    | 'user_resend';
  note?: string;
}

/* ------------------------------------------------------------------ */
/* Rounds and assignments                                              */
/* ------------------------------------------------------------------ */

export type RoundState =
  /** "Next" sent or to be sent; waiting for the coordinator. */
  | 'requesting'
  /** The coordinator's reply could not be used; a correction was asked or the user must act. */
  | 'rejected'
  | 'dispatching'
  /** Linked projects: every document verified; waiting for the coordinator to update the register. */
  | 'reconciling'
  | 'completed'
  /** The coordinator declared the research complete. */
  | 'final'
  | 'stopped';

export interface LoopRound {
  id: string;
  projectId: string;
  /** Sequence of "Next" requests in this project (1, 2, …). */
  seq: number;
  /** The coordinator's research id and round number, once parsed. */
  researchId?: string;
  round?: number;
  state: RoundState;
  /** Coordinator turns of this round ("Next", then corrections), oldest first. */
  turnIds: string[];
  /** The coordinator reply that was accepted (untrusted text, kept for inspection). */
  coordinatorReply?: string;
  warnings: string[];
  error?: string;
  /** Linked projects (#35, #37, #38): the wave this round asked for. */
  wave?: LoopWave;
  startedAt: number;
  finishedAt?: number;
  /**
   * Stored history (#100): the roster an unlinked wave was frozen with before
   * the gates were unified. Still read (converted on the fly) so such a wave
   * is gated exactly once more under the unified gate; never written now.
   */
  roster?: WaveRoster;
  /**
   * Unlinked loops (#8): the wave frozen at dispatch in the researcher-pool
   * model, the loop running as an implicit pool of two (see ./legacyPool.ts).
   */
  poolWave?: LegacyPoolWave;
  /** Last master register reconciliation of this wave (#38), when a register is configured (unlinked loops). */
  reconciliation?: RegisterReconciliationRecord;
}

/** An unlinked loop's wave in the pool model: roster snapshot of the derived registry, and the assignments it was dispatched with. */
export interface LegacyPoolWave {
  roster: RosterSnapshot;
  /** Every assignment the wave was dispatched with (all are required in a legacy loop). */
  assignmentIds: string[];
}

export interface LoopWave {
  /** Written into "Next"; the reply must echo it. */
  nonce: string;
  /** Roster frozen when "Next" was prepared. */
  roster: RosterSnapshot;
  waveId?: string;
  wave?: number;
  /** Drive folder state before any assignment of the wave was dispatched. */
  baseline?: FolderBaseline;
  /** The coordinator turn carrying the verified receipts. */
  receiptsTurnId?: string;
  /** Assignments recorded when the wave was accepted (#8); later additions or losses block the gate. Absent on older waves. */
  assignmentIds?: string[];
  gate?: { open: boolean; at: number; problems: string[] };
}

export type AssignmentStatus =
  | 'pending'
  | 'prompt_prepared'
  | 'prompt_submitted'
  | 'research_in_progress'
  | 'waiting_for_publication'
  | 'publication_reported'
  | 'publication_verified'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'auth_required'
  | 'manual_intervention';

export const ASSIGNMENT_STATUS_LABEL: Record<AssignmentStatus, string> = {
  pending: 'Pending',
  prompt_prepared: 'Prompt prepared',
  prompt_submitted: 'Prompt submitted',
  research_in_progress: 'Research in progress',
  waiting_for_publication: 'Waiting for Drive publication',
  publication_reported: 'Publication reported',
  publication_verified: 'Publication verified',
  completed: 'Completed',
  failed: 'Failed',
  timed_out: 'Timed out',
  auth_required: 'Authentication required',
  manual_intervention: 'Manual intervention required',
};

/** What an agent said it published (untrusted until checked in Drive). */
export interface PublicationReport {
  researchId?: string;
  agent?: string;
  title?: string;
  url?: string;
  fileId?: string;
  status?: string;
}

export interface VerifiedArtifact {
  fileId: string;
  name: string;
  mimeType: string;
  webViewLink: string;
  modifiedTime: string;
  /** How the file was confirmed: by the extension through the Drive API, or by the user. */
  method: 'drive_api' | 'user_attested';
  /** What the content check found. */
  content: 'checked' | 'metadata_only' | 'not_checked';
  contentChars?: number;
  verifiedAt: number;
  /** Parent folder ids Drive reported for the file when it was verified (#37). */
  parents?: string[];
  /** With content checks: non-reversible fingerprint of the normalised text (duplicate detection, #37). */
  contentFingerprint?: string;
  /** With content checks: whether the text names the assignment's research id. */
  markerFound?: boolean;
  /** With content checks: SHA-256 of the raw text, the re-check fingerprint of the unified receipt (#8). */
  contentSha256?: string;
  /** Drive's revision key at verification (`v:`/`h:`/`m:`, see orchestration/deliveryReceipt.ts revisionKey). */
  revisionKey?: string;
  /** Drive's version and head revision at verification, when Drive gave them. */
  version?: string;
  headRevisionId?: string;
}

export interface LoopAssignment {
  id: string;
  projectId: string;
  roundId: string;
  agent: LoopAgent;
  order: number;
  researchId: string;
  round: number;
  objective: string;
  /** The coordinator's prompt, as given. */
  prompt: string;
  deliverables: string[];
  driveFolderId: string;
  expectedFile: string;
  completionRequirements: string[];
  /** Stable per assignment: written into the submitted prompt so a duplicate can be detected. */
  idempotencyKey: string;
  status: AssignmentStatus;
  /** Turns sent to the agent for this assignment (research prompt, then follow-ups). */
  turnIds: string[];
  report?: PublicationReport;
  artifact?: VerifiedArtifact;
  /**
   * Stored history (#100): the receipt issued before the gates were unified.
   * Still read (converted on the fly, see ./legacyPool.ts); never written now.
   */
  receipt?: DeliveryReceipt;
  /** Unlinked loops (#8): the unified delivery receipt (pool model) of the verified artifact. */
  poolReceipt?: PoolReceipt;
  /** Linked projects: the v2 assignment, its conversation lease and its receipt. */
  v2?: LoopAssignmentV2;
  /** Drive checks made so far and when the next one is due. */
  verification: { attempts: number; lastAt?: number; nextAt?: number; lastMessage?: string; startedAt?: number };
  error?: string;
  createdAt: number;
  submittedAt?: number;
  researchDoneAt?: number;
  completedAt?: number;
  updatedAt: number;
}

export interface LoopAssignmentV2 {
  assignmentId: string;
  agentId: string;
  waveId: string;
  /** From the roster snapshot, never from the coordinator. */
  required: boolean;
  evidenceIds: string[];
  conversationKey: string;
  /** Scheduler work item (`projectId/waveId/assignmentId`). */
  workItemId: string;
  /** The scheduler gave it a slot (it keeps the slot until finished, even if the lease is lost). */
  dispatched?: boolean;
  /** Held while the conversation is ours; the token is checked right before every send. */
  lease?: { fencingToken: number; expiresAt: number };
  report?: DeliveryReportV2;
  receipt?: PoolReceipt;
  /** Lease released and scheduler slot freed. */
  finished?: boolean;
}

/* ------------------------------------------------------------------ */
/* Timeline                                                            */
/* ------------------------------------------------------------------ */

export type LoopEventLevel = 'info' | 'success' | 'warning' | 'error';

export interface LoopEvent {
  id: string;
  projectId: string;
  at: number;
  level: LoopEventLevel;
  message: string;
  session?: LoopSessionKey;
  roundId?: string;
  assignmentId?: string;
}

export interface LoopProjectDetail {
  project: LoopProject;
  rounds: LoopRound[];
  assignments: LoopAssignment[];
  turns: ChatTurn[];
  events: LoopEvent[];
}

/** What the dashboard shows next to the stored detail. */
export interface LoopProjectView extends LoopProjectDetail {
  nextAction: string;
  /** Operations summary derived from the stored records (#40). */
  ops: OpsView;
  drive: { folderId?: string; folderUrl?: string; expected: number; verified: number; missing: string[]; /** Verified documents in every round so far. */ verifiedTotal: number };
}

/** Input for creating or editing a loop's configuration. */
export interface LoopConfigInput {
  autoOpenOnSave?: boolean;
  projectName: string;
  description?: string;
  coordinatorUrl: string;
  perplexity?: Partial<Pick<LoopAgentConfig, 'url' | 'role' | 'enabled'>>;
  gemini?: Partial<Pick<LoopAgentConfig, 'url' | 'role' | 'enabled'>>;
  /** Folder URL or id. */
  driveFolder?: string;
  verification?: Partial<DriveVerificationSettings>;
  researchTimeoutMinutes?: number;
  coordinatorTimeoutMinutes?: number;
  autoContinue?: boolean;
  /** Delivery gate policy (#8); validated by `buildConfig`. */
  deliveryGate?: DeliveryGateSettings;
}

/** Owner commands from the operations panel (#40). */
export type LoopCommandAction = 'start' | 'pause' | 'resume' | 'stop' | 'one_wave' | 'continuous';

export interface LoopCommand {
  projectId: string;
  action: LoopCommandAction;
  /** For `continuous`: rounds to start automatically before waiting (1–100). */
  limit?: number;
  /** The status the owner saw. The command is refused if the project is no longer in it. */
  expectedStatus?: LoopStatus;
}

export interface LoopCommandAck {
  projectId: string;
  action: LoopCommandAction;
  at: number;
  before: LoopStatus;
  after: LoopStatus;
  project: LoopProject;
}

/* ------------------------------------------------------------------ */
/* Delivery receipts, frozen rosters and register reconciliation (#8)  */
/* ------------------------------------------------------------------ */

/** Master register (#38): a Google Sheet range the coordinator keeps, read-only for the extension. */
export interface RegisterSettings {
  spreadsheetId: string;
  /** A1 range including the header row, e.g. `Register!A1:H`. */
  range: string;
}

export interface DeliveryGateSettings {
  /** Agents that must receive (and deliver) at least one assignment in every wave. Absent: the agents the wave was dispatched to. */
  requiredAgents?: LoopAgent[];
  /** Only Drive API receipts count: user-attested documents block "Next". */
  requireIndependent?: boolean;
  /** Receipts must come from a content check (verification mode `content`). */
  requireContent?: boolean;
  /** With content checks: the document text must name the research id. */
  requireContentMarker?: boolean;
  /** Before "Next", a document changed since its receipt blocks (the receipt pins the revision). */
  pinRevision?: boolean;
  /** When set, "Next" also waits until every receipt is recorded in this register. */
  register?: RegisterSettings;
}

/** Stored history (#100): the wave's required roster as frozen before the gates were unified. */
export interface WaveRoster {
  version: 1;
  frozenAt: number;
  /** Agents that must deliver in this wave. */
  agents: LoopAgent[];
  /** Every assignment the wave was dispatched with (all are required). */
  assignmentIds: string[];
}

/**
 * Stored history (#100): the legacy receipt format, read and converted to the
 * unified `orchestration/deliveryReceipt.ts` receipt; no longer issued.
 *
 * Independently verified delivery of one assignment (#37): binds project,
 * wave, assignment and agent to the Drive file, folder and revision the
 * extension itself observed. Agent claims never become receipts.
 */
export interface DeliveryReceipt {
  version: 1;
  projectId: string;
  roundId: string;
  assignmentId: string;
  agent: LoopAgent;
  researchId: string;
  round: number;
  fileId: string;
  /** The authorised folder the assignment named. */
  folderId: string;
  /** Whether Drive listed the file in that folder: undefined when not observed (user attestation). */
  inFolder?: boolean;
  /** Drive's modifiedTime at verification: the baseline revision. */
  revision: string;
  /** The prompt's submission time: a revision before it is stale. */
  notBefore: number;
  method: VerifiedArtifact['method'];
  content: VerifiedArtifact['content'];
  contentChars?: number;
  contentFingerprint?: string;
  markerFound?: boolean;
  issuedAt: number;
}

export interface RegisterReconciliationRecord {
  at: number;
  ok: boolean;
  /** Data rows read (header excluded). */
  rows: number;
  /** Receipts checked against the register (this wave and every earlier wave). */
  checked: number;
  problems: string[];
}
