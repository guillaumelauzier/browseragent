/**
 * Shared researcher-pool loop harness (moved from research-loop-pool.test.ts
 * so the unified gate tests (#8) drive the same pool). Synthetic only: fake
 * chat pages, fake Drive, fake register.
 */
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import type { LoopProject } from '../../src/research/loop/types';
import { MemoryLeaseStore } from '../../src/research/orchestration/leases';
import { REGISTER_COLUMNS } from '../../src/research/orchestration/registerGate';
import { createProject, type NewResearcherInput, type RegistryProject } from '../../src/research/orchestration/registry';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { MemoryRolloverStore, RolloverManager } from '../../src/research/orchestration/rollover';
import { MemorySchedulerStateStore } from '../../src/research/orchestration/scheduler';
import { FakeDrive, FakeSheet } from '../orchestrationDriveFakes';
import { FOLDER_ID, SHEET_ID, T0, chatgptUrl, fixtureProject, geminiUrl, perplexityUrl, seqRandom } from '../orchestrationFixtures';
import { Clock, FakeChatWorld, FakeDrive as LegacyDrive, type Conversation, type Scripted } from './loopFakes';

export interface PoolOptions {
  /** The coordinator writes the register after the receipts (default true). */
  integrate?: boolean;
  /** Waves before "research_complete" (default 1). */
  waves?: number;
  /** A wrong nonce in the first reply. */
  staleNonce?: boolean;
  /** Researchers per provider (default 2 and 2). */
  perplexity?: number;
  gemini?: number;
  /** Fixture tag and registry project ID (default "pool" and "prj-pool"). */
  tag?: string;
  /** Another harness's world and stores: a second project in the same browser (cross-project tests). */
  shared?: PoolShared;
  /** A custom roster instead of the default counts. */
  researchers?: NewResearcherInput[];
}

/** The durable stores and fakes one extension instance owns. */
export interface PoolShared {
  clock: Clock;
  world: FakeChatWorld;
  drive: FakeDrive;
  sheet: FakeSheet;
  registry: MemoryRegistryStore;
  leases: MemoryLeaseStore;
  schedulerStore: MemorySchedulerStateStore;
  intents: MemoryRolloverStore;
  repo: MemoryLoopRepository;
}

