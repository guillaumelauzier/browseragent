/**
 * ChatGPT coordinator rollover and atomic conversation replacement (issue #31,
 * extends #23).
 *
 * When the coordinator conversation is exhausted (explicit context-limit
 * signal) or the owner asks for a new one, the project moves to a new
 * coordinator generation without losing work:
 *
 *   requested            dispatch is frozen; pending work, wave counters and
 *                        the old URL are recorded in a durable intent
 *   conversation_captured the new private conversation, created by the owner
 *                        or an authorized flow, is captured once and checked
 *   handoff_prepared     master prompt (pinned version, #30) + bounded recovery
 *                        handoff, fingerprinted before sending (#39)
 *   handoff_submitted    sent; an unclear send is `submit_uncertain` and is
 *                        reconciled, never blindly re-sent
 *   verified             the new coordinator echoed project ID and nonce
 *   activated            ONE compare-and-set registry save made the new
 *                        generation active and archived the old one
 *   rolled_back          failure: the old generation stayed active
 *
 * The registry is changed exactly once, by a compare-and-set save that keeps
 * exactly one active generation (enforced by the registry schema). A crash at
 * any point leaves either the old or the new generation active, never both or
 * none; `recover()` reconciles the intent with the registry. Researcher IDs,
 * researcher URLs and wave IDs are never touched. New URLs are written only to
 * the local registry (#44).
 */
import { STORES, requestToPromise, transactionDone } from '../../storage/indexeddb/db';
import { isRecord, jsonCandidates } from '../delegation';
import { promptFingerprint } from '../loop/dispatch';
import { markerFor } from '../loop/protocol';
import { ASSIGNMENT_PROTOCOL } from './assignmentProtocol';
import { RegistryError, conversationKeyOf, projectConversationUrls, type CoordinatorGeneration, type RegistryProject } from './registry';
import type { RegistryStore } from './RegistryStore';

export type RolloverTrigger = 'context_exhausted' | 'owner_request';

export type RolloverState =
  | 'requested'
  | 'conversation_captured'
  | 'handoff_prepared'
  | 'handoff_submitted'
  | 'submit_uncertain'
  | 'verified'
  | 'activated'
  | 'rolled_back';

export const TERMINAL_ROLLOVER: readonly RolloverState[] = ['activated', 'rolled_back'];

export interface PendingWork {
  assignmentId: string;
  agentId: string;
  waveId: string;
  status: string;
}

export interface RolloverIntent {
  kind: 'rollover';
  id: string;
  projectId: string;
  state: RolloverState;
  trigger: RolloverTrigger;
  /** Registry revision and generation when the rollover began. */
  baseRevision: number;
  oldGeneration: number;
  oldUrl: string;
  newUrl?: string;
  promptVersionId?: string;
  /** Open work carried over to the new coordinator, unchanged. */
  pending: PendingWork[];
  /** Wave counters are carried over, never reset. */
  waves: { lastWaveId?: string; lastWave: number; usedWaveIds: string[] };
  nonce: string;
  marker: string;
  handoff?: { text: string; fingerprint: string };
  verifyAttempts: number;
  error?: string;
  log: { at: number; state: RolloverState; note?: string }[];
  createdAt: number;
  updatedAt: number;
}

export class RolloverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RolloverError';
  }
}

export const MAX_VERIFY_ATTEMPTS = 3;
export const MAX_HANDOFF_CHARS = 60_000;
const MAX_PENDING_IN_HANDOFF = 500;

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

export interface RolloverStore {
  get(id: string): Promise<RolloverIntent | undefined>;
  put(i: RolloverIntent): Promise<void>;
  list(): Promise<RolloverIntent[]>;
}

export class MemoryRolloverStore implements RolloverStore {
  readonly intents = new Map<string, RolloverIntent>();
  async get(id: string) {
    const i = this.intents.get(id);
    return i ? structuredClone(i) : undefined;
  }
  async put(i: RolloverIntent) {
    this.intents.set(i.id, structuredClone(i));
  }
  async list() {
    return [...this.intents.values()].map((i) => structuredClone(i));
  }
}

export class IndexedDbRolloverStore implements RolloverStore {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}
  async get(id: string) {
    const db = await this.getDb();
    const r = (await requestToPromise(db.transaction(STORES.orchestrationState, 'readonly').objectStore(STORES.orchestrationState).get(id))) as RolloverIntent | undefined;
    return r?.kind === 'rollover' ? r : undefined;
  }
  async put(i: RolloverIntent) {
    const db = await this.getDb();
    const tx = db.transaction(STORES.orchestrationState, 'readwrite');
    tx.objectStore(STORES.orchestrationState).put(structuredClone(i));
    await transactionDone(tx);
  }
  async list() {
    const db = await this.getDb();
    return (await requestToPromise(db.transaction(STORES.orchestrationState, 'readonly').objectStore(STORES.orchestrationState).index('kind').getAll('rollover'))) as RolloverIntent[];
  }
}

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

