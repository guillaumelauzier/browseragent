/**
 * Assignment delivery receipts with independent Drive content checks (#37).
 *
 * Extends the #22 publication verifier (../loop/DriveVerifier.ts) for v2
 * assignments (#35). A researcher's delivery report is untrusted model output
 * and only ever a pointer: a delivery counts only when read-only Drive APIs
 * show a document that
 *
 *  - exists, is not trashed and is not a folder;
 *  - sits in the assignment's authorized folder or one of its subfolders
 *    (ancestry walked with `fileMeta`, at most `maxDepth` levels);
 *  - changed after dispatch, and — when it already existed in the pre-dispatch
 *    baseline — has a different revision than the baseline;
 *  - is not claimed by another assignment's receipt;
 *  - (content mode) is not empty, contains the assignment's marker, every
 *    expected section heading and every expected evidence ID.
 *
 * The result is a `DeliveryReceipt` binding project, wave, assignment, file,
 * parent, ancestry, revision and a SHA-256 content fingerprint.
 * `recheckReceipt` re-reads the file before "Next" (#38) and reports files
 * that were moved, changed, trashed or became inaccessible.
 *
 * Nothing here writes to Drive. Access errors (auth, 403, 404 of the folder)
 * are `inaccessible`, never verified.
 */
import type { DriveFileMeta, FolderListing } from '../../integrations/google-drive/DriveClient';
import { FOLDER_MIME } from '../../integrations/google-drive/DriveClient';
import { AgentError, toActionError } from '../../shared/types/results';
import type { AssignmentV2, DeliveryReportV2 } from './assignmentProtocol';

/** Read-only Drive access. `DriveClient` satisfies it. */
export interface DriveReadPort {
  fileMeta(id: string): Promise<DriveFileMeta>;
  listFolder(folderId: string, modifiedAfter?: Date): Promise<DriveFileMeta[]>;
  /**
   * Optional (#37): the paged listing and whether it was cut off. `DriveClient`
   * has it; ports without it are treated as complete (in-memory fakes).
   */
  listFolderPaged?(folderId: string, modifiedAfter?: Date): Promise<FolderListing>;
  readText(file: Pick<DriveFileMeta, 'id' | 'mimeType'>): Promise<string>;
}

export const RECEIPT_SCHEMA = 1 as const;

export const RECEIPT_LIMITS = {
  /** Folder levels walked up from a file to its authorized folder. */
  maxDepth: 8,
  /** Minimum characters of text (trimmed) for a delivered document. */
  minChars: 200,
  /** Files recorded per baseline (subfolders included). */
  maxBaselineFiles: 2_000,
  /** Name-matched candidates read during a folder search. */
  maxCandidates: 10,
  /** Drive's clock and ours can differ a little. */
  clockSkewMs: 5 * 60_000,
};

export interface FileRevision {
  version?: string;
  headRevisionId?: string;
  modifiedTime: string;
}

export interface DeliveryReceipt {
  schema: typeof RECEIPT_SCHEMA;
  projectId: string;
  waveId: string;
  assignmentId: string;
  agentId: string;
  fileId: string;
  name: string;
  mimeType: string;
  /** Direct parent folder at verification time. */
  parentId: string;
  /** Folder chain from the direct parent up to (and including) the authorized folder. */
  ancestry: string[];
  /** The authorized folder the ancestry reached. */
  authorizedFolderId: string;
  revision: FileRevision;
  /** `v:<version>`, else `h:<headRevisionId>`, else `m:<modifiedTime>`. */
  revisionKey: string;
  /** SHA-256 hex of the document text; absent for metadata-only receipts. */
  contentFingerprint?: string;
  contentChars?: number;
  /** The assignment's content marker (the assignment ID unless configured). */
  marker: string;
  sectionsFound: string[];
  /** Evidence IDs the assignment expects (#35 `evidence_ids`). */
  evidenceIds: string[];
  evidenceIdsFound: string[];
  verifiedAt: number;
  /** `drive_api` for every receipt made here; `user_attested` only for owner-entered records. */
  method: 'drive_api' | 'user_attested';
  /** `checked` when the text was read and matched; `metadata_only` otherwise. */
  content: 'checked' | 'metadata_only';
  /**
   * Additive (#8): fingerprint of the normalised text (whitespace and case
   * folded, `normalizedTextFingerprint`), for duplicate-content detection
   * across assignments. Absent for metadata-only receipts.
   */
  textFingerprint?: string;
  /** Additive (#8): when the assignment was sent. A drive_api receipt whose revision predates it is stale. */
  dispatchedAt?: number;
  /**
   * Additive (#8): whether the text names the assignment's marker. Receipts
   * made here only exist when it does (content mode); receipts of legacy
   * two-agent loops record what the legacy verifier saw.
   */
  markerFound?: boolean;
}