export async function pool(o: PoolOptions = {}) {
  const clock = o.shared?.clock ?? new Clock();
  const world = o.shared?.world ?? new FakeChatWorld(clock);
  const drive = o.shared?.drive ?? new FakeDrive(clock.t);
  drive.folder(FOLDER_ID);
  const sheet = o.shared?.sheet ?? new FakeSheet();
  if (!o.shared) sheet.values = [[...REGISTER_COLUMNS]];
  const registry = o.shared?.registry ?? new MemoryRegistryStore();
  const tag = o.tag ?? 'pool';
  const project = o.researchers
    ? createProject({ id: `prj-${tag}`, name: 'Fixture pool', coordinatorUrl: chatgptUrl(`${tag}-coord-1`), researchers: o.researchers, drive: { folderId: FOLDER_ID, registerSpreadsheetId: SHEET_ID, registerRange: 'Register!A1:H' } }, T0, seqRandom(`${tag}x`))
    : fixtureProject({ id: `prj-${tag}`, tag, perplexity: o.perplexity ?? 2, gemini: o.gemini ?? 2 });
  const rp: RegistryProject = await registry.save(project, null);
  const leases = o.shared?.leases ?? new MemoryLeaseStore();
  const schedulerStore = o.shared?.schedulerStore ?? new MemorySchedulerStateStore();
  const intents = o.shared?.intents ?? new MemoryRolloverStore();
  const rollover = new RolloverManager({ intents, registry, now: clock.now });
  const repo = o.shared?.repo ?? new MemoryLoopRepository();
  const coord = rp.coordinator.active.conversationUrl;

  let waveNo = 0;
  let staleLeft = o.staleNonce ? 1 : 0;
  const nexts: string[] = [];
  const coordinatorScript = (text: string): Scripted => {
    const nonce = text.match(/\[bia nonce ([a-z0-9-]+)\]/)?.[1] ?? text.match(/Copy the nonce (n-[a-z0-9]+)/)?.[1];
    if (nonce) {
      nexts.push(text);
      const echo = staleLeft-- > 0 ? 'n-stale0000000000' : nonce;
      if (waveNo >= (o.waves ?? 1)) return { text: '```json\n' + JSON.stringify({ type: 'research_complete', protocol: 'bia.assignments/v2', project_id: rp.id, nonce: echo, final_summary: 'Done', final_deliverables: [] }) + '\n```', polls: 1 };
      const w = waveNo + 1;
      const waveId = `W-00${w}`;
      if (echo === nonce) waveNo = w;
      const assignments = rp.researchers.map((r, i) => ({ assignment_id: `${waveId}-A${i + 1}`, agent_id: r.id, provider: r.provider, objective: `Objective ${i + 1}`, prompt: `Research topic ${i + 1} of wave ${w}.`, deliverables: ['Doc'], expected_file: `${waveId}-A${i + 1}-Report`, evidence_ids: [`EV-${w}-${i + 1}`], completion_requirements: [] }));
      return { text: '```json\n' + JSON.stringify({ type: 'research_assignments', protocol: 'bia.assignments/v2', project_id: rp.id, wave_id: waveId, wave: w, nonce: echo, assignments, completion: false }) + '\n```', polls: 1 };
    }
    if (text.includes('verified_receipts')) {
      if (o.integrate !== false) integrate(text);
      return { text: 'Register updated.', polls: 1 };
    }
    return { text: 'Noted.', polls: 1 };
  };
  world.add(coord, 'chatgpt', coordinatorScript);

  /** What the coordinator does with the receipts: one register row per evidence ID. */
  const integrate = (text: string) => {
    const json = JSON.parse(text.slice(text.indexOf('```json') + 7, text.lastIndexOf('```'))) as { wave_id: string; receipts: { assignment_id: string; file_id: string; evidence_ids: string[] }[] };
    for (const r of json.receipts) for (const ev of r.evidence_ids) sheet.values.push([ev, r.assignment_id, json.wave_id, r.file_id, 'integrated', new Date(clock.t).toISOString()]);
  };

  const researcher = (agentId: string) => (text: string): Scripted => {
    const assignmentId = text.match(/\[Assignment (\S+)/)![1]!;
    const file = text.match(/named exactly "([^"]+)"/)![1]!;
    const waveId = text.match(/wave (W-\d+)/)![1]!;
    const evidence = (text.match(/evidence IDs ([^ ]+(?:, [^ ]+)*) in the document/)?.[1] ?? '').split(', ').filter(Boolean);
    drive.now = clock.t;
    const id = drive.doc(file, FOLDER_ID, `Report for ${assignmentId}. Evidence ${evidence.join(' ')}. ` + 'Synthetic findings. '.repeat(20));
    return { text: 'Findings.\n```json\n' + JSON.stringify({ type: 'delivery_receipt', assignment_id: assignmentId, agent_id: agentId, wave_id: waveId, document_title: file, drive_url: `https://docs.google.com/document/d/${id}/edit`, file_id: id, evidence_ids: evidence, status: 'published' }) + '\n```', polls: 2 };
  };
  const convs = new Map<string, Conversation>();
  for (const r of rp.researchers) convs.set(r.id, world.add(r.conversationUrl!, r.provider, researcher(r.id)));

  // The session check reads the pool's Drive folder through the loop's verifier.
  const legacyDrive = new LegacyDrive(clock);
  legacyDrive.folders.set(FOLDER_ID, 'Fixture pool folder');
  const deps: ConstructorParameters<typeof ResearchLoopEngine>[0] = {
    repo,
    chat: world,
    verifier: legacyDrive.verifier(),
    now: clock.now,
    timing: { replyQuietMs: 1_000, verifyIntervalMs: 5_000, verifyMaxIntervalMs: 20_000 },
    orchestration: { registry, scheduler: { store: schedulerStore }, leases, drive, sheets: sheet, rollover, random: () => 0.5 },
  };
  let engine = new ResearchLoopEngine(deps);
  /** A worker restart: a new engine over the same stores. */
  const restart = () => (engine = new ResearchLoopEngine(deps));
  const created = await engine.create({ projectName: `Pool loop ${tag}`, coordinatorUrl: coord, perplexity: { url: perplexityUrl(`legacy-px-${tag}`) }, gemini: { url: geminiUrl(`legacy-gm-${tag}`) }, autoContinue: false });
  // A loop that was initialised earlier and is between rounds.
  const ready: LoopProject = { ...(await repo.getProject(created.id))!, initializedAt: clock.t, phase: 'ready', status: 'awaiting_user' };
  await repo.putProject(ready);
  const id = created.id;

  const step = async (n = 1) => {
    let p: LoopProject | undefined;
    for (let i = 0; i < n; i++) {
      clock.tick(1_000);
      p = await engine.advance(id);
    }
    return p!;
  };
  const until = async (cond: (p: LoopProject) => boolean, max = 80) => {
    for (let i = 0; i < max; i++) {
      const p = await step();
      if (cond(p)) return p;
    }
    const v = await engine.view(id);
    throw new Error(`not reached: ${v.project.status}/${v.project.phase} ${v.project.blockedReason ?? ''} ${v.assignments.map((a) => `${a.v2?.agentId}:${a.status}:${a.error ?? ''}`).join(' | ')}`);
  };
  const prompts = (agentId: string) => world.userTexts(rp.researchers.find((r) => r.id === agentId)!.conversationUrl!);
  const shared: PoolShared = { clock, world, drive, sheet, registry, leases, schedulerStore, intents, repo };
  return {
    shared,
    deps,
    intents,
    coordinatorScript,
    clock,
    world,
    drive,
    sheet,
    registry,
    rp,
    leases,
    schedulerStore,
    rollover,
    repo,
    get engine() {
      return engine;
    },
    restart,
    id,
    step,
    until,
    nexts,
    convs,
    prompts,
    coord,
  };
}

