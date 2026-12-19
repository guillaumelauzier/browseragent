import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { neverTyped, rolloverCarry, rolloverTrigger, rolloverView } from '../../src/research/loop/rolloverFlow';
import type { ChatTurn, LoopAssignment, LoopRound } from '../../src/research/loop/types';
import type { RolloverIntent } from '../../src/research/orchestration/rollover';
import { RolloverPanelView } from '../../src/ui/components/loop/RolloverPanel';
import { T0, chatgptUrl } from '../orchestrationFixtures';

const assignment = (id: string, status: LoopAssignment['status'], required = true) => ({ id, status, v2: { assignmentId: id, agentId: `agent-${id}`, waveId: id.slice(0, 5), required } }) as unknown as LoopAssignment;
const round = (seq: number, waveId?: string, wave?: number) => ({ id: `r${seq}`, seq, ...(waveId && { wave: { nonce: 'n-x', roster: {}, waveId, wave } }) }) as unknown as LoopRound;

const intent = (over: Partial<RolloverIntent> = {}): RolloverIntent => ({
  kind: 'rollover',
  id: 'rollover:prj-ui:1:abc',
  projectId: 'prj-ui',
  state: 'handoff_prepared',
  trigger: 'context_exhausted',
  baseRevision: 3,
  oldGeneration: 1,
  oldUrl: chatgptUrl('ui-coord-1'),
  newUrl: chatgptUrl('ui-coord-2'),
  pending: [{ assignmentId: 'W-002-A1', agentId: 'px-1', waveId: 'W-002', status: 'dispatched' }],
  waves: { lastWaveId: 'W-002', lastWave: 2, usedWaveIds: ['W-001', 'W-002'] },
  nonce: 'n-fixture0001',
  marker: 'bia-0123456789ab',
  handoff: { text: 'Fixture handoff text '.repeat(10), fingerprint: 'f' },
  verifyAttempts: 0,
  log: [{ at: T0, state: 'requested', note: 'context_exhausted' }],
  createdAt: T0,
  updatedAt: T0,
  ...over,
});

describe('coordinator rollover helpers', () => {
  it('carries open assignments and every used wave ID, never resetting the counter', () => {
    const carry = rolloverCarry([round(2, 'W-002', 2), round(1, 'W-001', 1), round(3)], [assignment('W-002-A1', 'prompt_submitted'), assignment('W-002-A2', 'completed'), assignment('W-002-A3', 'failed', false)]);
    expect(carry.pending).toEqual([{ assignmentId: 'W-002-A1', agentId: 'agent-W-002-A1', waveId: 'W-002', status: 'prompt_submitted' }]);
    expect(carry.waves).toEqual({ lastWaveId: 'W-002', lastWave: 2, usedWaveIds: ['W-001', 'W-002'] });
    expect(rolloverCarry([], []).waves).toEqual({ lastWave: 0, usedWaveIds: [] });
  });

  it('names a full conversation as the trigger, otherwise the owner', () => {
    expect(rolloverTrigger({ error: 'The coordinator conversation is full. Start the coordinator rollover…' })).toBe('context_exhausted');
    expect(rolloverTrigger({ error: 'No reply within 10 min.' })).toBe('owner_request');
    expect(rolloverTrigger(undefined)).toBe('owner_request');
  });

  it('moves only coordinator messages that were never typed anywhere', () => {
    const t = (over: Partial<ChatTurn>) => ({ state: 'pending', ...over }) as ChatTurn;
    expect(neverTyped(t({}))).toBe(true);
    expect(neverTyped(t({ state: 'blocked', attemptLog: [{ at: T0, outcome: 'not_sent' }] }))).toBe(true);
    expect(neverTyped(t({ state: 'blocked', submittedAt: T0 }))).toBe(false);
    expect(neverTyped(t({ attemptLog: [{ at: T0, outcome: 'unclear' }] }))).toBe(false);
    expect(neverTyped(t({ state: 'failed' }))).toBe(false);
  });

  it('shows the rollover step by step without conversation URLs or the handoff text', () => {
    const i = intent();
    const view = rolloverView(i);
    expect(view).toMatchObject({ state: 'handoff_prepared', done: false, newConversation: true, pendingCount: 1, handoffChars: i.handoff!.text.length });
    const props = { generation: 1, url: '', busy: false, onUrl: () => undefined, onAction: () => undefined };
    const html = renderToStaticMarkup(<RolloverPanelView rollover={view} {...props} />);
    expect(html).toContain('Send handoff to the new coordinator');
    expect(html).toContain('the conversation was full');
    expect(html).toContain('Roll back');
    for (const secret of [i.oldUrl, i.newUrl!, i.handoff!.text.slice(0, 30), i.nonce]) expect(html).not.toContain(secret);

    expect(renderToStaticMarkup(<RolloverPanelView rollover={rolloverView(intent({ state: 'requested', newUrl: undefined as unknown as string }))} {...props} />)).toContain('Capture conversation');
    expect(renderToStaticMarkup(<RolloverPanelView rollover={rolloverView(intent({ state: 'handoff_submitted' }))} {...props} />)).toContain('Check now');
    const none = renderToStaticMarkup(<RolloverPanelView rollover={null} {...props} />);
    expect(none).toContain('Start coordinator rollover');
    expect(none).toContain('generation 2');
    const last = renderToStaticMarkup(<RolloverPanelView rollover={rolloverView(intent({ state: 'activated' }))} {...props} />);
    expect(last).toContain('Last rollover');
    expect(last).toContain('Start coordinator rollover');
  });
});