/** Whether new work may be dispatched for the project: never while a rollover is in progress. */
export function dispatchFrozen(intents: readonly RolloverIntent[], projectId: string): boolean {
  return intents.some((i) => i.projectId === projectId && !TERMINAL_ROLLOVER.includes(i.state));
}

/** The bounded recovery handoff appended to the master prompt for the new coordinator. */
export function recoveryHandoff(i: Pick<RolloverIntent, 'projectId' | 'oldGeneration' | 'pending' | 'waves' | 'nonce' | 'marker'>): string {
  const pending = i.pending.slice(0, MAX_PENDING_IN_HANDOFF);
  return [
    `[Browser Agent · coordinator handoff · ref ${i.marker}]`,
    `This conversation replaces coordinator generation ${i.oldGeneration} of project ${i.projectId}. Continue the same research; do not restart it.`,
    `Last wave: ${i.waves.lastWaveId ? `${i.waves.lastWaveId} (wave ${i.waves.lastWave})` : 'none yet'}. Wave IDs already used (never reuse): ${i.waves.usedWaveIds.slice(-200).join(', ') || 'none'}.`,
    'Open assignments carried over (keep their IDs; do not assign them again):',
    ...(pending.length ? pending.map((p) => `- ${p.assignmentId} → ${p.agentId} (${p.waveId}, ${p.status})`) : ['- none']),
    ...(i.pending.length > pending.length ? [`- …and ${i.pending.length - pending.length} more`] : []),
    '',
    'Confirm you have taken over by replying with exactly this JSON object in a ```json block:',
    '```json',
    JSON.stringify({ type: 'coordinator_ready', protocol: ASSIGNMENT_PROTOCOL, project_id: i.projectId, nonce: i.nonce }),
    '```',
  ].join('\n');
}

/** Why a confirmation was refused: `project` means it names another project (a wrong conversation, rolled back at once by callers that choose to). */
export type ReadyProblem = 'no_reply' | 'count' | 'project' | 'nonce' | 'protocol';
export type ReadyCheck = { ok: true } | { ok: false; error: string; code: ReadyProblem };

/** Verifies the new coordinator's confirmation: exactly one ready object with this project and nonce. */
export function checkReady(reply: string, projectId: string, nonce: string): ReadyCheck {
  if (!reply?.trim() || reply.length > 1_000_000) return { ok: false, code: 'no_reply', error: 'The new coordinator gave no usable reply.' };
  const found = jsonCandidates(reply.trim(), (v) => isRecord(v) && v.type === 'coordinator_ready');
  if (found.length !== 1) return { ok: false, code: 'count', error: found.length ? 'The reply contains more than one confirmation.' : 'The reply contains no coordinator_ready confirmation.' };
  const o = found[0]!;
  if (o.project_id !== projectId) return { ok: false, code: 'project', error: 'The confirmation names a different project.' };
  if (o.nonce !== nonce) return { ok: false, code: 'nonce', error: 'The confirmation does not carry this handoff\'s nonce.' };
  if (o.protocol !== ASSIGNMENT_PROTOCOL) return { ok: false, code: 'protocol', error: 'The confirmation uses another protocol version.' };
  return { ok: true };
}

/** The registry change of an activation: coordinator fields only. */
export function activatedProject(p: RegistryProject, i: RolloverIntent, now: number): RegistryProject {
  if (!i.newUrl) throw new RolloverError('No new conversation was captured.');
  const next = structuredClone(p);
  const old: CoordinatorGeneration = { ...next.coordinator.active, state: 'archived', archivedAt: now, archiveReason: 'rollover' };
  next.coordinator = {
    active: { generation: i.oldGeneration + 1, conversationUrl: i.newUrl, state: 'active', activatedAt: now, ...(i.promptVersionId && { promptVersionId: i.promptVersionId }) },
    archived: [...next.coordinator.archived, old],
  };
  next.updatedAt = now;
  return next;
}

/* ------------------------------------------------------------------ */
/* Manager                                                             */
/* ------------------------------------------------------------------ */

export interface RolloverDeps {
  intents: RolloverStore;
  registry: RegistryStore;
  now: () => number;
  /** Random source for intent IDs and nonces (deterministic in tests). */
  random?: () => string;
}

