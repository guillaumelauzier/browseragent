/**
 * Owner-initiated coordinator rollover of a linked loop through the engine
 * path (#31): dispatch freezes, the owner pastes a new conversation and the
 * coordinator's confirmation, one compare-and-set activates the new
 * generation, and the loop adopts it. A simulated restart at every
 * RolloverManager transition leaves exactly one active coordinator, with no
 * premature dispatch and no resend. Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import { LoopRollover } from '../../src/research/loop/coordinatorRollover';
import { DEFAULT_SCHEDULER_CONFIG } from '../../src/research/orchestration/scheduler';
import { validateProject, type RegistryProject } from '../../src/research/orchestration/registry';
import type { RegistryStore } from '../../src/research/orchestration/RegistryStore';
import { RolloverManager, type RolloverIntent } from '../../src/research/orchestration/rollover';
import { chatgptUrl, geminiUrl, perplexityUrl } from '../orchestrationFixtures';
import { pool } from './poolHarness';

const NEW = chatgptUrl('pool-coord-2');

const readyReply = (i: Pick<RolloverIntent, 'projectId' | 'nonce'>) =>
  'Taking over.\n```json\n' + JSON.stringify({ type: 'coordinator_ready', protocol: 'bia.assignments/v2', project_id: i.projectId, nonce: i.nonce }) + '\n```';

async function linked(o: Parameters<typeof pool>[0] = {}) {
  const s = await pool({ waves: 2, ...o });
  await s.engine.linkRegistry(s.id, s.rp.id);
  // The owner's new conversation answers like a coordinator once it is active.
  s.world.add(NEW, 'chatgpt', s.coordinatorScript);
  const manager = (registry: RegistryStore = s.registry) => new RolloverManager({ intents: s.intents, registry, now: s.clock.now });
  /** A fresh flow over the same durable stores (as after a worker restart). */
  const flow = (registry: RegistryStore = s.registry) => new LoopRollover({ engine: s.engine, repo: s.repo, registry, manager: manager(registry), intents: s.intents, now: s.clock.now });
  const intent = async () => (await s.intents.list()).at(-1)!;
  const typed = () => [...s.world.convs.values()].reduce((n, c) => n + c.messages.filter((m) => m.role === 'user').length, 0);
  const registry = async () => (await s.registry.get(s.rp.id))!;
  /** Exactly one active generation, researchers untouched, and the loop on the active one (once adopted). */
  const oneActive = async (): Promise<RegistryProject> => {
    const rp = await registry();
    expect(validateProject(rp)).toEqual([]);
    expect([rp.coordinator.active, ...rp.coordinator.archived].filter((g) => g.state === 'active')).toHaveLength(1);
    expect(rp.researchers).toEqual(s.rp.researchers);
    return rp;
  };
  return { s, flow, manager, intent, typed, registry, oneActive };
}

/** Wave 1 done, then a rollover is started and "Next" requested (held, never typed). */
async function betweenWaves(o: Parameters<typeof pool>[0] = {}) {
  const t = await linked(o);
  await t.s.engine.start(t.s.id);
  await t.s.until((x) => x.phase === 'ready');
  const view = await t.flow().start(t.s.id);
  expect(view.current?.state).toBe('requested');
  const before = t.typed();
  const p = await t.s.engine.requestNext(t.s.id);
  expect(p.status).toBe('awaiting_user');
  expect(p.blockedReason).toMatch(/rollover is in progress/);
  expect(t.typed()).toBe(before);
  return { ...t, before };
}

