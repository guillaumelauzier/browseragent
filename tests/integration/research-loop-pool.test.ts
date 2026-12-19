/**
 * The research loop engine driving a researcher pool (opt-in link to a
 * registry project): roster snapshot and nonce in "Next", v2 envelopes,
 * scheduler and leases with the fencing token checked before every send,
 * rollover freeze, Drive delivery receipts and the master register gate.
 * Synthetic only: fake chat pages, fake Drive, fake register.
 */
import { describe, expect, it } from 'vitest';
import { updateResearcher } from '../../src/research/orchestration/registry';
import { SHEET_ID, chatgptUrl, geminiUrl, perplexityUrl } from '../orchestrationFixtures';
import { pool } from './poolHarness';

describe('research loop with a researcher pool (opt-in)', () => {
  it('runs a full wave: nonce "Next", pool dispatch under leases, receipts, register gate', async () => {
    const s = await pool();
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    const p = await s.until((x) => x.status === 'awaiting_user' && x.phase === 'ready');
    expect(p.blockedReason).toMatch(/Round complete/);

    // "Next" carried the briefing (roster IDs, never URLs) and a nonce.
    expect(s.nexts).toHaveLength(1);
    expect(s.nexts[0]).toMatch(/bia\.assignments\/v2/);
    expect(s.nexts[0]).toMatch(/\[bia nonce n-[a-z0-9]{16}\]$/);
    for (const r of s.rp.researchers) {
      expect(s.nexts[0]).toContain(r.id);
      expect(s.nexts[0]).not.toContain(r.conversationUrl!);
    }
    // Each researcher's own conversation got exactly its assignment; the legacy agents got nothing.
    for (const [i, r] of s.rp.researchers.entries()) expect(s.prompts(r.id)).toEqual([expect.stringContaining(`[Assignment W-001-A${i + 1} `)]);
    expect(s.world.calls.some((c) => c.url.includes('legacy'))).toBe(false);

    const v = await s.engine.view(s.id);
    expect(v.assignments).toHaveLength(4);
    for (const a of v.assignments) {
      expect(a.status).toBe('completed');
      expect(a.v2?.receipt).toMatchObject({ method: 'drive_api', content: 'checked', waveId: 'W-001' });
      expect(a.v2?.finished).toBe(true);
      expect(a.v2?.lease).toBeUndefined();
      expect(await s.leases.current(a.v2!.conversationKey, s.clock.t)).toBeUndefined();
    }
    // Receipts went to the coordinator (IDs only), and the register now has one row per evidence ID.
    const coordTexts = s.world.userTexts(s.coord);
    expect(coordTexts.at(-1)).toMatch(/verified_receipts/);
    expect(coordTexts.at(-1)).not.toMatch(/docs\.google\.com/);
    expect(s.sheet.values).toHaveLength(5);
    expect(s.sheet.calls.every((c) => c.startsWith('getValues:'))).toBe(true);
    const state = (await s.schedulerStore.load())!;
    expect(state.running).toEqual([]);
    expect(state.queue).toEqual([]);
    expect(p.orchestration?.briefedGeneration).toBe(1);
    expect(p.orchestration?.registerSnapshot).toHaveLength(4);

    // The next wave: no second briefing, a new nonce, then completion.
    await s.engine.requestNext(s.id);
    const done = await s.until((x) => x.status === 'completed');
    expect(done.phase).toBe('completed');
    expect(s.nexts).toHaveLength(2);
    expect(s.nexts[1]).toMatch(/^Next\n\[bia nonce /);
  });

  it('keeps "Next" blocked until the master register records the wave', async () => {
    const s = await pool({ integrate: false });
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    const p = await s.until((x) => x.status === 'awaiting_user' && x.phase === 'reconciling');
    expect(p.blockedReason).toMatch(/master register does not record wave W-001/);
    await expect(s.engine.requestNext(s.id)).rejects.toThrow(/master register/);
    expect(s.nexts).toHaveLength(1);

    // The owner fixes the register, then resumes: the gate is checked again (read-only) and opens.
    for (const a of (await s.engine.view(s.id)).assignments) s.sheet.values.push([a.v2!.evidenceIds[0]!, a.v2!.assignmentId, 'W-001', a.v2!.receipt!.fileId, 'integrated', new Date(s.clock.t).toISOString()]);
    const after = await s.engine.resume(s.id);
    expect(after.phase).toBe('ready');
    const rounds = (await s.repo.detail(s.id))!.rounds;
    expect(rounds.at(-1)!.state).toBe('completed');
    expect(rounds.at(-1)!.wave?.gate?.open).toBe(true);
  });

  it('never types into a conversation whose lease was taken over; sends once it is free again', async () => {
    const s = await pool();
    const first = s.rp.researchers[0]!;
    const conv = s.convs.get(first.id)!;
    // The page is busy, so nothing is typed in the step that leases it (the session check reads it once first).
    conv.pending = { text: 'earlier answer', polls: 4, left: 4 };
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching', 10);
    await s.step(1);
    const a = (await s.engine.view(s.id)).assignments.find((x) => x.v2?.agentId === first.id)!;
    expect(a.v2?.lease).toBeDefined();
    expect(s.prompts(first.id)).toEqual([]);

    // Another worker takes the conversation over (our lease released, a new token issued).
    await s.leases.release(a.v2!.conversationKey, a.v2!.lease!.fencingToken, s.clock.t);
    const other = await s.leases.acquire({ conversationKey: a.v2!.conversationKey, projectId: s.rp.id, agentId: first.id, holder: 'other-worker', now: s.clock.t, ttlMs: 60_000 });
    expect(other.ok).toBe(true);
    delete conv.pending;
    await s.step(3);
    expect(s.prompts(first.id)).toEqual([]);
    const turn = (await s.repo.detail(s.id))!.turns.find((t) => t.assignmentId === a.id)!;
    expect(turn.state).toBe('pending');
    expect(turn.error).toMatch(/in use elsewhere/);

    // The other worker is done: the assignment is sent with a fresh token.
    if (other.ok) await s.leases.release(other.lease.conversationKey, other.lease.fencingToken, s.clock.t);
    await s.until((x) => x.phase === 'ready');
    expect(s.prompts(first.id)).toHaveLength(1);
  });

  it('holds "Next" while a coordinator rollover is in progress', async () => {
    const s = await pool();
    await s.engine.linkRegistry(s.id, s.rp.id);
    const intent = await s.rollover.begin(s.rp.id, 'owner_request', { pending: [], waves: { lastWave: 0, usedWaveIds: [] } });
    await s.engine.start(s.id);
    // The pool's session check runs first; "Next" is then held.
    const p = await s.until((x) => x.status !== 'running', 5);
    expect(p.status).toBe('awaiting_user');
    expect(p.blockedReason).toMatch(/rollover is in progress/);
    expect(s.world.userTexts(s.coord)).toEqual([]);

    await s.rollover.rollback(intent.id, 'owner cancelled');
    await s.engine.resume(s.id);
    await s.until((x) => x.phase === 'ready');
    expect(s.nexts).toHaveLength(1);
  });

  it('rejects a reply that does not echo the nonce, and dispatches nothing', async () => {
    const s = await pool({ staleNonce: true });
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching');
    const coord = s.world.userTexts(s.coord);
    expect(coord[1]).toMatch(/nonce mismatch/);
    expect(coord[1]).toMatch(/Copy the nonce n-/);
    const v = await s.engine.view(s.id);
    expect(v.rounds.at(-1)!.researchId).toBe('W-001');
    expect(v.assignments).toHaveLength(4);
  });

  it('lets an optional researcher fail without blocking the wave; required ones still gate it', async () => {
    const s = await pool();
    const optional = s.rp.researchers[3]!;
    const rp = await s.registry.save(updateResearcher(s.rp, optional.id, { required: false }, s.clock.t), s.rp.revision);
    s.rp.researchers.splice(0, 4, ...rp.researchers);
    // The optional researcher reports that it could not publish.
    s.convs.get(optional.id)!.respond = (text) => ({ text: '```json\n' + JSON.stringify({ type: 'delivery_receipt', assignment_id: text.match(/\[Assignment (\S+)/)![1], agent_id: optional.id, status: 'failed' }) + '\n```', polls: 1 });
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    const p = await s.until((x) => x.phase === 'ready');
    expect(p.status).toBe('awaiting_user');
    const v = await s.engine.view(s.id);
    expect(v.assignments.find((a) => a.v2?.agentId === optional.id)!.status).toBe('failed');
    expect(s.world.userTexts(s.coord).at(-1)).toMatch(/Not delivered \(optional researchers, do not record\): W-001-A4/);
    expect(s.sheet.values).toHaveLength(4);
  });

  it('refuses links that could not pass the gates, and links only between waves', async () => {
    const s = await pool();
    await expect(s.engine.linkRegistry(s.id, 'prj-missing')).rejects.toThrow(/No such researcher-pool project/);
    const noRegister = await s.registry.save({ ...s.rp, drive: { ...s.rp.drive, registerSpreadsheetId: undefined as unknown as string } }, s.rp.revision);
    await expect(s.engine.linkRegistry(s.id, noRegister.id)).rejects.toThrow(/no master register/);
    await s.registry.save({ ...noRegister, drive: { ...noRegister.drive, registerSpreadsheetId: SHEET_ID } }, noRegister.revision);
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching');
    await s.engine.pause(s.id);
    await expect(s.engine.linkRegistry(s.id, null)).rejects.toThrow(/never changes protocol halfway/);
  });

  it('gives conversations and scheduler slots back when the loop is stopped', async () => {
    const s = await pool();
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching');
    await s.step(1);
    await s.engine.stop(s.id);
    const state = (await s.schedulerStore.load())!;
    expect(state.running).toEqual([]);
    expect(state.queue).toEqual([]);
    expect(await s.leases.live(s.clock.t)).toEqual([]);
  });
  describe('session check of pool conversations', () => {
    const signIn = { kind: 'login' as const, message: 'Sign in to continue.' };

    it('checks every researcher conversation before the first "Next" and blocks on a required one that cannot be used', async () => {
      const s = await pool();
      const [, px1] = s.rp.researchers;
      s.convs.get(px1!.id)!.blocker = signIn;
      await s.engine.linkRegistry(s.id, s.rp.id);
      await s.engine.start(s.id);
      const p = await s.until((x) => x.status !== 'running', 5);
      expect(p.status).toBe('awaiting_user');
      expect(p.phase).toBe('checking_sessions');
      expect(p.blockedReason).toMatch(new RegExp(`Researcher .*\\(${px1!.id}\\): Sign in to continue`));
      // Nothing went to the coordinator, and the loop's two legacy agents were never opened.
      expect(s.world.userTexts(s.coord)).toEqual([]);
      expect(s.world.calls.some((c) => c.url.includes('legacy'))).toBe(false);
      const checks = p.orchestration!.researcherChecks!;
      expect(Object.keys(checks).sort()).toEqual(s.rp.researchers.map((r) => r.id).sort());
      expect(checks[px1!.id]).toMatchObject({ ok: false, message: 'Sign in to continue.' });
      expect(Object.values(checks).filter((c) => c.ok)).toHaveLength(3);

      // Signed in again: resuming checks again and the wave starts.
      delete s.convs.get(px1!.id)!.blocker;
      await s.engine.resume(s.id);
      await s.until((x) => x.phase === 'ready');
      expect(s.nexts).toHaveLength(1);
      expect((await s.engine.view(s.id)).project.orchestration!.researcherChecks![px1!.id]!.ok).toBe(true);
    });

    it('warns about an optional researcher that cannot be used, and counts one at its usage limit as usable', async () => {
      const s = await pool();
      const [px0, , gm0, gm1] = s.rp.researchers;
      const rp = await s.registry.save(updateResearcher(s.rp, gm1!.id, { required: false }, s.clock.t), s.rp.revision);
      s.rp.researchers.splice(0, 4, ...rp.researchers);
      s.convs.get(gm1!.id)!.blocker = signIn;
      s.convs.get(gm0!.id)!.blocker = { kind: 'rate_limit', message: 'You have reached your usage limit. Try again in 5 minutes.' };
      await s.engine.linkRegistry(s.id, s.rp.id);
      await s.engine.start(s.id);
      const p = await s.until((x) => x.phase === 'researching', 5);
      const checks = p.orchestration!.researcherChecks!;
      expect(checks[gm1!.id]!.ok).toBe(false);
      expect(checks[gm0!.id]).toMatchObject({ ok: true, message: expect.stringMatching(/usage limit/) });
      expect(checks[px0!.id]!.ok).toBe(true);
      const v = await s.engine.view(s.id);
      expect(v.events.some((e) => e.level === 'warning' && e.message.includes(`Optional researcher`) && e.message.includes(gm1!.id))).toBe(true);
    });

    it('checks a researcher whose conversation changed between waves before the next "Next"', async () => {
      const s = await pool({ waves: 2 });
      await s.engine.linkRegistry(s.id, s.rp.id);
      await s.engine.start(s.id);
      await s.until((x) => x.phase === 'ready');
      expect(s.nexts).toHaveLength(1);
      const moved = s.rp.researchers[2]!;
      const url = geminiUrl('pool-moved-1');
      const rp = await s.registry.save(updateResearcher((await s.registry.get(s.rp.id))!, moved.id, { conversationUrl: url }, s.clock.t), (await s.registry.get(s.rp.id))!.revision);
      s.rp.researchers.splice(0, 4, ...rp.researchers);
      const conv = s.world.add(url, 'gemini', () => undefined);
      conv.blocker = signIn;
      await s.engine.requestNext(s.id);
      const p = await s.until((x) => x.status !== 'running', 5);
      expect(p.phase).toBe('checking_sessions');
      expect(p.blockedReason).toMatch(/Sign in to continue/);
      expect(s.nexts).toHaveLength(1);
      expect(p.orchestration!.researcherChecks![moved.id]).toMatchObject({ ok: false, url });
    });
  });

  describe('usage limits (scheduler cooldowns)', () => {
    const limit = (minutes: number) => ({ kind: 'rate_limit' as const, message: `You have reached your usage limit. Try again in ${minutes} minutes.` });

    it('cools down only the conversation at its limit, then sends once the time has passed', async () => {
      const s = await pool();
      const first = s.rp.researchers[0]!;
      const conv = s.convs.get(first.id)!;
      conv.blocker = limit(5);
      await s.engine.linkRegistry(s.id, s.rp.id);
      await s.engine.start(s.id);
      await s.until((x) => x.phase === 'researching', 10);
      await s.step(2);
      expect(s.prompts(first.id)).toEqual([]);
      // The other Perplexity researcher is not held: the limit is per conversation, not per provider.
      expect(s.prompts(s.rp.researchers[1]!.id)).toHaveLength(1);
      const state = (await s.schedulerStore.load())!;
      expect(state.cooldowns).toEqual([expect.objectContaining({ scope: 'conversation', key: expect.stringMatching(/^perplexity:/), reason: expect.stringMatching(/usage limit/) })]);
      // Five minutes from the notice, as the page said.
      expect(state.cooldowns[0]!.until - s.clock.t).toBeLessThanOrEqual(5 * 60_000);
      // The unsent assignment gave its slot back; it is queued again, not running.
      expect(state.running.map((r) => r.item.agentId)).not.toContain(first.id);
      expect(state.queue.map((q) => q.agentId)).toContain(first.id);
      const v = await s.engine.view(s.id);
      expect(v.project.capabilities?.perplexity?.quota?.state ?? 'unknown').not.toBe('blocked');
      const turn = v.turns.find((t) => t.researcherId === first.id)!;
      expect(turn.state).toBe('pending');
      expect(turn.error).toMatch(/usage limit until about/);
      expect(v.events.some((e) => /no new work goes to its conversation until about/.test(e.message))).toBe(true);

      // The notice goes away; the prompt still waits for the cooldown, then is sent once.
      delete conv.blocker;
      await s.step(2);
      expect(s.prompts(first.id)).toEqual([]);
      s.clock.tick(5 * 60_000);
      await s.until((x) => x.phase === 'ready');
      expect(s.prompts(first.id)).toHaveLength(1);
    });

    it('treats a second conversation at its limit on the same account as an account-wide limit', async () => {
      const s = await pool({
        researchers: [
          { provider: 'perplexity', conversationUrl: perplexityUrl('acct-px-0'), role: 'A' },
          { provider: 'perplexity', conversationUrl: perplexityUrl('acct-px-1'), role: 'B' },
          { provider: 'perplexity', conversationUrl: perplexityUrl('acct-px-2'), role: 'C' },
          { provider: 'gemini', conversationUrl: geminiUrl('acct-gm-1', 1), role: 'D' },
          { provider: 'gemini', conversationUrl: geminiUrl('acct-gm-2', 2), role: 'E' },
        ],
      });
      const [px0, px1, px2, gm1, gm2] = s.rp.researchers;
      s.convs.get(px0!.id)!.blocker = limit(20);
      s.convs.get(px1!.id)!.blocker = limit(20);
      // Busy in the first research step, so it is not sent before the limit is known (the session check reads it once first).
      s.convs.get(px2!.id)!.pending = { text: 'earlier answer', polls: 3, left: 3 };
      s.convs.get(gm1!.id)!.blocker = limit(20);
      await s.engine.linkRegistry(s.id, s.rp.id);
      await s.engine.start(s.id);
      await s.until((x) => x.phase === 'researching', 10);
      await s.step(4);
      const cooling = (await s.schedulerStore.load())!.cooldowns.map((c) => c.key);
      const key = (r: typeof px0) => cooling.find((k) => k.includes(r!.conversationUrl!.split('fixture-')[1]!));
      // Both Perplexity conversations at the limit, and the third one on the same account.
      expect(key(px0)).toBeDefined();
      expect(key(px1)).toBeDefined();
      expect(key(px2)).toBeDefined();
      expect(s.prompts(px2!.id)).toEqual([]);
      // Gemini account 1 is at its limit; account 2 is another account and keeps working.
      expect(key(gm1)).toBeDefined();
      expect(key(gm2)).toBeUndefined();
      expect(s.prompts(gm2!.id)).toHaveLength(1);
      const v = await s.engine.view(s.id);
      expect(v.events.some((e) => /the limit is the account's/.test(e.message))).toBe(true);
    });
  });

  describe('coordinator rollover (owner-driven)', () => {
    const newCoord = chatgptUrl('pool-coord-2');
    type Pool = Awaited<ReturnType<typeof pool>>;
    /** The successor conversation: confirms the handoff (or answers `reply`), then behaves like the coordinator. */
    const successor = (s: Pool, reply?: (ready: string) => string) => {
      const old = s.world.conv(s.coord).respond;
      return s.world.add(newCoord, 'chatgpt', (text, c) => {
        const ready = text.match(/\{"type":"coordinator_ready"[^\n]*\}/)?.[0];
        if (ready) return { text: reply ? reply(ready) : 'Taking over.\n```json\n' + ready + '\n```', polls: 1 };
        return old(text, c);
      });
    };
    const ticks = async (s: Pool, n: number) => {
      for (let k = 0; k < n; k++) {
        s.clock.tick(1_000);
        await s.engine.tick();
      }
    };
    const status = async (s: Pool) => (await s.engine.rolloverStatus(s.id))!;

    it('moves the coordinator mid-wave: holds "Next" and the receipts, hands off, verifies, activates once', async () => {
      const s = await pool({ waves: 2 });
      await s.engine.linkRegistry(s.id, s.rp.id);
      await s.engine.start(s.id);
      await s.until((x) => x.phase === 'researching', 10);
      const urls = s.rp.researchers.map((r) => [r.id, r.conversationUrl]);

      const begun = await s.engine.rolloverBegin(s.id);
      expect(begun).toMatchObject({ state: 'requested', trigger: 'owner_request', oldGeneration: 1, pendingCount: 4, lastWaveId: 'W-001', newConversation: false });
      const oldTexts = s.world.userTexts(s.coord).length;
      await expect(s.engine.rolloverBegin(s.id)).rejects.toThrow(/already in progress/);
      await s.engine.pause(s.id);
      await expect(s.engine.linkRegistry(s.id, null)).rejects.toThrow(/rollover is in progress|never changes protocol/);
      await s.engine.resume(s.id);

      successor(s);
      await expect(s.engine.rolloverCapture(s.id, perplexityUrl('not-chatgpt'))).rejects.toThrow(/ChatGPT conversation/);
      await expect(s.engine.rolloverCapture(s.id, s.coord)).rejects.toThrow(/already used by this project|another/);
      const ready = await s.engine.rolloverCapture(s.id, newCoord);
      expect(ready.state).toBe('handoff_prepared');
      expect(ready.handoffChars).toBeGreaterThan(200);
      expect(s.world.userTexts(newCoord)).toEqual([]);

      const sent = await s.engine.rolloverSend(s.id);
      expect(sent.state).toBe('handoff_submitted');
      const handoff = s.world.userTexts(newCoord);
      expect(handoff).toHaveLength(1);
      expect(handoff[0]).toMatch(/coordinator handoff/);
      expect(handoff[0]).toMatch(/W-001-A1/);
      expect(handoff[0]).toMatch(/This project now uses the bia\.assignments\/v2 assignment protocol/);

      // The background follows the new conversation, and the wave goes on meanwhile.
      await ticks(s, 6);
      expect((await status(s)).state).toBe('activated');
      const rp = (await s.registry.get(s.rp.id))!;
      expect(rp.coordinator.active).toMatchObject({ generation: 2, conversationUrl: newCoord });
      expect(rp.coordinator.archived.map((g) => g.generation)).toEqual([1]);
      expect(rp.researchers.map((r) => [r.id, r.conversationUrl])).toEqual(urls);
      let v = await s.engine.view(s.id);
      expect(v.project.config.coordinatorUrl).toBe(newCoord);
      expect(v.project.orchestration!.briefedGeneration).toBe(2);
      expect(v.ops.coordinatorGeneration).toBe(2);
      expect(v.events.some((e) => /Coordinator generation 2 is active/.test(e.message))).toBe(true);

      // The held receipts go to the new coordinator; the old one got nothing after the rollover began.
      if (v.project.status !== 'running') await s.engine.resume(s.id);
      await s.until((x) => x.phase === 'ready');
      expect(s.world.userTexts(newCoord).some((t) => t.includes('verified_receipts'))).toBe(true);
      expect(s.world.userTexts(s.coord)).toHaveLength(oldTexts);

      // The next "Next" goes to the new coordinator without a second briefing.
      await s.engine.requestNext(s.id);
      await s.until((x) => x.phase === 'researching');
      const next = s.world.userTexts(newCoord).find((t) => /\[bia nonce /.test(t))!;
      expect(next).not.toMatch(/This project now uses/);
      v = await s.engine.view(s.id);
      expect(v.rounds.at(-1)!.researchId).toBe('W-002');
      expect(s.world.userTexts(s.coord)).toHaveLength(oldTexts);
    });

    it('checks an unclear send on the page and never types the handoff twice', async () => {
      const s = await pool();
      await s.engine.linkRegistry(s.id, s.rp.id);
      await s.engine.rolloverBegin(s.id);
      const conv = successor(s);
      await s.engine.rolloverCapture(s.id, newCoord);
      conv.unclearSubmit = true;
      expect((await s.engine.rolloverSend(s.id)).state).toBe('submit_uncertain');
      // Not on the page: back to "ready to send", nothing re-sent by itself.
      expect((await s.engine.rolloverCheck(s.id))!.state).toBe('handoff_prepared');
      expect(s.world.submissions(newCoord)).toHaveLength(1);
      expect((await s.engine.rolloverSend(s.id)).state).toBe('handoff_submitted');
      expect(s.world.userTexts(newCoord)).toHaveLength(1);
      // A send repeated after the handoff is on the page is refused, not typed.
      await expect(s.engine.rolloverSend(s.id)).rejects.toThrow(/Not now/);
      await ticks(s, 5);
      expect((await status(s)).state).toBe('activated');
    });

    it('rolls back after three replies that are not the confirmation; the old coordinator stays active', async () => {
      const s = await pool();
      await s.engine.linkRegistry(s.id, s.rp.id);
      await s.engine.rolloverBegin(s.id);
      const conv = successor(s, () => 'I will take over.');
      await s.engine.rolloverCapture(s.id, newCoord);
      await s.engine.rolloverSend(s.id);
      await ticks(s, 4);
      expect((await status(s)).verifyAttempts).toBe(1);
      for (const text of ['Ready!', 'Done.']) {
        conv.messages.push({ role: 'assistant', text });
        conv.lastChange = s.clock.t;
        await ticks(s, 3);
      }
      const r = await status(s);
      expect(r).toMatchObject({ state: 'rolled_back', done: true });
      expect((await s.registry.get(s.rp.id))!.coordinator.active).toMatchObject({ generation: 1, conversationUrl: s.coord });
      const v = await s.engine.view(s.id);
      expect(v.project.config.coordinatorUrl).toBe(s.coord);
      expect(await s.rollover.isFrozen(s.rp.id)).toBe(false);
      expect(v.events.some((e) => /rolled back/.test(e.message))).toBe(true);

      // "Next" goes to the old coordinator again.
      await s.engine.start(s.id);
      await s.until((x) => x.phase === 'researching');
      expect(s.nexts).toHaveLength(1);
      expect(s.world.userTexts(newCoord).some((t) => /\[bia nonce /.test(t))).toBe(false);
    });

    it('refuses a rollover while a coordinator message is outstanding, and lets the owner roll back', async () => {
      const s = await pool();
      await expect(s.engine.rolloverBegin(s.id)).rejects.toThrow(/linked to a researcher pool/);
      await s.engine.linkRegistry(s.id, s.rp.id);
      await s.engine.start(s.id);
      // "Next" was typed in the first step and its reply is not in yet.
      await s.step(1);
      const coordTurn = (await s.engine.view(s.id)).turns.find((t) => t.session === 'coordinator')!;
      expect(coordTurn.state).toBe('submitted');
      await expect(s.engine.rolloverBegin(s.id)).rejects.toThrow(/still outstanding/);
      await s.until((x) => x.phase === 'researching');
      await s.engine.rolloverBegin(s.id);
      const r = await s.engine.rolloverRollback(s.id);
      expect(r).toMatchObject({ state: 'rolled_back', done: true });
      await expect(s.engine.rolloverSend(s.id)).rejects.toThrow(/No coordinator rollover is in progress/);
      expect(await s.rollover.isFrozen(s.rp.id)).toBe(false);
    });
  });
});