export interface FolderBaseline {
  /** The authorized folders listed (subfolders are included in `files`). */
  folderIds: string[];
  takenAt: number;
  /** File ID → revision key before dispatch. */
  files: Record<string, string>;
  /** True when the listing hit `maxBaselineFiles`, `maxDepth` or a folder listing's `DRIVE_LIST_LIMITS`: unlisted pre-existing files are judged on modifiedTime and content only. */
  truncated: boolean;
}

export type BaselineResult = { ok: true; baseline: FolderBaseline } | { ok: false; reason: InaccessibleReason; message: string };

export type InaccessibleReason = 'auth' | 'denied' | 'not_found' | 'error';

export type RejectReason =
  | 'trashed'
  | 'not_document'
  | 'wrong_folder'
  | 'duplicate'
  | 'stale'
  | 'empty'
  | 'marker_missing'
  | 'sections_missing'
  | 'evidence_missing'
  | 'report_mismatch'
  | 'unauthorized_folder';

export type DeliveryCheck =
  | { status: 'verified'; receipt: DeliveryReceipt; notes: string[] }
  /** Nothing qualifying yet (or the file is still changing): keep waiting. A "published" claim without a file lands here. */
  | { status: 'missing'; reason: 'no_file' | 'reported_file_not_found' | 'changing'; message: string }
  /** Several documents qualify: the owner picks, nothing is guessed. */
  | { status: 'ambiguous'; message: string; candidates: { id: string; name: string }[] }
  | { status: 'rejected'; reason: RejectReason; message: string; fileId?: string }
  | { status: 'inaccessible'; reason: InaccessibleReason; message: string };

