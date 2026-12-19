/**
 * #37: Drive folder listings follow `nextPageToken` up to DRIVE_LIST_LIMITS,
 * and delivery checks fail closed when a listing is cut off. A fake Drive v3
 * HTTP endpoint serves synthetic files; every ID is fictional and nothing
 * talks to Google.
 */
import { describe, expect, it } from 'vitest';
import { DOC_MIME, DRIVE_LIST_LIMITS, DriveClient, FOLDER_MIME } from '../../src/integrations/google-drive/DriveClient';
import { baselineFolder, evaluateWaveDeliveries, verifyDelivery, type FolderBaseline, type VerifyDeliveryInput } from '../../src/research/orchestration/deliveryReceipt';
import { DrivePublicationVerifier } from '../../src/research/loop/DriveVerifier';

const API = 'https://drive.fixture.test/drive/v3';
const FOLDER = 'fixturePagedFolder01';
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const DISPATCH = T0 + 60 * 60_000;
const ASSIGNMENT = { assignmentId: 'W-001-A1', agentId: 'px-fixture01', expectedFile: 'W-001-A1-Report', driveFolderId: FOLDER, evidenceIds: ['EV-1'] };
const TEXT = ['Assignment W-001-A1', '## Summary', 'Synthetic paragraph about fictional research. '.repeat(6), 'Evidence: EV-1.'].join('\n');

interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  modifiedTime: number;
  version: number;
  text: string;
}

/**
 * A minimal Drive v3 `files` endpoint: list (paged, newest first), metadata
 * and export. Page tokens deliberately contain characters that must be
 * URL-encoded.
 */
class PagedDrive {
  readonly files = new Map<string, FakeFile>();
  readonly listUrls: string[] = [];
  /** Page index (0-based) → HTTP status to answer instead of the page. */
  readonly failPage = new Map<number, number>();
  /** Answer every page with the same next token (a broken server). */
  repeatToken = false;
  private seq = 0;

  add(name: string, modifiedTime: number, opts: { id?: string; text?: string; mimeType?: string; parent?: string } = {}): string {
    const id = opts.id ?? `fixturePagedDoc${String(++this.seq).padStart(5, '0')}`;
    this.files.set(id, { id, name, mimeType: opts.mimeType ?? DOC_MIME, parents: [opts.parent ?? FOLDER], modifiedTime, version: 1, text: opts.text ?? '' });
    return id;
  }

  /** `count` unrelated files changed after dispatch, newest first from `newest`. */
  filler(count: number, newest: number): void {
    for (let i = 0; i < count; i++) this.add(`Unrelated note ${i}`, newest - i * 1_000);
  }

  static token(offset: number): string {
    return `pg/${offset}+x=y&z`;
  }

  fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/drive/v3', '');
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (path === '/files') {
      this.listUrls.push(String(input));
      const q = url.searchParams.get('q') ?? '';
      const parent = /^'([^']+)' in parents/.exec(q)?.[1];
      const after = /modifiedTime > '([^']+)'/.exec(q)?.[1];
      const size = Number(url.searchParams.get('pageSize'));
      const tok = url.searchParams.get('pageToken');
      const offset = tok === null ? 0 : Number(/^pg\/(\d+)\+x=y&z$/.exec(tok)?.[1] ?? NaN);
      if (!Number.isInteger(offset)) return json(400, { error: { message: 'Invalid page token' } });
      const failure = this.failPage.get(offset / size);
      if (failure) return json(failure, { error: { message: 'synthetic failure' } });
      const all = [...this.files.values()].filter((f) => f.parents.includes(parent ?? '') && (!after || f.modifiedTime > Date.parse(after))).sort((a, b) => b.modifiedTime - a.modifiedTime);
      const page = all.slice(offset, offset + size);
      const more = offset + size < all.length;
      return json(200, { files: page.map(meta), ...(more && { nextPageToken: PagedDrive.token(this.repeatToken ? size : offset + size) }) });
    }
    const m = /^\/files\/([^/]+)(\/export)?$/.exec(path);
    const f = m ? this.files.get(decodeURIComponent(m[1]!)) : undefined;
    if (m && decodeURIComponent(m[1]!) === FOLDER) return json(200, { id: FOLDER, name: 'Fixture folder', mimeType: FOLDER_MIME, parents: [], trashed: false });
    if (!f) return json(404, { error: { message: 'File not found' } });
    if (m![2]) return new Response(f.text, { status: 200 });
    return json(200, meta(f));
  };
}

