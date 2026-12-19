/**
 * Owner-initiated coordinator rollover for a loop linked to a researcher pool
 * (#31). It wires `RolloverManager` (../orchestration/rollover.ts) into the
 * engine path without a second engine:
 *
 *   start    the owner asks for a new coordinator. The intent is recorded
 *            (pending work, wave counters and the old URL) and dispatch
 *            freezes: the engine types nothing new for the loop
 *            (`rolloverHolds`) and holds "Next" and the receipts.
 *   capture  the owner pastes the link of a new private ChatGPT conversation
 *            they created themselves. Creating it stays a manual, authorized
 *            step: nothing here opens, creates or types into ChatGPT. The URL
 *            is checked (an existing /c/ conversation, used by no project) and
 *            the handoff (rendered master prompt + bounded recovery handoff)
 *            is fixed and fingerprinted.
 *   confirm  the owner sends the handoff and pastes the reply. The reply must
 *            echo this project's ID and the handoff nonce (project identity).
 *            Then one compare-and-set registry save activates the new
 *            generation and archives the old one, and the loop adopts it.
 *   cancel   rolls back: the old generation stays active, dispatch resumes.
 *
 * Failure rolls back (a reply naming another project at once, other bad
 * replies after MAX_VERIFY_ATTEMPTS, a lost compare-and-set). Wave IDs,
 * assignment IDs, researcher IDs and researcher URLs are never changed.
 *
 * Adoption (`adopt`) is idempotent and runs again after a restart
 * (`recover`): the loop's coordinator becomes the registry's active
 * generation, never-typed coordinator messages are re-addressed to it, and
 * messages already sent to the replaced conversation are marked failed so the
 * owner decides whether to ask again (never re-sent automatically).
 *
 * Context exhaustion reported by the ChatGPT page only proposes a rollover
 * (`exhaustionProposal`); it never starts one.
 */
import type { ChatInspection } from '../../shared/types/messages';
import { AgentError } from '../../shared/types/results';
import { detectContextExhaustion } from '../orchestration/adapters/chatgpt';
import { snapshotRoster, type RegistryProject } from '../orchestration/registry';
import type { RegistryStore } from '../orchestration/RegistryStore';
import { RolloverError, TERMINAL_ROLLOVER, checkReady, type PendingWork, type RolloverIntent, type RolloverManager, type RolloverState, type RolloverStore, type RolloverTrigger } from '../orchestration/rollover';
import { sealIntent } from './dispatch';
import { checkLoopConversationUrl, sameConversation } from './identity';
import type { LoopRepository } from './LoopRepository';
import { briefing, masterPromptVersion, resolvedForBarrier, type LoopOrchestrationDeps } from './orchestrationLink';
import type { ChatTurn, LoopEventLevel, LoopProject, LoopProjectDetail, TurnState } from './types';

/** What the engine lends the rollover while it holds the loop's lock. */
export interface LoopIo {
  save(p: LoopProject): Promise<void>;
  event(p: LoopProject, level: LoopEventLevel, message: string): Promise<void>;
  /** Re-points session tab associations (a rollover changed the coordinator). */
  reconcileTabs(): Promise<void>;
}

export interface LoopLockPort {
  withLoop<T>(id: string, fn: (p: LoopProject, io: LoopIo) => Promise<T>): Promise<T>;
}

export const ROLLOVER_PROPOSAL_TEXT = 'A coordinator rollover is proposed: start it from the "Coordinator rollover" card and paste a new private ChatGPT conversation you created. Nothing was started automatically.';
export const REPLACED_COORDINATOR_TEXT = 'This message went to the replaced coordinator conversation, which will not answer here. Use "Ask coordinator again" to send it to the new coordinator (you confirm the resend).';
const IN_FLIGHT: TurnState[] = ['submitting', 'submitted', 'uncertain'];
const TERMINAL_LOOP: LoopProject['status'][] = ['completed', 'stopped', 'failed'];

/* ------------------------------------------------------------------ */
/* Engine guards (pure or read-only)                                   */
/* ------------------------------------------------------------------ */