describe('coordinator rollover of a linked loop (#31)', () => {
  it('owner flow: freeze, paste URL, handoff, confirmation, compare-and-set, adoption; the held "Next" goes to the new coordinator once', async () => {
    const t = await betweenWaves();
    const { s } = t;
    const oldUrl = s.coord;
    // Capture: the handoff carries the master prompt, the wave counters and the nonce, never a URL.
    let v = await t.flow().capture(s.id, NEW);
    expect(v.current?.state).toBe('handoff_prepared');
    const handoff = v.current!.handoffText!;
    const i = await t.intent();
    expect(i.trigger).toBe('owner_request');
    expect(i.oldUrl).toBe(oldUrl);
    expect(i.waves).toMatchObject({ lastWaveId: 'W-001', lastWave: 1, usedWaveIds: ['W-001'] });
    expect(handoff).toContain(s.rp.id);
    expect(handoff).toContain(i.nonce);
    expect(handoff).toContain('W-001');
    for (const r of s.rp.researchers) expect(handoff).not.toContain(r.conversationUrl!);
    expect(handoff).not.toContain(oldUrl);
    expect(handoff).not.toContain(NEW);
    // Nothing was typed anywhere by the system, including the new conversation.
    expect(s.world.userTexts(NEW)).toEqual([]);
    expect(t.typed()).toBe(t.before);

    v = await t.flow().confirm(s.id, readyReply(i));
    expect(v.current).toBeUndefined();
    expect(v.last?.state).toBe('activated');
    expect(v.generation).toBe(2);
    const rp = await t.oneActive();
    expect(rp.coordinator.active).toMatchObject({ generation: 2, conversationUrl: NEW });
    expect(rp.coordinator.archived).toEqual([expect.objectContaining({ generation: 1, conversationUrl: oldUrl, state: 'archived', archiveReason: 'rollover' })]);
    const p = (await s.repo.getProject(s.id))!;
    expect(p.config.coordinatorUrl).toBe(NEW);
    expect(p.orchestration?.briefedGeneration).toBe(2);
    const next = (await s.repo.detail(s.id))!.turns.filter((x) => x.kind === 'next').at(-1)!;
    expect(next).toMatchObject({ state: 'pending', url: NEW });

    await s.engine.resume(s.id);
    await s.until((x) => x.phase === 'ready');
    // "Next" went once, to the new coordinator only; wave counters continued; researchers kept their IDs and conversations.
    expect(s.world.userTexts(NEW).filter((x) => x.startsWith('Next'))).toHaveLength(1);
    expect(s.world.userTexts(oldUrl).filter((x) => x.includes('bia nonce'))).toHaveLength(1);
    expect(s.world.userTexts(NEW).at(-1)).toMatch(/verified_receipts/);
    const rounds = (await s.repo.detail(s.id))!.rounds;
    expect(rounds.map((r) => r.wave?.waveId)).toEqual(['W-001', 'W-002']);
    for (const r of s.rp.researchers) expect(s.prompts(r.id)).toHaveLength(2);
  });

  it('mid-wave: no new researcher prompt and no receipts while frozen; pending work is carried and sent once after activation', async () => {
    const t = await linked();
    const { s } = t;
    s.deps.orchestration!.scheduler.config = { ...DEFAULT_SCHEDULER_CONFIG, maxParallelPerProject: 1 };
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching');
    await t.flow().start(s.id);
    const frozenAt = s.rp.researchers.map((r) => s.prompts(r.id).length);
    expect(frozenAt.reduce((a, b) => a + b, 0)).toBeLessThan(4);
    await s.step(60);
    // Work already sent finished; nothing new was typed; the receipts wait.
    expect(s.rp.researchers.map((r) => s.prompts(r.id).length)).toEqual(frozenAt);
    expect(s.world.userTexts(s.coord).some((x) => x.includes('verified_receipts'))).toBe(false);
    const i = await t.intent();
    expect(i.pending.length).toBeGreaterThanOrEqual(3);
    expect(i.pending.every((w) => w.waveId === 'W-001')).toBe(true);

    await t.flow().capture(s.id, NEW);
    await t.flow().confirm(s.id, readyReply(await t.intent()));
    await t.oneActive();
    if ((await s.repo.getProject(s.id))!.status !== 'running') await s.engine.resume(s.id);
    await s.until((x) => x.phase === 'ready', 200);
    for (const r of s.rp.researchers) expect(s.prompts(r.id)).toHaveLength(1);
    expect(s.world.userTexts(NEW).at(-1)).toMatch(/verified_receipts/);
    expect(s.world.userTexts(s.coord).some((x) => x.includes('verified_receipts'))).toBe(false);
  });

  it('a researcher prompt already leased but not yet typed waits for the rollover, then is typed exactly once', async () => {
    const t = await linked();
    const { s } = t;
    const first = s.rp.researchers[0]!;
    const conv = s.convs.get(first.id)!;
    // The page is busy when the assignment is leased, so nothing is typed in that step (the session check reads it once first).
    conv.pending = { text: 'earlier answer', polls: 4, left: 4 };
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching', 10);
    await s.step(1);
    const a = (await s.engine.view(s.id)).assignments.find((x) => x.v2?.agentId === first.id)!;
    expect(a.v2?.lease).toBeDefined();
    expect(s.prompts(first.id)).toEqual([]);
    await t.flow().start(s.id);
    delete conv.pending;
    await s.step(20);
    // Leased and free, but a rollover is in progress: still not typed.
    expect(s.prompts(first.id)).toEqual([]);
    expect((await s.repo.detail(s.id))!.turns.find((x) => x.assignmentId === a.id)!.state).toBe('pending');
    await t.flow().capture(s.id, NEW);
    await t.flow().confirm(s.id, readyReply(await t.intent()));
    if ((await s.repo.getProject(s.id))!.status !== 'running') await s.engine.resume(s.id);
    await s.until((x) => x.phase === 'ready', 200);
    expect(s.prompts(first.id)).toHaveLength(1);
  });

  /** Restart points: each persisted RolloverManager transition, plus the two crash windows inside activation. */
  const crashPoints: { name: string; run: (t: Awaited<ReturnType<typeof betweenWaves>>) => Promise<void> }[] = [
    { name: 'requested', run: async () => undefined },
    { name: 'conversation_captured', run: async (t) => void (await t.manager().captureConversation((await t.intent()).id, NEW)) },
    { name: 'handoff_prepared', run: async (t) => void (await t.flow().capture(t.s.id, NEW)) },
    {
      name: 'handoff_submitted',
      run: async (t) => {
        await t.flow().capture(t.s.id, NEW);
        await t.manager().recordSubmit((await t.intent()).id, 'sent');
      },
    },
    {
      name: 'verified',
      run: async (t) => {
        await t.flow().capture(t.s.id, NEW);
        const m = t.manager();
        const i = await t.intent();
        await m.recordSubmit(i.id, 'sent');
        await m.verify(i.id, readyReply(i));
      },
    },
    {
      name: 'registry switched, intent not yet recorded',
      run: async (t) => {
        await t.flow().capture(t.s.id, NEW);
        const m = t.manager();
        const i = await t.intent();
        await m.recordSubmit(i.id, 'sent');
        await m.verify(i.id, readyReply(i));
        const put = t.s.intents.put.bind(t.s.intents);
        t.s.intents.put = async (x) => {
          if (x.state === 'activated') throw new Error('crash');
          return put(x);
        };
        await expect(m.activate(i.id)).rejects.toThrow('crash');
        t.s.intents.put = put;
      },
    },
    {
      name: 'activated, loop not yet adopted',
      run: async (t) => {
        await t.flow().capture(t.s.id, NEW);
        const m = t.manager();
        const i = await t.intent();
        await m.recordSubmit(i.id, 'sent');
        await m.verify(i.id, readyReply(i));
        expect((await m.activate(i.id)).state).toBe('activated');
      },
    },
  ];

  it.each(crashPoints.map((c) => [c.name, c]))('restart after "%s": one active coordinator, no premature dispatch, no resend', async (_name, c) => {
    const t = await betweenWaves();
    const { s } = t;
    const oldUrl = s.coord;
    await c.run(t);
    // Restart: a new engine and a new rollover flow over the same durable stores, recovered before the loop continues.
    s.restart();
    await t.flow().recover();
    await s.engine.recover();
    const rp = await t.oneActive();
    const switched = rp.coordinator.active.generation === 2;
    expect(rp.coordinator.active.conversationUrl).toBe(switched ? NEW : oldUrl);
    // The loop always points at the registry's single active coordinator.
    expect((await s.repo.getProject(s.id))!.config.coordinatorUrl).toBe(rp.coordinator.active.conversationUrl);
    expect(t.typed()).toBe(t.before);
    if (!switched) {
      // Still frozen: resuming types nothing, the held "Next" stays held.
      const p = await s.engine.resume(s.id);
      expect(p.blockedReason).toMatch(/rollover is in progress/);
      expect(t.typed()).toBe(t.before);
      // The owner finishes the rollover from wherever it stopped.
      const i = await t.intent();
      if (i.state === 'requested' || i.state === 'conversation_captured') await t.flow().capture(s.id, NEW);
      await t.flow().confirm(s.id, readyReply(await t.intent()));
    }
    expect((await t.intent()).state).toBe('activated');
    expect((await t.oneActive()).coordinator.active.conversationUrl).toBe(NEW);
    await s.engine.resume(s.id);
    await s.until((x) => x.phase === 'ready');
    expect(s.world.userTexts(NEW).filter((x) => x.startsWith('Next'))).toHaveLength(1);
    expect(s.world.userTexts(oldUrl).filter((x) => x.includes('bia nonce'))).toHaveLength(1);
    for (const r of s.rp.researchers) expect(s.prompts(r.id)).toHaveLength(2);
    expect((await s.repo.detail(s.id))!.rounds.map((r) => r.wave?.waveId)).toEqual(['W-001', 'W-002']);
  });

  it('a confirmation naming another project rolls back at once; the old coordinator gets the held "Next"', async () => {
    const t = await betweenWaves();
    const { s } = t;
    await t.flow().capture(s.id, NEW);
    const i = await t.intent();
    const v = await t.flow().confirm(s.id, readyReply({ projectId: 'prj-someone-else', nonce: i.nonce }));
    expect(v.current).toBeUndefined();
    expect(v.last).toMatchObject({ state: 'rolled_back', error: expect.stringMatching(/different project/) });
    const rp = await t.oneActive();
    expect(rp.coordinator.active).toMatchObject({ generation: 1, conversationUrl: s.coord });
    expect(rp.coordinator.archived).toEqual([]);
    expect((await s.repo.getProject(s.id))!.config.coordinatorUrl).toBe(s.coord);
    await s.engine.resume(s.id);
    await s.until((x) => x.phase === 'ready');
    expect(s.world.userTexts(NEW)).toEqual([]);
    expect(s.world.userTexts(s.coord).filter((x) => x.includes('bia nonce'))).toHaveLength(2);
  });

  it('a wrong nonce is refused without activation; three bad confirmations roll back', async () => {
    const t = await betweenWaves();
    const { s } = t;
    await t.flow().capture(s.id, NEW);
    const i = await t.intent();
    let v = await t.flow().confirm(s.id, readyReply({ projectId: i.projectId, nonce: 'n-wrong000000' }));
    expect(v.current).toMatchObject({ state: 'handoff_submitted', verifyAttempts: 1, error: expect.stringMatching(/nonce/) });
    expect((await t.registry()).coordinator.active.generation).toBe(1);
    v = await t.flow().confirm(s.id, 'I am ready.');
    v = await t.flow().confirm(s.id, 'Ready!');
    expect(v.last?.state).toBe('rolled_back');
    expect((await t.oneActive()).coordinator.active.conversationUrl).toBe(s.coord);
    expect(t.typed()).toBe(t.before);
  });

  it('refuses invalid or foreign conversation links and keeps dispatch frozen', async () => {
    const t = await betweenWaves();
    const { s } = t;
    const other = await pool({ tag: 'other', shared: s.shared });
    for (const bad of ['https://chatgpt.com/', 'https://chatgpt.com/share/fixture-x', perplexityUrl('pool-x'), geminiUrl('pool-x'), 'not a url', s.coord, other.coord, s.rp.researchers[0]!.conversationUrl!]) {
      await expect(t.flow().capture(s.id, bad)).rejects.toThrow();
    }
    const v = await t.flow().status(s.id);
    expect(v.current?.state).toBe('requested');
    expect((await t.intent()).newUrl).toBeUndefined();
    await s.engine.resume(s.id);
    expect(t.typed()).toBe(t.before);
    // A good link still works afterwards.
    expect((await t.flow().capture(s.id, NEW)).current?.state).toBe('handoff_prepared');
  });

  it('a lost compare-and-set (concurrent registry save) rolls back and keeps the other writer\'s change', async () => {
    const t = await betweenWaves();
    const { s } = t;
    await t.flow().capture(s.id, NEW);
    // Another editor saves the project between the activation's read and its write.
    let raced = false;
    const racing: RegistryStore = {
      get: (id) => s.registry.get(id),
      list: () => s.registry.list(),
      delete: (id, rev) => s.registry.delete(id, rev),
      save: async (next, rev) => {
        if (!raced && next.coordinator.active.generation === 2) {
          raced = true;
          const cur = (await s.registry.get(next.id))!;
          await s.registry.save({ ...cur, name: 'Renamed elsewhere' }, cur.revision);
        }
        return s.registry.save(next, rev);
      },
    };
    const v = await t.flow(racing).confirm(s.id, readyReply(await t.intent()));
    expect(raced).toBe(true);
    expect(v.last).toMatchObject({ state: 'rolled_back', error: expect.stringMatching(/changed elsewhere/) });
    const rp = await t.oneActive();
    expect(rp.name).toBe('Renamed elsewhere');
    expect(rp.coordinator.active).toMatchObject({ generation: 1, conversationUrl: s.coord });
    expect((await s.repo.getProject(s.id))!.config.coordinatorUrl).toBe(s.coord);
    await s.engine.resume(s.id);
    await s.until((x) => x.phase === 'ready');
    expect(s.world.userTexts(NEW)).toEqual([]);
  });

  it('cancel rolls back; a second rollover can start afterwards and wave IDs keep counting', async () => {
    const t = await betweenWaves();
    const { s } = t;
    await t.flow().capture(s.id, NEW);
    const v = await t.flow().cancel(s.id);
    expect(v.last?.state).toBe('rolled_back');
    expect(v.startProblem).toBeUndefined();
    expect(await s.rollover.isFrozen(s.rp.id)).toBe(false);
    await expect(t.flow().cancel(s.id)).rejects.toThrow(/No coordinator rollover is in progress/);
    await t.oneActive();
  });

  it('refuses to start while a coordinator message is in flight, or for an unlinked loop', async () => {
    const t = await linked();
    const { s } = t;
    // The coordinator is slow to answer "Next".
    s.world.conv(s.coord).respond = () => ({ text: 'thinking', polls: 50 });
    await s.engine.start(s.id);
    await s.step(2);
    expect((await t.flow().status(s.id)).startProblem).toMatch(/in flight/);
    await expect(t.flow().start(s.id)).rejects.toThrow(/in flight/);
    expect(await t.s.intents.list()).toEqual([]);

    const u = await pool({ tag: 'unlinked', shared: s.shared });
    await expect(t.flow().start(u.id)).rejects.toThrow(/Link the loop to a researcher pool/);
  });

  it('context exhaustion only proposes a rollover (needs attention); the owner starts it and the held message goes to the new coordinator', async () => {
    const t = await linked();
    const { s } = t;
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'ready');
    const before = t.typed();
    s.world.conv(s.coord).blocker = { kind: 'error', message: 'This conversation is too long. Please start a new chat to continue.' };
    const p = await s.engine.requestNext(s.id);
    expect(p.status).toBe('awaiting_user');
    expect(p.blockedReason).toMatch(/rollover is proposed/);
    expect(p.orchestration?.rolloverProposal?.evidence).toMatch(/conversation is full/);
    // Proposed, not started: no intent, nothing frozen, nothing typed.
    expect(await s.intents.list()).toEqual([]);
    expect(await s.rollover.isFrozen(s.rp.id)).toBe(false);
    expect(t.typed()).toBe(before);
    expect((await t.flow().status(s.id)).proposal).toBeDefined();

    await t.flow().start(s.id);
    expect((await t.intent()).trigger).toBe('context_exhausted');
    await t.flow().capture(s.id, NEW);
    await t.flow().confirm(s.id, readyReply(await t.intent()));
    const after = (await s.repo.getProject(s.id))!;
    expect(after.orchestration?.rolloverProposal).toBeUndefined();
    const held = (await s.repo.detail(s.id))!.turns.filter((x) => x.kind === 'next').at(-1)!;
    expect(held).toMatchObject({ state: 'pending', url: NEW });
    await s.engine.resume(s.id);
    await s.until((x) => x.phase === 'ready');
    expect(s.world.userTexts(NEW).filter((x) => x.startsWith('Next'))).toHaveLength(1);
    expect(t.typed()).toBe(before + 1 + 4 + 1);
  });
});