export class RolloverManager {
  constructor(private readonly d: RolloverDeps) {}

  private rand(): string {
    if (this.d.random) return this.d.random();
    const b = new Uint8Array(8);
    crypto.getRandomValues(b);
    return Array.from(b, (x) => (x % 36).toString(36)).join('');
  }

  private async load(id: string): Promise<RolloverIntent> {
    const i = await this.d.intents.get(id);
    if (!i) throw new RolloverError(`No rollover ${id}.`);
    return i;
  }

  private async save(i: RolloverIntent, state: RolloverState, note?: string): Promise<RolloverIntent> {
    const now = this.d.now();
    i.state = state;
    i.updatedAt = now;
    i.log.push({ at: now, state, ...(note && { note: note.slice(0, 300) }) });
    if (i.log.length > 100) i.log.splice(0, i.log.length - 100);
    await this.d.intents.put(i);
    return i;
  }

  private expect(i: RolloverIntent, ...states: RolloverState[]): void {
    if (!states.includes(i.state)) throw new RolloverError(`The rollover is ${i.state}; expected ${states.join(' or ')}.`);
  }

  async isFrozen(projectId: string): Promise<boolean> {
    return dispatchFrozen(await this.d.intents.list(), projectId);
  }

  /** Freezes dispatch and records everything the new coordinator will need. */
  async begin(projectId: string, trigger: RolloverTrigger, carry: { pending: PendingWork[]; waves: RolloverIntent['waves']; promptVersionId?: string }): Promise<RolloverIntent> {
    if (await this.isFrozen(projectId)) throw new RolloverError('A coordinator rollover is already in progress for this project.');
    const p = await this.d.registry.get(projectId);
    if (!p) throw new RolloverError(`No project ${projectId}.`);
    if (p.archived) throw new RolloverError('The project is archived.');
    const now = this.d.now();
    const id = `rollover:${projectId}:${p.coordinator.active.generation}:${this.rand()}`;
    const i: RolloverIntent = {
      kind: 'rollover',
      id,
      projectId,
      state: 'requested',
      trigger,
      baseRevision: p.revision,
      oldGeneration: p.coordinator.active.generation,
      oldUrl: p.coordinator.active.conversationUrl,
      ...((carry.promptVersionId ?? p.coordinator.active.promptVersionId) && { promptVersionId: carry.promptVersionId ?? p.coordinator.active.promptVersionId }),
      pending: structuredClone(carry.pending),
      waves: structuredClone(carry.waves),
      nonce: `n-${this.rand()}`.toLowerCase().replace(/[^a-z0-9-]/g, '').padEnd(10, '0').slice(0, 40),
      marker: markerFor(id),
      verifyAttempts: 0,
      log: [],
      createdAt: now,
      updatedAt: now,
    };
    return this.save(i, 'requested', trigger);
  }

  /**
   * Captures the new conversation's actual URL, once. It must be an existing
   * ChatGPT conversation that no project (this one's archives included) uses.
   */
  async captureConversation(id: string, observedUrl: string): Promise<RolloverIntent> {
    const i = await this.load(id);
    if (i.newUrl) {
      if (conversationKeyOf(i.newUrl) === conversationKeyOf(observedUrl)) return i;
      throw new RolloverError('A different new conversation was already captured for this rollover; it is not replaced.');
    }
    this.expect(i, 'requested');
    const key = conversationKeyOf(observedUrl);
    if (!key?.startsWith('chatgpt:')) throw new RolloverError('The new coordinator must be an existing ChatGPT conversation (a /c/… link).');
    for (const p of await this.d.registry.list()) {
      if (projectConversationUrls(p).some((u) => conversationKeyOf(u) === key)) throw new RolloverError(p.id === i.projectId ? 'This conversation was already used by this project.' : 'This conversation belongs to another project.');
    }
    i.newUrl = observedUrl.trim();
    return this.save(i, 'conversation_captured');
  }

  /** Fixes the exact text to send: the rendered master prompt plus the recovery handoff. */
  async prepareHandoff(id: string, renderedMasterPrompt: string): Promise<RolloverIntent> {
    const i = await this.load(id);
    this.expect(i, 'conversation_captured');
    const text = `${renderedMasterPrompt.trim()}\n\n${recoveryHandoff(i)}`;
    if (text.length > MAX_HANDOFF_CHARS) throw new RolloverError(`The handoff is longer than ${MAX_HANDOFF_CHARS} characters.`);
    i.handoff = { text, fingerprint: promptFingerprint(text) };
    return this.save(i, 'handoff_prepared');
  }