function meta(f: FakeFile) {
  return { id: f.id, name: f.name, mimeType: f.mimeType, parents: f.parents, trashed: false, modifiedTime: new Date(f.modifiedTime).toISOString(), version: String(f.version) };
}

function client(drive: PagedDrive): DriveClient {
  return new DriveClient({ getToken: async () => 'synthetic-token', invalidate: async () => undefined }, drive.fetch, { drive: API, upload: API }, { sleep: async () => undefined, retries: 0 });
}

const emptyBaseline: FolderBaseline = { folderIds: [FOLDER], takenAt: T0, files: {}, truncated: false };

function input(over: Partial<VerifyDeliveryInput> = {}): VerifyDeliveryInput {
  return { projectId: 'prj-paging', waveId: 'W-001', assignment: ASSIGNMENT, dispatchedAt: DISPATCH, baseline: emptyBaseline, authorizedFolderIds: [FOLDER], receipts: [], now: () => DISPATCH + 120 * 60_000, ...over };
}

/** Modified time of the file at `index` (0 = newest) in a filler sequence starting at `newest`. */
const at = (newest: number, index: number) => newest - index * 1_000 + 500;

describe('DriveClient.listFolderPaged (#37)', () => {
  it('follows nextPageToken, URL-encodes it and asks for it in fields', async () => {
    const drive = new PagedDrive();
    drive.filler(250, DISPATCH + 3_600_000);
    const r = await client(drive).listFolderPaged(FOLDER);
    expect(r.truncated).toBe(false);
    expect(r.files).toHaveLength(250);
    expect(new Set(r.files.map((f) => f.id)).size).toBe(250);
    expect(drive.listUrls).toHaveLength(3);
    const [first, second, third] = drive.listUrls.map((u) => new URL(u));
    expect(first!.searchParams.has('pageToken')).toBe(false);
    expect(first!.searchParams.get('fields')).toMatch(/^nextPageToken,files\(/);
    expect(first!.searchParams.get('pageSize')).toBe(String(DRIVE_LIST_LIMITS.pageSize));
    // The token travels encoded ('/', '+', '=' and '&' escaped) and decodes back exactly.
    expect(drive.listUrls[1]).toContain('pageToken=pg%2F100%2Bx%3Dy%26z');
    expect(second!.searchParams.get('pageToken')).toBe(PagedDrive.token(100));
    expect(third!.searchParams.get('pageToken')).toBe(PagedDrive.token(200));
    // Every page repeats the same query.
    expect(new Set(drive.listUrls.map((u) => new URL(u).searchParams.get('q'))).size).toBe(1);
  });

  it('listFolder keeps returning a plain array, now across pages', async () => {
    const drive = new PagedDrive();
    drive.filler(150, DISPATCH + 3_600_000);
    expect(await client(drive).listFolder(FOLDER)).toHaveLength(150);
  });

  it('is truncated only when a bound is really hit', async () => {
    const exactly100 = new PagedDrive();
    exactly100.filler(100, DISPATCH);
    expect(await client(exactly100).listFolderPaged(FOLDER)).toMatchObject({ truncated: false });

    const atFileBound = new PagedDrive();
    atFileBound.filler(DRIVE_LIST_LIMITS.maxFiles, DISPATCH);
    const full = await client(atFileBound).listFolderPaged(FOLDER);
    expect(full).toMatchObject({ truncated: false });
    expect(full.files).toHaveLength(DRIVE_LIST_LIMITS.maxFiles);

    const overFileBound = new PagedDrive();
    overFileBound.filler(DRIVE_LIST_LIMITS.maxFiles + 1, DISPATCH);
    const over = await client(overFileBound).listFolderPaged(FOLDER);
    expect(over.truncated).toBe(true);
    expect(over.files).toHaveLength(DRIVE_LIST_LIMITS.maxFiles);
    expect(overFileBound.listUrls).toHaveLength(DRIVE_LIST_LIMITS.maxPages);

    const pageBound = new PagedDrive();
    pageBound.filler(250, DISPATCH);
    const two = await client(pageBound).listFolderPaged(FOLDER, undefined, { maxPages: 2 });
    expect(two).toMatchObject({ truncated: true });
    expect(two.files).toHaveLength(200);
    expect(pageBound.listUrls).toHaveLength(2);

    const fileBoundMidPage = new PagedDrive();
    fileBoundMidPage.filler(150, DISPATCH);
    const cut = await client(fileBoundMidPage).listFolderPaged(FOLDER, undefined, { maxFiles: 120 });
    expect(cut).toMatchObject({ truncated: true });
    expect(cut.files).toHaveLength(120);
  });

  it('an error on a later page fails the whole listing', async () => {
    const drive = new PagedDrive();
    drive.filler(250, DISPATCH);
    drive.failPage.set(2, 403);
    await expect(client(drive).listFolderPaged(FOLDER)).rejects.toMatchObject({ code: 'DATA_SOURCE_ERROR' });
    drive.failPage.set(2, 500);
    await expect(client(drive).listFolder(FOLDER)).rejects.toMatchObject({ code: 'DATA_SOURCE_ERROR' });
  });

  it('a repeated page token is refused instead of looping', async () => {
    const drive = new PagedDrive();
    drive.filler(350, DISPATCH);
    drive.repeatToken = true;
    await expect(client(drive).listFolderPaged(FOLDER)).rejects.toMatchObject({ code: 'DATA_SOURCE_ERROR', message: expect.stringContaining('repeated') });
    expect(drive.listUrls).toHaveLength(2);
  });
});

describe('baselineFolder with paged listings (#37)', () => {
  it('records more than 100 files and is not truncated at exactly 100', async () => {
    const drive = new PagedDrive();
    drive.filler(100, T0);
    let b = await baselineFolder(client(drive), [FOLDER], T0);
    expect(b).toMatchObject({ ok: true, baseline: { truncated: false } });
    drive.filler(130, T0 - 500_000);
    b = await baselineFolder(client(drive), [FOLDER], T0);
    expect(b.ok && Object.keys(b.baseline.files)).toHaveLength(230);
    expect(b.ok && b.baseline.truncated).toBe(false);
  });

  it('is truncated when a folder listing hits the bound', async () => {
    const drive = new PagedDrive();
    drive.filler(DRIVE_LIST_LIMITS.maxFiles + 5, T0);
    const b = await baselineFolder(client(drive), [FOLDER], T0);
    expect(b).toMatchObject({ ok: true, baseline: { truncated: true } });
  });

  it('fails when a later page fails', async () => {
    const drive = new PagedDrive();
    drive.filler(150, T0);
    drive.failPage.set(1, 403);
    expect(await baselineFolder(client(drive), [FOLDER], T0)).toMatchObject({ ok: false, reason: 'denied' });
  });
});

describe('verifyDelivery over paged listings (#37)', () => {
  const NEWEST = DISPATCH + 3 * 3_600_000;

  it('finds a delivery on page 2 of a folder with more than 100 recent files', async () => {
    const drive = new PagedDrive();
    drive.filler(250, NEWEST);
    const id = drive.add('W-001-A1-Report', at(NEWEST, 150), { text: TEXT });
    const r = await verifyDelivery(client(drive), input());
    expect(r).toMatchObject({ status: 'verified', receipt: { fileId: id, assignmentId: 'W-001-A1', content: 'checked' } });
    expect(drive.listUrls).toHaveLength(3);
  });

  it('detects a second qualifying document on page 3', async () => {
    const drive = new PagedDrive();
    drive.filler(260, NEWEST);
    const a = drive.add('W-001-A1-Report', at(NEWEST, 20), { text: TEXT });
    const b = drive.add('W-001-A1 Report copy', at(NEWEST, 240), { text: TEXT });
    const r = await verifyDelivery(client(drive), input());
    expect(r.status).toBe('ambiguous');
    expect(r.status === 'ambiguous' && r.candidates.map((c) => c.id).sort()).toEqual([a, b].sort());
  });

  it('a cut-off listing never verifies, even with the delivery on page 1, and the gate stays blocked', async () => {
    const drive = new PagedDrive();
    drive.filler(DRIVE_LIST_LIMITS.maxFiles + 10, NEWEST);
    drive.add('W-001-A1-Report', NEWEST + 1_000, { text: TEXT });
    const r = await verifyDelivery(client(drive), input());
    expect(r).toMatchObject({ status: 'inaccessible', reason: 'error', message: expect.stringContaining('cannot be confirmed') });

    // Nothing qualifying at all: still not "missing" (which would read as "keep waiting, nothing there").
    const empty = new PagedDrive();
    empty.filler(DRIVE_LIST_LIMITS.maxFiles + 10, NEWEST);
    expect(await verifyDelivery(client(empty), input())).toMatchObject({ status: 'inaccessible', reason: 'error' });

    // Without a receipt the wave cannot pass "Next".
    const gate = evaluateWaveDeliveries({
      projectId: 'prj-paging',
      waveId: 'W-001',
      roster: { agents: [{ agentId: ASSIGNMENT.agentId, required: true }] },
      assignments: [{ assignmentId: ASSIGNMENT.assignmentId, agentId: ASSIGNMENT.agentId, required: true, driveFolderId: FOLDER, dispatchedAt: DISPATCH }],
    });
    expect(gate.ok).toBe(false);
    expect(gate.gaps.map((g) => g.reason)).toEqual(['missing_receipt']);
  });

  it('two candidates in a cut-off listing are still ambiguous', async () => {
    const drive = new PagedDrive();
    drive.filler(DRIVE_LIST_LIMITS.maxFiles + 10, NEWEST);
    drive.add('W-001-A1-Report', NEWEST + 1_000, { text: TEXT });
    drive.add('W-001-A1 draft', NEWEST + 2_000, { text: TEXT });
    expect(await verifyDelivery(client(drive), input())).toMatchObject({ status: 'ambiguous' });
  });

  it('an error on a later page is inaccessible, never missing or verified', async () => {
    const drive = new PagedDrive();
    drive.filler(250, NEWEST);
    drive.add('W-001-A1-Report', at(NEWEST, 10), { text: TEXT });
    drive.failPage.set(2, 403);
    expect(await verifyDelivery(client(drive), input())).toMatchObject({ status: 'inaccessible', reason: 'denied' });
    drive.failPage.set(2, 500);
    expect(await verifyDelivery(client(drive), input())).toMatchObject({ status: 'inaccessible', reason: 'error' });
  });
});

describe('DrivePublicationVerifier over paged listings (#37)', () => {
  const NEWEST = DISPATCH + 3 * 3_600_000;
  const verify = (drive: PagedDrive) => {
    const c = client(drive);
    return new DrivePublicationVerifier(c, c).verify({
      assignment: { agent: 'perplexity', researchId: 'RS-0001', expectedFile: 'RS-0001-Perplexity-Research', driveFolderId: FOLDER },
      notBefore: DISPATCH,
      settings: { mode: 'metadata', minChars: 100, publicationTimeoutMs: 60_000 },
      claimed: [],
    });
  };

  it('finds the document on page 2', async () => {
    const drive = new PagedDrive();
    drive.filler(180, NEWEST);
    const id = drive.add('RS-0001-Perplexity-Research', at(NEWEST, 130));
    expect(await verify(drive)).toMatchObject({ status: 'verified', artifact: { fileId: id } });
  });

  it('a duplicate on page 3 is ambiguous', async () => {
    const drive = new PagedDrive();
    drive.filler(260, NEWEST);
    drive.add('RS-0001 Perplexity notes', at(NEWEST, 5));
    drive.add('RS-0001 Perplexity final', at(NEWEST, 230));
    expect(await verify(drive)).toMatchObject({ status: 'ambiguous' });
  });

  it('a cut-off listing is an error, not verified or missing', async () => {
    const drive = new PagedDrive();
    drive.filler(DRIVE_LIST_LIMITS.maxFiles + 3, NEWEST);
    drive.add('RS-0001-Perplexity-Research', NEWEST + 1_000);
    expect(await verify(drive)).toMatchObject({ status: 'error', auth: false, message: expect.stringContaining('cannot be confirmed') });
  });

  it('an error on a later page is an error', async () => {
    const drive = new PagedDrive();
    drive.filler(150, NEWEST);
    drive.add('RS-0001-Perplexity-Research', at(NEWEST, 3));
    drive.failPage.set(1, 403);
    expect(await verify(drive)).toMatchObject({ status: 'error', auth: false });
  });
});