export interface VerifyDeliveryInput {
  projectId: string;
  waveId: string;
  assignment: Pick<AssignmentV2, 'assignmentId' | 'agentId' | 'expectedFile' | 'driveFolderId' | 'evidenceIds'>;
  /** The researcher's claim: a pointer only. */
  report?: DeliveryReportV2;
  /** When the assignment was sent. */
  dispatchedAt: number;
  /** Taken with `baselineFolder` before dispatch. */
  baseline: FolderBaseline;
  /** Folders this project may publish into; the assignment's folder must be one. */
  authorizedFolderIds: readonly string[];
  /** Text that must appear in the document; defaults to the assignment ID. */
  marker?: string;
  /** Section headings the document must contain. */
  expectedSections?: readonly string[];
  /** Read and check the text (default true). False yields a `metadata_only` receipt. */
  checkContent?: boolean;
  minChars?: number;
  maxDepth?: number;
  /** Receipts already issued (other assignments' files cannot be reused). */
  receipts: readonly Pick<DeliveryReceipt, 'fileId' | 'assignmentId'>[];
  now?: () => number;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

export function revisionOf(f: Pick<DriveFileMeta, 'version' | 'headRevisionId' | 'modifiedTime'>): FileRevision {
  return { ...(f.version && { version: f.version }), ...(f.headRevisionId && { headRevisionId: f.headRevisionId }), modifiedTime: f.modifiedTime ?? '' };
}

export function revisionKey(f: Pick<DriveFileMeta, 'version' | 'headRevisionId' | 'modifiedTime'>): string {
  if (f.version) return `v:${f.version}`;
  if (f.headRevisionId) return `h:${f.headRevisionId}`;
  return `m:${f.modifiedTime ?? ''}`;
}

/** SHA-256 of the text, lowercase hex (Web Crypto; available in the extension and in Node). */
export async function fingerprint(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Non-reversible fingerprint of a document's normalised text (whitespace
 * collapsed, case folded): FNV-1a plus length, `fnv1a:<hex>:<chars>`. Used
 * only to detect two assignments delivering the same text (#8); the
 * SHA-256 `fingerprint` of the raw text stays the re-check fingerprint.
 * Same format as the legacy loop's receipts (#100), so stored history and
 * new receipts compare equal.
 */
export function normalizedTextFingerprint(text: string): string {
  const s = text.replace(/\s+/g, ' ').trim().toLowerCase();
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return `fnv1a:${h.toString(16).padStart(8, '0')}:${s.length}`;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The ID appears as a whole token: "EV-1" does not match inside "EV-10" or "XEV-1". */
export function containsId(text: string, id: string): boolean {
  if (!id) return false;
  return new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(id)}(?![A-Za-z0-9_-])`, 'i').test(text);
}

const normHeading = (s: string) =>
  s
    .replace(/^\s*#{1,6}\s*/, '')
    .replace(/^\s*(?:\d+(?:\.\d+)*[.)]?|[IVXLC]+\.)\s+/i, '')
    .replace(/[\s:.]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/**
 * Section headings present in the text. A heading matches a line that is the
 * heading itself, optionally with Markdown `#`s, numbering or a trailing colon
 * (Google Docs export headings as plain lines).
 */
export function findSections(text: string, sections: readonly string[]): string[] {
  const lines = new Set(text.split(/\r?\n/).map(normHeading).filter(Boolean));
  return sections.filter((s) => lines.has(normHeading(s)));
}

const normName = (s: string) =>
  s
    .toLowerCase()
    .replace(/\.(md|markdown|txt|docx?|pdf|gdoc)$/i, '')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .trim();

function nameMatches(name: string, a: VerifyDeliveryInput['assignment']): boolean {
  const n = normName(name);
  // In names, "W-001-A1-Report" names W-001-A1 (but "W-001-A10" does not).
  return n === normName(a.expectedFile) || new RegExp(`(?<![a-z0-9])${escapeRe(a.assignmentId.toLowerCase())}(?![a-z0-9])`).test(n);
}

function classify(e: unknown, what: string): { reason: InaccessibleReason; message: string } {
  const err = e instanceof AgentError ? e : toActionError(e);
  if (err.code === 'AUTH_REQUIRED') return { reason: 'auth', message: 'Connect Google Drive so deliveries can be checked.' };
  if (err.code === 'NOT_FOUND') return { reason: 'not_found', message: `${what} was not found, or this Google account cannot see it.` };
  const status = (err as { details?: { status?: number } }).details?.status;
  if (status === 403) return { reason: 'denied', message: `${what} cannot be read with this Google account.` };
  return { reason: 'error', message: `${what} could not be checked: ${err.message}` };
}

type Ancestry = { ok: true; chain: string[]; root: string } | { ok: false; trashed?: boolean; inaccessible?: { reason: InaccessibleReason; message: string } };

/**
 * Walks parents from `file` until one of `roots` is reached. Only the first
 * parent is followed (Drive files have a single parent since 2020). An
 * ancestor that cannot be read means the ancestry is not proven; an auth
 * failure is reported as inaccessible.
 */
export async function walkAncestry(port: Pick<DriveReadPort, 'fileMeta'>, file: Pick<DriveFileMeta, 'parents'>, roots: ReadonlySet<string>, maxDepth: number): Promise<Ancestry> {
  const chain: string[] = [];
  let parent = file.parents?.[0];
  for (let depth = 0; parent && depth < maxDepth; depth++) {
    if (chain.includes(parent)) return { ok: false };
    chain.push(parent);
    if (roots.has(parent)) return { ok: true, chain, root: parent };
    let meta: DriveFileMeta;
    try {
      meta = await port.fileMeta(parent);
    } catch (e) {
      const c = classify(e, 'A parent folder');
      return c.reason === 'auth' ? { ok: false, inaccessible: c } : { ok: false };
    }
    if (meta.trashed) return { ok: false, trashed: true };
    parent = meta.parents?.[0];
  }
  return { ok: false };
}

/**
 * A folder's listing through the port: paged with its truncation flag when the
 * port can page, otherwise everything `listFolder` returned, as complete.
 */
export async function listFolderComplete(port: Pick<DriveReadPort, 'listFolder' | 'listFolderPaged'>, folderId: string, modifiedAfter?: Date): Promise<FolderListing> {
  if (port.listFolderPaged) return port.listFolderPaged(folderId, modifiedAfter);
  return { files: await port.listFolder(folderId, modifiedAfter), truncated: false };
}

/* ------------------------------------------------------------------ */
/* Baseline                                                            */
/* ------------------------------------------------------------------ */

/**
 * Before dispatch: records every file (and subfolder file, up to `maxDepth`)
 * in the authorized folders with its revision, so a pre-existing document can
 * satisfy an assignment only if its revision changed after dispatch and its
 * content carries the assignment's marker.
 */
export async function baselineFolder(port: Pick<DriveReadPort, 'listFolder' | 'listFolderPaged'>, folderIds: readonly string[], now: number, opts: { maxDepth?: number; maxFiles?: number } = {}): Promise<BaselineResult> {
  const maxDepth = opts.maxDepth ?? RECEIPT_LIMITS.maxDepth;
  const maxFiles = opts.maxFiles ?? RECEIPT_LIMITS.maxBaselineFiles;
  const files: Record<string, string> = {};
  let count = 0;
  let truncated = false;
  const seen = new Set<string>();
  let level = [...new Set(folderIds)];
  try {
    for (let depth = 0; level.length; depth++) {
      if (depth >= maxDepth) {
        truncated = true;
        break;
      }
      const next: string[] = [];
      for (const folder of level) {
        if (seen.has(folder)) continue;
        seen.add(folder);
        const listed = await listFolderComplete(port, folder);
        // Only a listing cut off at DRIVE_LIST_LIMITS is incomplete (#37).
        if (listed.truncated) truncated = true;
        for (const f of listed.files) {
          if (f.mimeType === FOLDER_MIME) {
            next.push(f.id);
            continue;
          }
          if (count >= maxFiles) {
            truncated = true;
            continue;
          }
          files[f.id] = revisionKey(f);
          count++;
        }
      }
      level = next;
    }
  } catch (e) {
    return { ok: false, ...classify(e, 'The authorized Drive folder') };
  }
  return { ok: true, baseline: { folderIds: [...new Set(folderIds)], takenAt: now, files, truncated } };
}

/* ------------------------------------------------------------------ */
/* Verification                                                        */
/* ------------------------------------------------------------------ */

type Judged = { ok: true; file: DriveFileMeta; chain: string[]; root: string } | { ok: false; check: Exclude<DeliveryCheck, { status: 'verified' }> };

async function judgeMeta(port: DriveReadPort, f: DriveFileMeta, input: VerifyDeliveryInput, maxDepth: number): Promise<Judged> {
  const a = input.assignment;
  const reject = (reason: RejectReason, message: string): Judged => ({ ok: false, check: { status: 'rejected', reason, message, fileId: f.id } });
  const label = `"${f.name || f.id}"`;
  if (f.trashed) return reject('trashed', `${label} is in the trash.`);
  if (f.mimeType === FOLDER_MIME) return reject('not_document', `${label} is a folder, not a document.`);
  const anc = await walkAncestry(port, f, new Set([a.driveFolderId]), maxDepth);
  if (!anc.ok) {
    if (anc.inaccessible) return { ok: false, check: { status: 'inaccessible', ...anc.inaccessible } };
    return reject(anc.trashed ? 'trashed' : 'wrong_folder', anc.trashed ? `${label} is in a trashed folder.` : `${label} is not in the assignment's authorized Drive folder.`);
  }
  const other = input.receipts.find((r) => r.fileId === f.id && r.assignmentId.toLowerCase() !== a.assignmentId.toLowerCase());
  if (other) return reject('duplicate', `${label} already counts for assignment ${other.assignmentId}.`);
  const modified = Date.parse(f.modifiedTime ?? '');
  if (!Number.isFinite(modified) || modified < input.dispatchedAt - RECEIPT_LIMITS.clockSkewMs) return reject('stale', `${label} was last changed before the assignment was sent.`);
  const before = input.baseline.files[f.id];
  if (before !== undefined && before === revisionKey(f)) return reject('stale', `${label} has the same revision as before the assignment was sent.`);
  if (!f.mimeType?.startsWith('application/vnd.google-apps.') && f.size !== undefined && Number(f.size) === 0) return reject('empty', `${label} is empty.`);
  return { ok: true, file: f, chain: anc.chain, root: anc.root };
}

async function judgeContent(port: DriveReadPort, j: Extract<Judged, { ok: true }>, input: VerifyDeliveryInput, now: number): Promise<{ ok: true; receipt: DeliveryReceipt } | { ok: false; check: Exclude<DeliveryCheck, { status: 'verified' }> }> {
  const a = input.assignment;
  const f = j.file;
  const label = `"${f.name || f.id}"`;
  const marker = input.marker ?? a.assignmentId;
  const base = {
    schema: RECEIPT_SCHEMA,
    projectId: input.projectId,
    waveId: input.waveId,
    assignmentId: a.assignmentId,
    agentId: a.agentId,
    fileId: f.id,
    name: f.name,
    mimeType: f.mimeType ?? '',
    parentId: j.chain[0]!,
    ancestry: j.chain,
    authorizedFolderId: j.root,
    revision: revisionOf(f),
    revisionKey: revisionKey(f),
    marker,
    evidenceIds: [...a.evidenceIds],
    verifiedAt: now,
    method: 'drive_api' as const,
  };
  if (input.checkContent === false) return { ok: true, receipt: { ...base, sectionsFound: [], evidenceIdsFound: [], content: 'metadata_only', dispatchedAt: input.dispatchedAt } };

  const reject = (reason: RejectReason, message: string) => ({ ok: false as const, check: { status: 'rejected' as const, reason, message, fileId: f.id } });
  let text: string;
  try {
    text = await port.readText(f);
  } catch (e) {
    return { ok: false, check: { status: 'inaccessible', ...classify(e, `The text of ${label}`) } };
  }
  const chars = text.trim().length;
  const minChars = input.minChars ?? RECEIPT_LIMITS.minChars;
  if (chars < minChars) return reject('empty', `${label} has only ${chars} characters of text (at least ${minChars} expected).`);
  if (!containsId(text, marker)) return reject('marker_missing', `${label} does not mention ${marker}, so it cannot be tied to this assignment.`);
  const sections = input.expectedSections ?? [];
  const sectionsFound = findSections(text, sections);
  const lostSections = sections.filter((s) => !sectionsFound.includes(s));
  if (lostSections.length) return reject('sections_missing', `${label} lacks section(s): ${lostSections.slice(0, 5).join(', ')}.`);
  const evidenceIdsFound = a.evidenceIds.filter((id) => containsId(text, id));
  const lostEvidence = a.evidenceIds.filter((id) => !evidenceIdsFound.includes(id));
  if (lostEvidence.length) return reject('evidence_missing', `${label} lacks evidence ID(s): ${lostEvidence.slice(0, 10).join(', ')}.`);

  // The file must not have changed while it was being read.
  let after: DriveFileMeta;
  try {
    after = await port.fileMeta(f.id);
  } catch (e) {
    return { ok: false, check: { status: 'inaccessible', ...classify(e, label) } };
  }
  if (revisionKey(after) !== base.revisionKey || after.trashed || after.parents?.[0] !== base.parentId) {
    return { ok: false, check: { status: 'missing', reason: 'changing', message: `${label} changed while it was being checked; check again shortly.` } };
  }
  return {
    ok: true,
    receipt: { ...base, contentFingerprint: await fingerprint(text), textFingerprint: normalizedTextFingerprint(text), contentChars: chars, sectionsFound, evidenceIdsFound, content: 'checked', dispatchedAt: input.dispatchedAt, markerFound: true },
  };
}

/**
 * Independently verifies one assignment's delivery in Drive. The report, if
 * any, only points at a file; without one the assignment's folder is searched
 * for files named for the assignment that changed after dispatch.
 */
export async function verifyDelivery(port: DriveReadPort, input: VerifyDeliveryInput): Promise<DeliveryCheck> {
  const a = input.assignment;
  const now = (input.now ?? Date.now)();
  const maxDepth = input.maxDepth ?? RECEIPT_LIMITS.maxDepth;
  const notes: string[] = [];
  if (!input.authorizedFolderIds.includes(a.driveFolderId)) return { status: 'rejected', reason: 'unauthorized_folder', message: "The assignment's Drive folder is not authorized for this project." };
  const r = input.report;
  if (r) {
    if (r.assignmentId.toLowerCase() !== a.assignmentId.toLowerCase() || (r.agentId && r.agentId !== a.agentId) || (r.waveId && r.waveId !== input.waveId)) {
      return { status: 'rejected', reason: 'report_mismatch', message: 'The delivery report names a different assignment, researcher or wave.' };
    }
  }

  // 1. The reported file, if any.
  if (r?.fileId) {
    let f: DriveFileMeta | undefined;
    try {
      f = await port.fileMeta(r.fileId);
    } catch (e) {
      const c = classify(e, 'The reported document');
      if (c.reason !== 'not_found') return { status: 'inaccessible', ...c };
      notes.push(`${c.message} Searching the assignment folder instead.`);
    }
    if (f) {
      const j = await judgeMeta(port, f, input, maxDepth);
      if (!j.ok) return j.check;
      const c = await judgeContent(port, j, input, now);
      return c.ok ? { status: 'verified', receipt: c.receipt, notes } : c.check;
    }
  }

  // 2. Search the assignment's folder (direct children) for name-matched files.
  let listing: FolderListing;
  try {
    listing = await listFolderComplete(port, a.driveFolderId, new Date(input.dispatchedAt - RECEIPT_LIMITS.clockSkewMs));
  } catch (e) {
    return { status: 'inaccessible', ...classify(e, "The assignment's Drive folder") };
  }
  const listed = listing.files;
  // A cut-off listing may hide the delivery or a second qualifying document:
  // it never verifies and never reports "missing" (#37, fail closed).
  const cutOff: Exclude<DeliveryCheck, { status: 'verified' }> | undefined = listing.truncated
    ? { status: 'inaccessible', reason: 'error', message: `The assignment's Drive folder has more files changed since ${a.assignmentId} was sent than can be listed (${listed.length} read), so its delivery cannot be confirmed. Report the document's file ID, or move older files out of the folder.` }
    : undefined;
  const named = listed.filter((f) => f.mimeType !== FOLDER_MIME && nameMatches(f.name, a)).slice(0, RECEIPT_LIMITS.maxCandidates);
  if (!named.length) {
    if (cutOff) return cutOff;
    if (r?.fileId) return { status: 'missing', reason: 'reported_file_not_found', message: `The reported document for ${a.assignmentId} does not exist in Google Drive, and nothing named for it is in the folder.` };
    const claimed = r?.status === 'published' ? ' The researcher reported it as published, but no file was found.' : '';
    return { status: 'missing', reason: 'no_file', message: `No document for ${a.assignmentId} in the assignment folder yet.${claimed}` };
  }
  const passed: DeliveryReceipt[] = [];
  let firstProblem: Exclude<DeliveryCheck, { status: 'verified' }> | undefined;
  for (const f of named) {
    const j = await judgeMeta(port, f, input, maxDepth);
    if (!j.ok) {
      if (j.check.status === 'inaccessible') return j.check;
      firstProblem ??= j.check;
      continue;
    }
    const c = await judgeContent(port, j, input, now);
    if (!c.ok) {
      if (c.check.status === 'inaccessible') return c.check;
      firstProblem ??= c.check;
      continue;
    }
    passed.push(c.receipt);
  }
  if (passed.length > 1) {
    return { status: 'ambiguous', message: `${passed.length} documents qualify for ${a.assignmentId}. Confirm the right one yourself.`, candidates: passed.map((p) => ({ id: p.fileId, name: p.name })) };
  }
  if (cutOff) return cutOff;
  if (passed.length === 1) {
    if (r?.fileId) notes.push(`Found "${passed[0]!.name}" in the folder; the report pointed elsewhere.`);
    return { status: 'verified', receipt: passed[0]!, notes };
  }
  return firstProblem!;
}

/* ------------------------------------------------------------------ */
/* Re-check before Next                                                */
/* ------------------------------------------------------------------ */

export type RecheckResult =
  | { status: 'valid'; notes: string[] }
  | { status: 'moved'; message: string }
  | { status: 'changed'; message: string }
  | { status: 'trashed'; message: string }
  | { status: 'inaccessible'; reason: InaccessibleReason; message: string };

/**
 * Re-reads a receipt's file before "Next": it must still be in the same
 * folder chain under the same authorized folder, not trashed, and — when its
 * revision moved on — still carry the same content (same fingerprint).
 */
export async function recheckReceipt(
  receipt: DeliveryReceipt,
  port: DriveReadPort,
  opts: {
    maxDepth?: number;
    checkContent?: boolean;
    /** Permanent library folders the file may have been moved into after integration (#38); its content must be unchanged. */
    libraryFolderIds?: readonly string[];
  } = {},
): Promise<RecheckResult> {
  const label = `"${receipt.name || receipt.fileId}"`;
  let f: DriveFileMeta;
  try {
    f = await port.fileMeta(receipt.fileId);
  } catch (e) {
    return { status: 'inaccessible', ...classify(e, label) };
  }
  if (f.trashed) return { status: 'trashed', message: `${label} is in the trash.` };
  const libraries = new Set(opts.libraryFolderIds ?? []);
  libraries.delete(receipt.authorizedFolderId);
  const anc = await walkAncestry(port, f, new Set([receipt.authorizedFolderId, ...libraries]), opts.maxDepth ?? RECEIPT_LIMITS.maxDepth);
  if (!anc.ok) {
    if (anc.inaccessible) return { status: 'inaccessible', ...anc.inaccessible };
    if (anc.trashed) return { status: 'trashed', message: `${label} is in a trashed folder.` };
    return { status: 'moved', message: `${label} is no longer in its authorized Drive folder.` };
  }
  const inLibrary = libraries.has(anc.root);
  if (!inLibrary && anc.chain.join('/') !== receipt.ancestry.join('/')) return { status: 'moved', message: `${label} was moved to another folder after it was verified.` };
  if (revisionKey(f) === receipt.revisionKey) return { status: 'valid', notes: inLibrary ? [`${label} is now in a library folder.`] : [] };
  if (inLibrary && !receipt.contentFingerprint) return { status: 'changed', message: `${label} moved to a library folder and its content cannot be compared (metadata-only receipt).` };
  if (opts.checkContent === false || !receipt.contentFingerprint) return { status: 'changed', message: `${label} changed after it was verified.` };
  let text: string;
  try {
    text = await port.readText(f);
  } catch (e) {
    return { status: 'inaccessible', ...classify(e, `The text of ${label}`) };
  }
  if ((await fingerprint(text)) !== receipt.contentFingerprint) return { status: 'changed', message: `${label}'s content changed after it was verified.` };
  return { status: 'valid', notes: [inLibrary ? `${label} is now in a library folder with identical content.` : `${label} has a new revision with identical content.`] };
}

/* ------------------------------------------------------------------ */
/* Wave delivery gate (#8)                                             */
/* ------------------------------------------------------------------ */

/**
 * Why a wave's deliveries do not let "Next" through. Ported from the legacy
 * loop's delivery gate (#100) so researcher pools and legacy two-agent loops
 * (run as an implicit pool of two) share one model.
 */
export type WaveGapReason =
  /** A required researcher of the frozen roster has no assignment in the wave. */
  | 'roster_unassigned'
  /** An assignment the wave was dispatched with is no longer in the history. */
  | 'assignment_missing'
  /** An assignment of the wave that is not among the ones it was dispatched with. */
  | 'unrostered_assignment'
  | 'missing_receipt'
  /** The receipt names another project, wave, assignment, researcher or file. */
  | 'mismatched_receipt'
  /** The document's revision predates the assignment. */
  | 'stale_receipt'
  | 'wrong_folder'
  /** The same Drive file proves another assignment (this project or another). */
  | 'duplicate_file'
  /** Another assignment's document has the same normalised text. */
  | 'duplicate_content'
  | 'not_independent'
  | 'content_unchecked'
  | 'marker_missing';

export interface WaveGap {
  reason: WaveGapReason;
  assignmentId?: string;
  agentId?: string;
  message: string;
}

export interface WaveAssignmentState {
  assignmentId: string;
  agentId: string;
  /** Owner-facing name ("Gemini (RS-1)"); defaults to the assignment ID. */
  label?: string;
  /** Required work must have a receipt; optional work may be missing (it then has no receipt). */
  required: boolean;
  /** The folder the assignment named. */
  driveFolderId: string;
  /** When it was sent (stale check for receipts without `dispatchedAt`). */
  dispatchedAt?: number;
  /** The file the engine recorded as verified, which the receipt must name. */
  recordedFileId?: string;
  receipt?: DeliveryReceipt;
}

export interface WaveDeliveryPolicy {
  /** Only Drive API receipts count (owner-attested ones block). */
  requireIndependent?: boolean;
  /** Receipts must come from a content check. */
  requireContent?: boolean;
  /** The text must name the assignment's marker. */
  requireMarker?: boolean;
}

export interface WaveDeliveryInput {
  projectId: string;
  waveId: string;
  /** Required researchers of the frozen roster (`snapshotRoster`). */
  roster: { agents: readonly Pick<RosterEntryLike, 'agentId' | 'required'>[] };
  /** Assignments the wave was dispatched with, frozen then; absent for waves recorded before it was kept. */
  frozenAssignmentIds?: readonly string[];
  /** Every assignment of the wave as stored now. */
  assignments: readonly WaveAssignmentState[];
  /** Files and text fingerprints proving other assignments of the same project (earlier waves included). */
  projectDeliveries?: readonly { assignmentId: string; fileId: string; textFingerprint?: string; label?: string }[];
  /** File IDs proving assignments in other projects. */
  otherClaimedFiles?: readonly string[];
  policy?: WaveDeliveryPolicy;
}

interface RosterEntryLike {
  agentId: string;
  required: boolean;
}

export interface WaveDeliveryResult {
  ok: boolean;
  /** Receipts that passed, in input order. */
  receipts: DeliveryReceipt[];
  gaps: WaveGap[];
}

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Pure check of one wave's deliveries before "Next": every required
 * researcher got work, every assignment the wave was dispatched with is still
 * there and nothing was added, and every required assignment has a receipt
 * that is bound to it, current, in its authorized folder, unique by file and
 * by text, and as independent as the policy demands. Optional assignments
 * without a receipt are not gaps; a receipt they do have is checked.
 */
export function evaluateWaveDeliveries(input: WaveDeliveryInput): WaveDeliveryResult {
  const gaps: WaveGap[] = [];
  const receipts: DeliveryReceipt[] = [];
  const p = input.policy ?? {};
  const byId = new Map(input.assignments.map((a) => [a.assignmentId.toLowerCase(), a]));
  const name = (a: WaveAssignmentState) => a.label ?? a.assignmentId;

  for (const r of input.roster.agents) {
    if (r.required && !input.assignments.some((a) => sameId(a.agentId, r.agentId))) gaps.push({ reason: 'roster_unassigned', agentId: r.agentId, message: `Researcher ${r.agentId} is required in this wave but was given no assignment.` });
  }
  if (input.frozenAssignmentIds) {
    const frozen = new Set(input.frozenAssignmentIds.map((x) => x.toLowerCase()));
    for (const a of input.assignments) {
      if (!frozen.has(a.assignmentId.toLowerCase())) gaps.push({ reason: 'unrostered_assignment', assignmentId: a.assignmentId, agentId: a.agentId, message: `${name(a)} was added after the wave was dispatched.` });
    }
    for (const id of input.frozenAssignmentIds) {
      if (!byId.has(id.toLowerCase())) gaps.push({ reason: 'assignment_missing', assignmentId: id, message: `Assignment ${id} of this wave is missing from the project history.` });
    }
  }

  const others = new Set(input.otherClaimedFiles ?? []);
  const project = input.projectDeliveries ?? [];
  for (const a of input.assignments) {
    const gap = (reason: WaveGapReason, detail: string) => gaps.push({ reason, assignmentId: a.assignmentId, agentId: a.agentId, message: `${name(a)}: ${detail}` });
    const r = a.receipt;
    if (!r) {
      if (a.required) gap('missing_receipt', 'no verified delivery receipt.');
      continue;
    }
    if (r.projectId !== input.projectId || r.waveId !== input.waveId || !sameId(r.assignmentId, a.assignmentId) || r.agentId !== a.agentId) {
      gap('mismatched_receipt', 'the receipt was issued for a different project, wave, assignment or researcher.');
      continue;
    }
    if (a.recordedFileId !== undefined && a.recordedFileId !== r.fileId) {
      gap('mismatched_receipt', 'the receipt names a different document than the one recorded.');
      continue;
    }
    const inFolder = r.authorizedFolderId === a.driveFolderId && (r.method !== 'drive_api' || r.ancestry.at(-1) === r.authorizedFolderId);
    if (!inFolder) {
      gap('wrong_folder', 'the document is not in the authorized Drive folder.');
      continue;
    }
    if (r.method === 'drive_api') {
      const t = Date.parse(r.revision.modifiedTime);
      const sent = r.dispatchedAt ?? a.dispatchedAt;
      if (!Number.isFinite(t) || (sent !== undefined && t < sent - RECEIPT_LIMITS.clockSkewMs)) {
        gap('stale_receipt', 'the document was last changed before the assignment was sent.');
        continue;
      }
    }
    const dupFile = project.find((x) => !sameId(x.assignmentId, a.assignmentId) && x.fileId === r.fileId) ?? input.assignments.find((x) => x !== a && (x.receipt?.fileId === r.fileId || x.recordedFileId === r.fileId));
    if (dupFile || others.has(r.fileId)) {
      const who = dupFile ? (dupFile.label ?? dupFile.assignmentId) : 'an assignment in another project';
      gap('duplicate_file', `the same document already proves ${who}.`);
      continue;
    }
    if (r.textFingerprint) {
      const dupText = project.find((x) => !sameId(x.assignmentId, a.assignmentId) && x.textFingerprint === r.textFingerprint) ?? input.assignments.find((x) => x !== a && x.receipt?.textFingerprint === r.textFingerprint);
      if (dupText) {
        gap('duplicate_content', `the document's text is identical to ${dupText.label ?? dupText.assignmentId}'s.`);
        continue;
      }
    }
    if (p.requireIndependent && r.method !== 'drive_api') {
      gap('not_independent', 'the document was confirmed by you, not checked by the extension; this project requires independent verification.');
      continue;
    }
    if (p.requireContent && r.content !== 'checked') {
      gap('content_unchecked', 'the document text was not checked; this project requires content verification.');
      continue;
    }
    if (p.requireMarker && !(r.content === 'checked' && (r.markerFound ?? true))) {
      gap('marker_missing', `the document text does not name ${r.marker}.`);
      continue;
    }
    receipts.push(r);
  }
  return { ok: gaps.length === 0, receipts, gaps };
}

/** What the owner sees while the wave's deliveries hold "Next". */
export function waveGateMessage(gaps: readonly Pick<WaveGap, 'message'>[]): string {
  const shown = gaps.slice(0, 5).map((g) => g.message);
  const more = gaps.length > shown.length ? ` (+${gaps.length - shown.length} more)` : '';
  return `"Next" was not sent: the last wave's deliveries are not proven. ${shown.join(' ')}${more}`;
}