/**
 * Whether a linked loop must not type anything new now: a coordinator rollover
 * of its pool is in progress. A rollover state that cannot be read holds too.
 */
export async function rolloverHolds(p: Pick<LoopProject, 'orchestration'>, rollover: Pick<RolloverManager, 'isFrozen'> | undefined): Promise<boolean> {
  if (!p.orchestration || !rollover) return false;
  return rollover.isFrozen(p.orchestration.registryProjectId).catch(() => true);
}

/**
 * When the coordinator page of a linked loop reports a full conversation, the
 * owner-facing reason to block the turn, after recording the proposal on the
 * loop (the caller saves it). Undefined otherwise. Never starts a rollover.
 */
export function exhaustionProposal(p: LoopProject, turn: Pick<ChatTurn, 'session' | 'state'>, ins: Pick<ChatInspection, 'blocker' | 'lastAssistantText'>, now: number): string | undefined {
  if (!p.orchestration || turn.session !== 'coordinator' || (turn.state !== 'pending' && turn.state !== 'submitted')) return undefined;
  const c = detectContextExhaustion(ins);
  if (!c.exhausted) return undefined;
  p.orchestration.rolloverProposal = { at: now, evidence: c.evidence.slice(0, 300) };
  return `${c.evidence}. ${ROLLOVER_PROPOSAL_TEXT}${turn.state === 'pending' ? ' This message was not sent.' : ''}`;
}

/* ------------------------------------------------------------------ */
/* View                                                                */
/* ------------------------------------------------------------------ */

/** One rollover, as the side panel sees it. Never a conversation URL. */
export interface LoopRolloverSummary {
  id: string;
  state: RolloverState;
  trigger: RolloverTrigger;
  oldGeneration: number;
  /** Open assignments carried over unchanged. */
  pending: number;
  lastWaveId?: string;
  verifyAttempts: number;
  error?: string;
  /** The exact text to paste into the new conversation, once it is prepared and until it is confirmed. */
  handoffText?: string;
  createdAt: number;
  updatedAt: number;
}

export interface LoopRolloverView {
  loopId: string;
  registryProjectId?: string;
  /** The pool's active coordinator generation. */
  generation?: number;
  /** The coordinator page reported a full conversation. */
  proposal?: { at: number; evidence: string };
  /** Why a rollover cannot be started now; undefined when it can (or one is in progress). */
  startProblem?: string;
  /** The rollover in progress. */
  current?: LoopRolloverSummary;
  /** The most recent finished rollover. */
  last?: LoopRolloverSummary;
}

function summary(i: RolloverIntent): LoopRolloverSummary {
  return {
    id: i.id,
    state: i.state,
    trigger: i.trigger,
    oldGeneration: i.oldGeneration,
    pending: i.pending.length,
    ...(i.waves.lastWaveId && { lastWaveId: i.waves.lastWaveId }),
    verifyAttempts: i.verifyAttempts,
    ...(i.error && { error: i.error }),
    ...(i.handoff && (i.state === 'handoff_prepared' || i.state === 'handoff_submitted' || i.state === 'submit_uncertain') && { handoffText: i.handoff.text }),
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
  };
}

/** Open pool work carried over to the new coordinator, unchanged. */
export function pendingWorkOf(detail: Pick<LoopProjectDetail, 'assignments'>): PendingWork[] {
  return detail.assignments.filter((a) => a.v2 && !resolvedForBarrier(a)).map((a) => ({ assignmentId: a.v2!.assignmentId, agentId: a.v2!.agentId, waveId: a.v2!.waveId, status: a.status }));
}

/** Wave counters carried over, never reset. */
export function waveCountersOf(detail: Pick<LoopProjectDetail, 'rounds'>): RolloverIntent['waves'] {
  const waves = detail.rounds.filter((r) => r.wave?.waveId).sort((a, b) => a.seq - b.seq);
  const last = waves.reduce<(typeof waves)[number] | undefined>((m, r) => (!m || (r.wave!.wave ?? 0) >= (m.wave!.wave ?? 0) ? r : m), undefined);
  return { ...(last && { lastWaveId: last.wave!.waveId! }), lastWave: last?.wave!.wave ?? 0, usedWaveIds: [...new Set(waves.map((r) => r.wave!.waveId!))] };
}

