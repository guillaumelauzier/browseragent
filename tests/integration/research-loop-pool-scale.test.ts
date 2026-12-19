/**
 * Project registry through the engine path (#28): researcher pools of 1, 4 and
 * 10 agents per provider (Perplexity and Gemini) driven by the research loop
 * engine (dispatch, frozen roster, register gate), and cross-project
 * isolation: one project's receipts and register rows never satisfy another's.
 * Registry-level validation of the same sizes is in
 * tests/unit/orchestration-registry.test.ts. Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import { addResearcher } from '../../src/research/orchestration/registry';
import { perplexityUrl, seqRandom } from '../orchestrationFixtures';
import { pool } from './poolHarness';

describe('researcher pools of 1, 4 and 10 per provider through the engine (#28)', () => {
  it.each([1, 4, 10])('%i Perplexity + %i Gemini: each researcher dispatched once, roster frozen, gate opens on valid receipts', async (n) => {
    const s = await pool({ perplexity: n, gemini: n, tag: `sc${n}` });
    expect(s.rp.researchers.filter((r) => r.provider === 'perplexity')).toHaveLength(n);
    expect(s.rp.researchers.filter((r) => r.provider === 'gemini')).toHaveLength(n);
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching', 20);

    // A researcher added while the wave runs is not part of it (frozen roster).
    const cur = (await s.registry.get(s.rp.id))!;
    const grown = await s.registry.save(addResearcher(cur, { provider: 'perplexity', conversationUrl: perplexityUrl(`sc${n}-late`) }, s.clock.t, seqRandom('late')), cur.revision);
    const late = grown.researchers.at(-1)!;
    s.world.add(late.conversationUrl!, 'perplexity', () => ({ text: 'unexpected', polls: 1 }));

    const p = await s.until((x) => x.phase === 'ready', 600);
    expect(p.status).toBe('awaiting_user');
    const v = await s.engine.view(s.id);
    const round = v.rounds.at(-1)!;
    // The roster snapshot and the assignment list were frozen at dispatch: exactly the original 2n researchers.
    expect(round.wave!.roster.agents.map((a) => a.agentId).sort()).toEqual(s.rp.researchers.map((r) => r.id).sort());
    expect(round.wave!.assignmentIds).toHaveLength(2 * n);
    expect(s.world.userTexts(late.conversationUrl!)).toEqual([]);
    // One prompt per researcher, in its own conversation.
    for (const r of s.rp.researchers) expect(s.prompts(r.id)).toHaveLength(1);
    expect(v.assignments).toHaveLength(2 * n);
    expect(v.assignments.every((a) => a.status === 'completed' && a.v2?.receipt?.content === 'checked')).toBe(true);
    // Every receipt valid and integrated: the register gate opened, one row per evidence ID.
    expect(round.wave!.gate).toMatchObject({ open: true, problems: [] });
    expect(s.sheet.values).toHaveLength(2 * n + 1);
    expect(s.nexts).toHaveLength(1);
    expect(await s.leases.live(s.clock.t)).toEqual([]);
  });

  it('10 + 10: one required researcher without a document keeps "Next" blocked', async () => {
    const s = await pool({ perplexity: 10, gemini: 10, tag: 'sc10x' });
    const last = s.rp.researchers.at(-1)!;
    s.convs.get(last.id)!.respond = (text) => ({ text: '```json\n' + JSON.stringify({ type: 'delivery_receipt', assignment_id: text.match(/\[Assignment (\S+)/)![1], agent_id: last.id, status: 'failed' }) + '\n```', polls: 1 });
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    // The other 19 documents are verified; the wave waits for the required one (it never advances on its own).
    const p = await s.step(400);
    expect(p.phase).toBe('researching');
    await expect(s.engine.requestNext(s.id)).rejects.toThrow(/no verified document/);
    const v = await s.engine.view(s.id);
    expect(v.assignments.filter((a) => a.status === 'completed')).toHaveLength(19);
    expect(v.rounds.at(-1)!.wave!.gate).toBeUndefined();
    expect(s.world.userTexts(s.coord).some((t) => t.includes('verified_receipts'))).toBe(false);
    expect(s.nexts).toHaveLength(1);
  });
});

describe('cross-project isolation through the engine (#28)', () => {
  /** Project B runs a full wave first; project A then uses the same wave, assignment, evidence and file names in the same folder and register. */
  async function twoProjects() {
    const b = await pool({ tag: 'iso-b' });
    const a = await pool({ tag: 'iso-a', integrate: false, shared: b.shared });
    await b.engine.linkRegistry(b.id, b.rp.id);
    await b.engine.start(b.id);
    await b.until((x) => x.phase === 'ready');
    const bRows = b.sheet.values.length - 1;
    expect(bRows).toBe(4);
    const bFiles = (await b.engine.view(b.id)).assignments.map((x) => x.v2!.receipt!.fileId);
    return { a, b, bFiles };
  }

  it("project B's register rows never open project A's gate, even with the same wave, assignment and evidence IDs", async () => {
    const { a, b } = await twoProjects();
    await a.engine.linkRegistry(a.id, a.rp.id);
    await a.engine.start(a.id);
    const p = await a.until((x) => x.status === 'awaiting_user' && x.phase === 'reconciling');
    expect(p.blockedReason).toMatch(/master register does not record wave W-001/);
    const va = await a.engine.view(a.id);
    expect(va.rounds.at(-1)!.wave!.gate?.open).toBe(false);
    // Same IDs as B's rows, different documents.
    expect(va.assignments.map((x) => x.v2!.assignmentId).sort()).toEqual((await b.engine.view(b.id)).assignments.map((x) => x.v2!.assignmentId).sort());
    await expect(a.engine.requestNext(a.id)).rejects.toThrow(/master register/);
    expect(a.nexts).toHaveLength(1);
    // B is unaffected by A's open wave.
    expect((await b.engine.view(b.id)).rounds.at(-1)!.wave!.gate?.open).toBe(true);
  });

  it("a researcher of project A that reports project B's document gets no receipt, and A cannot advance", async () => {
    const { a, b, bFiles } = await twoProjects();
    const r0 = a.rp.researchers[0]!;
    const bAssignments = (await b.engine.view(b.id)).assignments;
    // A's first researcher claims B's document for the identically named assignment.
    a.convs.get(r0.id)!.respond = (text) => {
      const assignmentId = text.match(/\[Assignment (\S+)/)![1]!;
      const theirs = bAssignments.find((x) => x.v2!.assignmentId === assignmentId)!;
      const fileId = theirs.v2!.receipt!.fileId;
      return { text: '```json\n' + JSON.stringify({ type: 'delivery_receipt', assignment_id: assignmentId, agent_id: r0.id, wave_id: 'W-001', document_title: theirs.expectedFile, drive_url: `https://docs.google.com/document/d/${fileId}/edit`, file_id: fileId, evidence_ids: theirs.v2!.evidenceIds, status: 'published' }) + '\n```', polls: 1 };
    };
    await a.engine.linkRegistry(a.id, a.rp.id);
    await a.engine.start(a.id);
    await a.step(150);
    const va = await a.engine.view(a.id);
    const claimed = va.assignments.find((x) => x.v2!.agentId === r0.id)!;
    expect(claimed.verification.lastMessage).toMatch(/already counts/);
    expect(claimed.v2!.receipt).toBeUndefined();
    expect(claimed.status).not.toBe('completed');
    // No receipt of A points at any of B's documents, and nothing went to A's coordinator after "Next".
    for (const x of va.assignments) if (x.v2!.receipt) expect(bFiles).not.toContain(x.v2!.receipt.fileId);
    expect(a.world.userTexts(a.coord).some((t) => t.includes('verified_receipts'))).toBe(false);
    expect(va.project.phase).toBe('researching');
    expect(a.nexts).toHaveLength(1);
  });
});
