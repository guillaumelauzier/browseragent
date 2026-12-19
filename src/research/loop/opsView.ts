/**
 * Operations view of a research loop (issue #40), derived only from durable
 * records (project, rounds, assignments, turns, events), so it is the same
 * after a restart and never depends on transient UI state.
 */
import { capability } from './capabilities';
import { LOOP_AGENTS, SESSION_LABEL, type AssignmentStatus, type CapabilityKind, type CapabilityState, type ChatTurn, type LoopProjectDetail, type LoopSessionKey, type LoopStatus } from './types';

export type SessionOpsState = 'disabled' | 'idle' | 'sending' | 'waiting_reply' | 'needs_user' | 'blocked' | 'cooldown';

export interface SessionOps {
  session: LoopSessionKey;
  label: string;
  state: SessionOpsState;
  lastTurnState?: ChatTurn['state'];
  lastActivityAt?: number;
  /** New messages are held until then (usage limit). */
  cooldownUntil?: number;
  capabilities: Partial<Record<CapabilityKind, CapabilityState>>;
  problem?: string;
}

export interface OpsView {
  /** Coordinator conversation generation: the pool's active one for linked loops (rollover, #31), otherwise 1. */
  coordinatorGeneration: number;
  status: LoopStatus;
  mode: { kind: 'one_wave' | 'continuous'; limit?: number; started: number };
  sessions: SessionOps[];
  wave?: {
    seq: number;
    researchId?: string;
    round?: number;
    state: string;
    total: number;
    completed: number;
    byStatus: Partial<Record<AssignmentStatus, number>>;
  };
  verification: { expected: number; apiVerified: number; contentChecked: number; userAttested: number; missing: string[] };
  /** Warnings and errors since the current wave started (older ones are history, not current problems). */
  recentProblems: { at: number; level: 'warning' | 'error'; message: string }[];
  /** True when nothing was recorded for longer than `staleAfterMs` while the loop should be working. */
  stale: boolean;
  lastActivityAt: number;
}

const NEEDS_USER: readonly ChatTurn['state'][] = ['uncertain', 'failed', 'timed_out'];

export function deriveOps(d: LoopProjectDetail, now: number, staleAfterMs = 10 * 60_000): OpsView {
  const p = d.project;
  const round = d.rounds.find((r) => r.id === p.currentRoundId);
  const current = round ? d.assignments.filter((a) => a.roundId === round.id) : [];
  const sessions: SessionOps[] = (['coordinator', ...LOOP_AGENTS] as LoopSessionKey[]).map((session) => {
    const caps: SessionOps['capabilities'] = {};
    for (const k of ['drive_publish', 'session_access', 'quota', 'ui'] as CapabilityKind[]) {
      const c = capability(p, session, k);
      if (c.state !== 'unknown' || p.capabilities?.[session]?.[k]) caps[k] = c.state;
    }
    const base = { session, label: SESSION_LABEL[session], capabilities: caps };
    if (session !== 'coordinator' && !p.config.agents[session].enabled) return { ...base, state: 'disabled' as const };
    const last = d.turns.filter((t) => t.session === session).sort((a, b) => a.updatedAt - b.updatedAt).at(-1);
    const out: SessionOps = { ...base, state: 'idle' };
    if (last) {
      out.lastTurnState = last.state;
      out.lastActivityAt = last.updatedAt;
    }
    const quota = capability(p, session, 'quota');
    if (quota.state === 'blocked' && quota.until && quota.until > now) out.cooldownUntil = quota.until;
    if (last?.state === 'blocked') {
      out.state = 'blocked';
      if (last.error) out.problem = last.error;
    } else if (last && NEEDS_USER.includes(last.state)) {
      out.state = 'needs_user';
      if (last.error) out.problem = last.error;
    } else if (out.cooldownUntil) out.state = 'cooldown';
    else if (last?.state === 'pending' || last?.state === 'submitting') out.state = 'sending';
    else if (last?.state === 'submitted') out.state = 'waiting_reply';
    return out;
  });

  const byStatus: Partial<Record<AssignmentStatus, number>> = {};
  for (const a of current) byStatus[a.status] = (byStatus[a.status] ?? 0) + 1;
  const since = round?.startedAt ?? 0;
  const recentProblems = d.events
    .filter((e) => (e.level === 'warning' || e.level === 'error') && e.at >= since)
    .sort((a, b) => b.at - a.at)
    .slice(0, 5)
    .map((e) => ({ at: e.at, level: e.level as 'warning' | 'error', message: e.message }));
  const lastActivityAt = Math.max(p.updatedAt, ...d.turns.map((t) => t.updatedAt), ...d.events.map((e) => e.at));

  return {
    coordinatorGeneration: 1,
    status: p.status,
    mode: p.autoContinue ? { kind: 'continuous', ...(p.autoContinueLimit !== undefined && { limit: p.autoContinueLimit }), started: p.autoRoundsStarted ?? 0 } : { kind: 'one_wave', started: p.autoRoundsStarted ?? 0 },
    sessions,
    ...(round && {
      wave: {
        seq: round.seq,
        ...(round.researchId && { researchId: round.researchId }),
        ...(round.round !== undefined && { round: round.round }),
        state: round.state,
        total: current.length,
        completed: current.filter((a) => a.status === 'completed').length,
        byStatus,
      },
    }),
    verification: {
      expected: current.length,
      apiVerified: current.filter((a) => a.artifact?.method === 'drive_api').length,
      contentChecked: current.filter((a) => a.artifact?.content === 'checked').length,
      userAttested: current.filter((a) => a.artifact?.method === 'user_attested').length,
      missing: current.filter((a) => !a.artifact).map((a) => a.expectedFile),
    },
    recentProblems,
    stale: p.status === 'running' && now - lastActivityAt > staleAfterMs,
    lastActivityAt,
  };
}