/** Why the owner cannot start a rollover for this loop now, or undefined. */
export function rolloverStartProblem(detail: Pick<LoopProjectDetail, 'project' | 'turns'>, rp: RegistryProject | undefined, inProgress: boolean): string | undefined {
  const p = detail.project;
  if (!p.orchestration) return 'Link the loop to a researcher pool first: a rollover replaces the pool\'s coordinator generation.';
  if (!rp) return 'The linked researcher pool no longer exists.';
  if (rp.archived) return 'The linked researcher pool is archived.';
  if (inProgress) return 'A coordinator rollover is already in progress.';
  if (TERMINAL_LOOP.includes(p.status)) return `The loop is ${p.status}.`;
  if (detail.turns.some((t) => t.session === 'coordinator' && IN_FLIGHT.includes(t.state))) return 'A message to the coordinator is in flight or unconfirmed: wait for its reply, or resolve it, before replacing the coordinator.';
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Flow                                                                */
/* ------------------------------------------------------------------ */

export interface LoopRolloverDeps {
  engine: LoopLockPort;
  repo: Pick<LoopRepository, 'detail' | 'putTurn' | 'listProjects'>;
  registry: RegistryStore;
  manager: RolloverManager;
  intents: Pick<RolloverStore, 'list'>;
  prompts?: LoopOrchestrationDeps['prompts'];
  now?: () => number;
}

export class LoopRollover {
  private readonly now: () => number;

  constructor(private readonly d: LoopRolloverDeps) {
    this.now = d.now ?? Date.now;
  }

  async status(loopId: string): Promise<LoopRolloverView> {
    const detail = await this.detail(loopId);
    const p = detail.project;
    if (!p.orchestration) return { loopId, startProblem: rolloverStartProblem(detail, undefined, false)! };
    const rp = await this.d.registry.get(p.orchestration.registryProjectId);
    const mine = (await this.d.intents.list()).filter((i) => i.projectId === p.orchestration!.registryProjectId).sort((a, b) => a.createdAt - b.createdAt);
    const current = mine.find((i) => !TERMINAL_ROLLOVER.includes(i.state));
    const last = mine.filter((i) => TERMINAL_ROLLOVER.includes(i.state)).at(-1);
    const problem = current ? undefined : rolloverStartProblem(detail, rp, false);
    return {
      loopId,
      registryProjectId: p.orchestration.registryProjectId,
      ...(rp && { generation: rp.coordinator.active.generation }),
      ...(p.orchestration.rolloverProposal && { proposal: p.orchestration.rolloverProposal }),
      ...(problem && { startProblem: problem }),
      ...(current && { current: summary(current) }),
      ...(last && { last: summary(last) }),
    };
  }

  /** Freezes dispatch and records the intent. Owner-initiated only. */
  start(loopId: string): Promise<LoopRolloverView> {
    return this.d.engine.withLoop(loopId, async (p, io) => {
      const detail = await this.detail(loopId);
      const rp = p.orchestration ? await this.d.registry.get(p.orchestration.registryProjectId) : undefined;
      const problem = rolloverStartProblem({ ...detail, project: p }, rp, !!rp && (await this.d.manager.isFrozen(rp.id)));
      if (problem) throw new AgentError('INVALID_STATE', problem);
      const promptVersionId = (await this.d.prompts?.resolve(rp!.id))?.id;
      const i = await this.guard(() =>
        this.d.manager.begin(rp!.id, p.orchestration!.rolloverProposal ? 'context_exhausted' : 'owner_request', { pending: pendingWorkOf(detail), waves: waveCountersOf(detail), ...(promptVersionId && { promptVersionId }) }),
      );
      await io.event(p, 'warning', `Coordinator rollover started (replacing generation ${i.oldGeneration}). Nothing new is sent until it finishes; ${i.pending.length} open assignment(s) and every wave ID are kept. Create a new private ChatGPT conversation yourself, then paste its link.`);
      return this.status(loopId);
    });
  }

  /** The owner pasted the new conversation's link: checked, captured once, and the handoff is fixed. */
  capture(loopId: string, url: string): Promise<LoopRolloverView> {
    return this.d.engine.withLoop(loopId, async (p, io) => {
      const { rp, intent } = await this.inProgress(p);
      if (intent.state === 'requested') {
        const checked = checkLoopConversationUrl('chatgpt', typeof url === 'string' ? url : '');
        if ('error' in checked) throw new AgentError('INVALID_ACTION', checked.error);
        await this.guard(() => this.d.manager.captureConversation(intent.id, checked.url));
      } else if (intent.state !== 'conversation_captured') {
        throw new AgentError('INVALID_STATE', 'The new conversation was already captured for this rollover.');
      }
      const now = this.now();
      const version = await masterPromptVersion({ prompts: this.d.prompts }, rp.id, now);
      const text = briefing(version, rp, snapshotRoster(rp, 'handoff', now), intent.pending);
      await this.guard(() => this.d.manager.prepareHandoff(intent.id, text));
      await io.event(p, 'info', 'New coordinator conversation captured. Paste the handoff into it and send it yourself, then paste the coordinator\'s confirmation here.');
      return this.status(loopId);
    });
  }

  /**
   * The owner sent the handoff and pasted the new coordinator's reply: verify
   * project identity and nonce, then activate with one compare-and-set.
   */
  confirm(loopId: string, reply: string): Promise<LoopRolloverView> {
    return this.d.engine.withLoop(loopId, async (p, io) => {
      const { intent } = await this.inProgress(p);
      let i = intent;
      if (i.state === 'handoff_prepared') i = await this.guard(() => this.d.manager.recordSubmit(i.id, 'sent'));
      if (i.state !== 'handoff_submitted' && i.state !== 'verified') throw new AgentError('INVALID_STATE', i.state === 'requested' || i.state === 'conversation_captured' ? 'Paste the new conversation\'s link first.' : `The rollover is ${i.state}.`);
      if (i.state === 'handoff_submitted') {
        const pre = checkReady(typeof reply === 'string' ? reply : '', i.projectId, i.nonce);
        if (!pre.ok && pre.code === 'project') {
          i = await this.d.manager.rollback(i.id, 'The confirmation names a different project: the pasted conversation is not this project\'s new coordinator.');
        } else {
          i = await this.d.manager.verify(i.id, typeof reply === 'string' ? reply : '');
        }
      }
      if (i.state === 'verified') i = await this.d.manager.activate(i.id);
      if (i.state === 'activated') await this.adoptIn(p, io);
      else if (i.state === 'rolled_back') await io.event(p, 'error', `Coordinator rollover rolled back: ${i.error ?? 'failed'} The previous coordinator stays active; resume the loop to continue with it.`);
      else await io.event(p, 'warning', `The new coordinator's confirmation was not accepted: ${i.error ?? 'unknown problem'}`);
      return this.status(loopId);
    });
  }

  /** Abandons the rollover; the old generation stays active. */
  cancel(loopId: string): Promise<LoopRolloverView> {
    return this.d.engine.withLoop(loopId, async (p, io) => {
      const { intent } = await this.inProgress(p);
      const i = await this.d.manager.rollback(intent.id, 'Cancelled by the owner.');
      // A crash after the registry switched makes this an activation, not a rollback.
      if (i.state === 'activated') await this.adoptIn(p, io);
      else await io.event(p, 'info', 'Coordinator rollover cancelled. The previous coordinator stays active; resume the loop to continue.');
      return this.status(loopId);
    });
  }

  /** After a restart: reconcile intents with the registry, then let every linked loop adopt its pool's active generation. */
  async recover(): Promise<{ adopted: string[] }> {
    await this.d.manager.recover();
    const adopted: string[] = [];
    for (const p of await this.d.repo.listProjects()) {
      if (!p.orchestration) continue;
      const changed = await this.d.engine.withLoop(p.id, (cur, io) => this.adoptIn(cur, io)).catch(() => false);
      if (changed) adopted.push(p.id);
    }
    return { adopted };
  }

  /**
   * Makes the pool's active coordinator generation the loop's coordinator.
   * Idempotent; nothing changes while a rollover is still in progress.
   */
  private async adoptIn(p: LoopProject, io: LoopIo): Promise<boolean> {
    if (!p.orchestration) return false;
    const rp = await this.d.registry.get(p.orchestration.registryProjectId);
    if (!rp || (await this.d.manager.isFrozen(rp.id))) return false;
    const active = rp.coordinator.active;
    if (sameConversation(active.conversationUrl, p.config.coordinatorUrl)) return false;
    p.config.coordinatorUrl = active.conversationUrl;
    delete p.tabs.coordinator;
    // The handoff that activated this generation carried the rendered master prompt, and the coordinator confirmed the protocol.
    const by = (await this.d.intents.list()).find((i) => i.projectId === rp.id && i.state === 'activated' && i.oldGeneration + 1 === active.generation && sameConversation(i.newUrl, active.conversationUrl));
    if (by) p.orchestration.briefedGeneration = active.generation;
    delete p.orchestration.rolloverProposal;
    let readdressed = 0;
    let replaced = 0;
    const detail = await this.detail(p.id);
    for (const t of detail.turns) {
      if (t.session !== 'coordinator' || sameConversation(t.url, active.conversationUrl)) continue;
      if (!t.submittedAt && !t.ack && (t.state === 'pending' || t.state === 'blocked' || t.state === 'failed')) {
        // Never typed anywhere: it goes to the new coordinator instead, with the same text and marker.
        t.url = active.conversationUrl;
        delete t.conversationKey;
        sealIntent(t);
        if (t.state === 'blocked') {
          t.state = 'pending';
          delete t.error;
          delete t.blockKind;
        }
        readdressed++;
      } else if (t.submittedAt && (t.state === 'submitted' || t.state === 'blocked' || t.state === 'timed_out')) {
        // Sent to the old conversation and never answered: the owner decides whether to ask the new coordinator.
        t.state = 'failed';
        t.error = REPLACED_COORDINATOR_TEXT;
        delete t.blockKind;
        replaced++;
      } else continue;
      t.updatedAt = this.now();
      await this.d.repo.putTurn(t);
    }
    await io.save(p);
    await io.event(
      p,
      'success',
      `Coordinator generation ${active.generation} is active; generation ${active.generation - 1} is archived. ${readdressed} unsent message(s) now go to the new coordinator${replaced ? `; ${replaced} message(s) sent to the replaced one need "Ask coordinator again"` : ''}. Resume the loop to continue.`,
    );
    await io.reconcileTabs();
    return true;
  }

  private async inProgress(p: LoopProject): Promise<{ rp: RegistryProject; intent: RolloverIntent }> {
    if (!p.orchestration) throw new AgentError('INVALID_STATE', 'The loop is not linked to a researcher pool.');
    const rp = await this.d.registry.get(p.orchestration.registryProjectId);
    if (!rp) throw new AgentError('NOT_FOUND', 'The linked researcher pool no longer exists.');
    const intent = (await this.d.intents.list()).find((i) => i.projectId === rp.id && !TERMINAL_ROLLOVER.includes(i.state));
    if (!intent) throw new AgentError('INVALID_STATE', 'No coordinator rollover is in progress for this loop.');
    return { rp, intent };
  }

  private async detail(loopId: string): Promise<LoopProjectDetail> {
    const d = await this.d.repo.detail(loopId, 0);
    if (!d) throw new AgentError('NOT_FOUND', 'Research loop not found.');
    return d;
  }

  /** Rollover refusals become owner-facing errors; the intent keeps its state. */
  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof RolloverError) throw new AgentError('INVALID_ACTION', e.message);
      throw e;
    }
  }
}
