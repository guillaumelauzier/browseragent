/**
 * Coordinator rollover (#31) as a linked loop runs it: pure helpers for the
 * engine's owner-driven flow (begin, capture, send, check, roll back) and for
 * the side panel's view of it. The rollover itself, with its durable intent
 * and the single compare-and-set activation, is ../orchestration/rollover.ts.
 */
import { TERMINAL_ROLLOVER, type PendingWork, type RolloverIntent, type RolloverState, type RolloverTrigger } from '../orchestration/rollover';
import { resolvedForBarrier } from './orchestrationLink';
import type { ChatTurn, LoopAssignment, LoopRound } from './types';

/** What the new coordinator is told about open work and used wave IDs: carried over, never reset. */
export function rolloverCarry(rounds: readonly LoopRound[], assignments: readonly LoopAssignment[]): { pending: PendingWork[]; waves: RolloverIntent['waves'] } {
  const pending = assignments
    .filter((a) => a.v2 && !resolvedForBarrier(a))
    .map((a) => ({ assignmentId: a.v2!.assignmentId, agentId: a.v2!.agentId, waveId: a.v2!.waveId, status: a.status }));
  const waves = rounds
    .filter((r) => r.wave?.waveId)
    .sort((a, b) => a.seq - b.seq)
    .map((r) => ({ waveId: r.wave!.waveId!, wave: r.wave!.wave ?? 0 }));
  const last = waves.at(-1);
  return { pending, waves: { ...(last && { lastWaveId: last.waveId }), lastWave: Math.max(0, ...waves.map((w) => w.wave)), usedWaveIds: [...new Set(waves.map((w) => w.waveId))] } };
}

const FULL_RE = /conversation is full|context (?:window|limit)|maximum (?:context|conversation) length|start a new (?:chat|conversation)/i;

/** `context_exhausted` when the coordinator's latest message stopped on a full conversation; otherwise the owner asked. */
export function rolloverTrigger(latestCoordinatorTurn: Pick<ChatTurn, 'error'> | undefined): RolloverTrigger {
  return latestCoordinatorTurn?.error && FULL_RE.test(latestCoordinatorTurn.error) ? 'context_exhausted' : 'owner_request';
}

/** Coordinator messages whose outcome is not known yet: a rollover waits for them. */
export const COORDINATOR_IN_FLIGHT: readonly ChatTurn['state'][] = ['submitting', 'submitted', 'uncertain'];

/**
 * A coordinator message that was never typed into any conversation, so after
 * activation it may go to the new coordinator instead of the old one.
 */
export function neverTyped(t: ChatTurn): boolean {
  if (t.submittedAt || (t.state !== 'pending' && t.state !== 'blocked')) return false;
  return !(t.attemptLog ?? []).some((a) => a.outcome === 'sent' || a.outcome === 'unclear' || a.outcome === 'interrupted' || a.outcome === 'found_in_history');
}

export const ROLLOVER_STATE_LABEL: Record<RolloverState, string> = {
  requested: 'Waiting for the new conversation',
  conversation_captured: 'New conversation captured',
  handoff_prepared: 'Handoff ready to send',
  handoff_submitted: 'Waiting for the new coordinator to confirm',
  submit_uncertain: 'Send unclear: checking the new conversation',
  verified: 'Confirmed: activating',
  activated: 'Activated',
  rolled_back: 'Rolled back',
};

/** What the side panel shows of a rollover. Never the conversation URLs or the handoff text. */
export interface RolloverView {
  id: string;
  state: RolloverState;
  label: string;
  done: boolean;
  trigger: RolloverTrigger;
  oldGeneration: number;
  newConversation: boolean;
  pendingCount: number;
  lastWaveId?: string;
  handoffChars?: number;
  verifyAttempts: number;
  error?: string;
  log: { at: number; state: RolloverState; label: string; note?: string }[];
  updatedAt: number;
}

export function rolloverView(i: RolloverIntent): RolloverView {
  return {
    id: i.id,
    state: i.state,
    label: ROLLOVER_STATE_LABEL[i.state],
    done: TERMINAL_ROLLOVER.includes(i.state),
    trigger: i.trigger,
    oldGeneration: i.oldGeneration,
    newConversation: !!i.newUrl,
    pendingCount: i.pending.length,
    ...(i.waves.lastWaveId && { lastWaveId: i.waves.lastWaveId }),
    ...(i.handoff && { handoffChars: i.handoff.text.length }),
    verifyAttempts: i.verifyAttempts,
    ...(i.error && { error: i.error }),
    log: i.log.slice(-10).map((l) => ({ at: l.at, state: l.state, label: ROLLOVER_STATE_LABEL[l.state], ...(l.note && { note: l.note }) })),
    updatedAt: i.updatedAt,
  };
}