  /** The text to type, refused if it changed since it was prepared. */
  async handoffText(id: string): Promise<string> {
    const i = await this.load(id);
    this.expect(i, 'handoff_prepared');
    if (!i.handoff || promptFingerprint(i.handoff.text) !== i.handoff.fingerprint) throw new RolloverError('The prepared handoff changed after it was recorded; prepare it again.');
    return i.handoff.text;
  }

  /** Records the send outcome. `unclear` is reconciled later; it is never re-sent automatically. */
  async recordSubmit(id: string, outcome: 'sent' | 'unclear' | 'not_sent'): Promise<RolloverIntent> {
    const i = await this.load(id);
    this.expect(i, 'handoff_prepared', 'submit_uncertain');
    if (outcome === 'not_sent') return this.save(i, 'handoff_prepared', 'not sent');
    return this.save(i, outcome === 'sent' ? 'handoff_submitted' : 'submit_uncertain');
  }

  /** Reconciles an unclear send by looking for the handoff marker in the new conversation. */
  async reconcileSubmit(id: string, markersInConversation: readonly string[]): Promise<RolloverIntent> {
    const i = await this.load(id);
    this.expect(i, 'submit_uncertain');
    return markersInConversation.includes(i.marker) ? this.save(i, 'handoff_submitted', 'found marker') : this.save(i, 'handoff_prepared', 'marker not found: safe to send');
  }

  /** Checks the new coordinator's confirmation. Too many bad replies roll back. */
  async verify(id: string, reply: string): Promise<RolloverIntent> {
    const i = await this.load(id);
    this.expect(i, 'handoff_submitted');
    const r = checkReady(reply, i.projectId, i.nonce);
    if (r.ok) return this.save(i, 'verified');
    i.verifyAttempts++;
    i.error = r.error;
    if (i.verifyAttempts >= MAX_VERIFY_ATTEMPTS) return this.rollback(id, `Verification failed ${i.verifyAttempts} times: ${r.error}`, i);
    return this.save(i, 'handoff_submitted', r.error);
  }

  /** The single registry change: compare-and-set from the revision the rollover began at. */
  async activate(id: string): Promise<RolloverIntent> {
    const i = await this.load(id);
    if (i.state === 'activated') return i;
    this.expect(i, 'verified');
    const p = await this.d.registry.get(i.projectId);
    if (!p) return this.rollback(id, 'The project was deleted.', i);
    if (this.isActivatedIn(p, i)) return this.save(i, 'activated', 'already active');
    if (p.coordinator.active.generation !== i.oldGeneration) return this.rollback(id, 'Another coordinator generation became active meanwhile.', i);
    try {
      await this.d.registry.save(activatedProject(p, i, this.d.now()), p.revision);
    } catch (e) {
      if (e instanceof RegistryError) return this.rollback(id, e.message, i);
      throw e;
    }
    return this.save(i, 'activated');
  }

  /** Abandons the rollover; the old generation stays active and dispatch resumes. */
  async rollback(id: string, reason: string, loaded?: RolloverIntent): Promise<RolloverIntent> {
    const i = loaded ?? (await this.load(id));
    if (TERMINAL_ROLLOVER.includes(i.state)) return i;
    const p = await this.d.registry.get(i.projectId);
    // The registry already switched (a crash between the save and this record): it is activated, not rolled back.
    if (p && this.isActivatedIn(p, i)) return this.save(i, 'activated', 'reconciled');
    i.error = reason.slice(0, 500);
    return this.save(i, 'rolled_back', reason);
  }

  /**
   * After a restart: an intent whose new generation is already active in the
   * registry is marked activated; every other unfinished intent keeps its
   * state (dispatch stays frozen) so the owner, or the caller, resumes it —
   * except `requested` intents with nothing captured, which are left as they are.
   */
  async recover(): Promise<RolloverIntent[]> {
    const out: RolloverIntent[] = [];
    for (const i of await this.d.intents.list()) {
      if (TERMINAL_ROLLOVER.includes(i.state)) continue;
      const p = await this.d.registry.get(i.projectId);
      if (p && this.isActivatedIn(p, i)) out.push(await this.save(i, 'activated', 'recovered'));
      else if (!p) out.push(await this.rollback(i.id, 'The project no longer exists.', i));
      else out.push(i);
    }
    return out;
  }

  private isActivatedIn(p: RegistryProject, i: RolloverIntent): boolean {
    return !!i.newUrl && p.coordinator.active.generation === i.oldGeneration + 1 && conversationKeyOf(p.coordinator.active.conversationUrl) === conversationKeyOf(i.newUrl);
  }
}
