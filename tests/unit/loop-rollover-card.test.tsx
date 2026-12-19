/**
 * Coordinator rollover control (#31): the pure side-panel view, the
 * `orchRollover*` routes' input checks, and the engine-path helpers that only
 * propose a rollover on context exhaustion. Synthetic only.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { routeOrchestration, type OrchestrationDeps } from '../../src/background/orchestrationRoutes';
import { exhaustionProposal, pendingWorkOf, rolloverHolds, rolloverStartProblem, waveCountersOf, type LoopRolloverView } from '../../src/research/loop/coordinatorRollover';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { buildConfig } from '../../src/research/loop/ResearchLoopEngine';
import type { ChatTurn, LoopAssignment, LoopProject, LoopRound } from '../../src/research/loop/types';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { RolloverView, type RolloverViewProps } from '../../src/ui/components/loop/CoordinatorRolloverCard';
import { T0, chatgptUrl, fixtureProject } from '../orchestrationFixtures';

const pool = fixtureProject({ id: 'prj-ro', tag: 'ro', perplexity: 1, gemini: 1 });

function loop(over: Partial<LoopProject> = {}): LoopProject {
  return {
    id: 'loop-ro',
    config: buildConfig(undefined, { projectName: 'Rollover loop', coordinatorUrl: pool.coordinator.active.conversationUrl }),
    status: 'awaiting_user',
    phase: 'ready',
    initializedAt: T0,
    sessionChecks: {},
    tabs: {},
    corrections: 0,
    autoContinue: false,
    orchestration: { registryProjectId: pool.id, linkedAt: T0 },
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

const noop = () => undefined;
const render = (view: LoopRolloverView, over: Partial<RolloverViewProps> = {}) =>
  renderToStaticMarkup(<RolloverView view={view} busy={false} url="" reply="" onUrl={noop} onReply={noop} onStart={noop} onCapture={noop} onConfirm={noop} onCancel={noop} {...over} />);

const summary = { id: 'rollover:prj-ro:1:x', trigger: 'owner_request' as const, oldGeneration: 1, pending: 2, lastWaveId: 'W-003', verifyAttempts: 0, createdAt: T0, updatedAt: T0 };

describe('coordinator rollover control (#31)', () => {
  it('offers to start, or says why not; shows a proposal without starting anything', () => {
    const idle = render({ loopId: 'loop-ro', registryProjectId: pool.id, generation: 1 });
    expect(idle).toContain('Start coordinator rollover');
    expect(idle).toContain('generation 1');
    expect(idle).not.toMatch(/disabled=""/);
    const refused = render({ loopId: 'loop-ro', generation: 1, startProblem: 'A message to the coordinator is in flight or unconfirmed.' });
    expect(refused).toMatch(/<button[^>]*disabled=""[^>]*>Start coordinator rollover/);
    expect(refused).toContain('in flight');
    const proposed = render({ loopId: 'loop-ro', generation: 1, proposal: { at: T0, evidence: 'ChatGPT reports the conversation is full: "start a new chat to continue"' } });
    expect(proposed).toContain('proposed');
    expect(proposed).toContain('Starting a rollover is your decision');
  });

  it('walks the owner through link, handoff and confirmation; never shows a conversation URL', () => {
    const requested = render({ loopId: 'loop-ro', generation: 1, current: { ...summary, state: 'requested' } }, { url: '' });
    expect(requested).toContain('New coordinator conversation link');
    expect(requested).toMatch(/<button[^>]*disabled=""[^>]*>Use this conversation/);
    expect(requested).toContain('Cancel rollover');
    expect(requested).not.toContain('Start coordinator rollover');
    const handoff = render({ loopId: 'loop-ro', generation: 1, current: { ...summary, state: 'handoff_prepared', handoffText: 'MASTER PROMPT\n[Browser Agent · coordinator handoff · ref bia-1]' } }, { reply: 'x' });
    expect(handoff).toContain('Coordinator handoff');
    expect(handoff).toContain('MASTER PROMPT');
    expect(handoff).toMatch(/<button[^>]*>Confirm new coordinator/);
    expect(handoff).not.toMatch(/disabled=""[^>]*>Confirm new coordinator/);
    const refusedReply = render({ loopId: 'loop-ro', generation: 1, current: { ...summary, state: 'handoff_submitted', verifyAttempts: 1, error: 'The confirmation does not carry this handoff\'s nonce.', handoffText: 'H' } });
    expect(refusedReply).toContain('1 confirmation(s) not accepted');
    expect(refusedReply).toContain('nonce');
    const done = render({ loopId: 'loop-ro', generation: 2, last: { ...summary, state: 'activated' } });
    expect(done).toContain('activated');
    expect(done).toContain('generation 2');
    for (const html of [requested, handoff, refusedReply, done]) expect(html).not.toMatch(/fixture-/);
  });
});

describe('orchRollover* routes (#31)', () => {
  const calls: string[] = [];
  const fake = {
    status: async (id: string) => (calls.push(`status:${id}`), { loopId: id }),
    start: async (id: string) => (calls.push(`start:${id}`), { loopId: id }),
    capture: async (id: string, url: string) => (calls.push(`capture:${id}:${url}`), { loopId: id }),
    confirm: async (id: string, reply: string) => (calls.push(`confirm:${id}:${reply.length}`), { loopId: id }),
    cancel: async (id: string) => (calls.push(`cancel:${id}`), { loopId: id }),
  };
  const deps = (rollover?: typeof fake): OrchestrationDeps => ({ registry: new MemoryRegistryStore(), loops: new MemoryLoopRepository(), ...(rollover && { rollover }) });

  it('validates input before reaching the rollover flow', async () => {
    const d = deps(fake);
    await routeOrchestration({ type: 'orchRolloverStatus', loopId: 'loop-1' }, d);
    await routeOrchestration({ type: 'orchRolloverCapture', loopId: 'loop-1', url: `  ${chatgptUrl('n')}  ` }, d);
    await routeOrchestration({ type: 'orchRolloverConfirm', loopId: 'loop-1', reply: 'ok' }, d);
    await routeOrchestration({ type: 'orchRolloverCancel', loopId: 'loop-1' }, d);
    expect(calls).toEqual(['status:loop-1', `capture:loop-1:${chatgptUrl('n')}`, 'confirm:loop-1:2', 'cancel:loop-1']);
    await expect(routeOrchestration({ type: 'orchRolloverStart', loopId: '../x y' }, d)).rejects.toThrow(/Unknown research loop/);
    await expect(routeOrchestration({ type: 'orchRolloverCapture', loopId: 'loop-1', url: '   ' }, d)).rejects.toThrow(/Paste the new conversation link/);
    await expect(routeOrchestration({ type: 'orchRolloverConfirm', loopId: 'loop-1', reply: 'x'.repeat(200_001) }, d)).rejects.toThrow(/too long/);
    await expect(routeOrchestration({ type: 'orchRolloverConfirm', loopId: 'loop-1', reply: 42 as unknown as string }, d)).rejects.toThrow(/Paste/);
    await expect(routeOrchestration({ type: 'orchRolloverStart', loopId: 'loop-1' }, deps())).rejects.toThrow(/not available/);
    expect(calls).toHaveLength(4);
  });
});

describe('engine-path rollover helpers (#31)', () => {
  const turn = (over: Partial<ChatTurn>): ChatTurn => ({ id: 't', projectId: 'loop-ro', session: 'coordinator', kind: 'next', text: 'Next', url: pool.coordinator.active.conversationUrl, state: 'pending', attempts: 0, createdAt: T0, updatedAt: T0, ...over });
  const full = { lastAssistantText: '', blocker: { kind: 'error' as const, message: 'The conversation is too long, please start a new chat to continue.' } };

  it('context exhaustion only proposes a rollover, for a linked loop\'s coordinator', () => {
    const p = loop();
    const reason = exhaustionProposal(p, turn({}), full, T0 + 5);
    expect(reason).toMatch(/rollover is proposed/);
    expect(reason).toMatch(/Nothing was started automatically/);
    expect(reason).toMatch(/This message was not sent/);
    expect(p.orchestration?.rolloverProposal).toEqual({ at: T0 + 5, evidence: expect.stringMatching(/conversation is full/) });
    expect(exhaustionProposal(loop({ orchestration: undefined }), turn({}), full, T0)).toBeUndefined();
    expect(exhaustionProposal(loop(), turn({ session: 'perplexity' }), full, T0)).toBeUndefined();
    expect(exhaustionProposal(loop(), turn({ state: 'replied' }), full, T0)).toBeUndefined();
    expect(exhaustionProposal(loop(), turn({}), { lastAssistantText: 'A long, normal reply. '.repeat(100) }, T0)).toBeUndefined();
  });

  it('holds only linked loops, and holds when the rollover state cannot be read', async () => {
    expect(await rolloverHolds(loop({ orchestration: undefined }), { isFrozen: async () => true })).toBe(false);
    expect(await rolloverHolds(loop(), undefined)).toBe(false);
    expect(await rolloverHolds(loop(), { isFrozen: async () => false })).toBe(false);
    expect(await rolloverHolds(loop(), { isFrozen: async () => true })).toBe(true);
    expect(await rolloverHolds(loop(), { isFrozen: async () => Promise.reject(new Error('db')) })).toBe(true);
  });

  it('carries open work and wave counters; refuses to start in unsafe states', () => {
    const a = (id: string, status: LoopAssignment['status'], required = true) => ({ status, v2: { assignmentId: id, agentId: `perplexity-${id}`, waveId: 'W-002', required } }) as unknown as LoopAssignment;
    expect(pendingWorkOf({ assignments: [a('A1', 'completed'), a('A2', 'research_in_progress'), a('A3', 'failed', false), a('A4', 'failed')] }).map((w) => w.assignmentId)).toEqual(['A2', 'A4']);
    const r = (seq: number, waveId: string | undefined, wave?: number) => ({ seq, ...(waveId && { wave: { waveId, wave } }) }) as unknown as LoopRound;
    expect(waveCountersOf({ rounds: [r(2, 'W-002', 2), r(1, 'W-001', 1), r(3, undefined)] })).toEqual({ lastWaveId: 'W-002', lastWave: 2, usedWaveIds: ['W-001', 'W-002'] });
    expect(waveCountersOf({ rounds: [] })).toEqual({ lastWave: 0, usedWaveIds: [] });
    const d = (p: LoopProject, turns: ChatTurn[] = []) => ({ project: p, turns });
    expect(rolloverStartProblem(d(loop()), pool, false)).toBeUndefined();
    expect(rolloverStartProblem(d(loop({ orchestration: undefined })), pool, false)).toMatch(/Link the loop/);
    expect(rolloverStartProblem(d(loop()), undefined, false)).toMatch(/no longer exists/);
    expect(rolloverStartProblem(d(loop()), { ...pool, archived: true }, false)).toMatch(/archived/);
    expect(rolloverStartProblem(d(loop()), pool, true)).toMatch(/already in progress/);
    expect(rolloverStartProblem(d(loop({ status: 'stopped' })), pool, false)).toMatch(/stopped/);
    for (const state of ['submitting', 'submitted', 'uncertain'] as const) expect(rolloverStartProblem(d(loop(), [turn({ state })]), pool, false)).toMatch(/in flight/);
    expect(rolloverStartProblem(d(loop(), [turn({ state: 'submitted', session: 'gemini' })]), pool, false)).toBeUndefined();
  });
});
