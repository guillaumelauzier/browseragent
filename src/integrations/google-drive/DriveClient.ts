import { AgentError } from '../../shared/types/results';
import { createLogger } from '../../shared/logging/logger';
import { SCOPES } from '../google-sheets/GoogleAuth';
import { isRedirect } from '../../security/credentials';
import type { FetchFn, TokenSource } from '../google-sheets/SheetsClient';

const log = createLogger('drive');

export const DRIVE_ENDPOINTS = { drive: 'https://www.googleapis.com/drive/v3', upload: 'https://www.googleapis.com/upload/drive/v3' };

export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const DOC_MIME = 'application/vnd.google-apps.document';
/** Simple (multipart) uploads are limited to 5 MB by Google. */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

export interface DriveAccount {
  email: string;
  name: string;
  /** Google can turn a Markdown upload into a Google Doc. */
  canConvertMarkdown: boolean;
}

export interface DriveFileRef {
  id: string;
  name: string;
  mimeType?: string;
  webViewLink?: string;
  /** The extension's private labels on the file (drive.file scope). */
  appProperties?: Record<string, string>;
}

/** Outcome of a write: `uncertain` means Google may have created the file. */
export type DriveWriteOutcome =
  | { status: 'created'; file: DriveFileRef }
  | { status: 'failed'; message: string; code: string }
  | { status: 'uncertain'; message: string };

const FILE_FIELDS = 'id,name,mimeType,webViewLink,appProperties';
const META_FIELDS = 'id,name,mimeType,trashed,parents,webViewLink,modifiedTime,createdTime,size,version,headRevisionId';

/** Metadata the research loop checks before it counts a document as published. */
export interface DriveFileMeta extends DriveFileRef {
  trashed?: boolean;
  parents?: string[];
  modifiedTime?: string;
  createdTime?: string;
  /** Bytes, as a decimal string; absent for Google Docs, Sheets and Slides. */
  size?: string;
  /** Drive's monotonically increasing file version (any change, including metadata), as a decimal string (#37). */
  version?: string;
  /** Head revision of a binary file; absent for Google Docs, Sheets and Slides (#37). */
  headRevisionId?: string;
}
/** A folder listing and whether it was cut off at `DRIVE_LIST_LIMITS` (#37). */
export interface FolderListing {
  files: DriveFileMeta[];
  truncated: boolean;
}

/**
 * Bounds of one folder listing (#37): Drive's page size for the fields
 * requested, and at most 10 pages / 1,000 files, so a crowded folder costs at
 * most 10 reads. Past the bound the listing is `truncated` and delivery checks
 * fail closed rather than guess.
 */
export interface DriveListLimits {
  pageSize: number;
  maxPages: number;
  maxFiles: number;
}
export const DRIVE_LIST_LIMITS: Readonly<DriveListLimits> = { pageSize: 100, maxPages: 10, maxFiles: 1_000 };

const RETRY_READ = new Set([429, 500, 502, 503, 504]);

/**
 * Google Drive v3 with the drive.file scope: the extension sees only files
 * it created. Reads are retried; writes (folder and file creation) are
 * never retried, because a lost reply may hide a created file. Callers
 * check for it with `findByAppProperty` instead.
 */
export class DriveClient {
  constructor(
    private readonly auth: TokenSource,
    private readonly fetchFn: FetchFn = (i, init) => fetch(i, init),
    private readonly endpoints = DRIVE_ENDPOINTS,
    private readonly opts: { timeoutMs?: number; retries?: number; sleep?: (ms: number) => Promise<void>; scopes?: string[] } = {},
  ) {}

  private async send(url: string, init: { method?: string; headers?: Record<string, string>; body?: string }, read: boolean): Promise<{ res?: Response; error?: string; timedOut?: boolean; redirected?: boolean }> {
    const retries = read ? (this.opts.retries ?? 2) : 0;
    const sleep = this.opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    let authRetried = false;
    for (let attempt = 0; ; attempt++) {
      const token = await this.auth.getToken(this.opts.scopes ?? [SCOPES.driveFile], false);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs ?? 30_000);
      let res: Response;
      try {
        res = await this.fetchFn(url, { method: init.method ?? 'GET', headers: { authorization: `Bearer ${token}`, ...init.headers }, ...(init.body !== undefined && { body: init.body }), signal: ctrl.signal, redirect: 'manual' });
      } catch (e) {
        if (attempt < retries) {
          await sleep(500 * 2 ** attempt);
          continue;
        }
        return { error: ctrl.signal.aborted ? 'Google Drive did not respond in time.' : `Cannot reach Google Drive: ${e instanceof Error ? e.message : String(e)}`, timedOut: ctrl.signal.aborted };
      } finally {
        clearTimeout(timer);
      }
      // The token is for Google's API host only: a redirect is never followed with it (#26).
      if (isRedirect(res)) return { error: 'Google Drive answered with a redirect; it was not followed and the sign-in was not sent elsewhere.', redirected: true };
      // A 401 is answered before anything is created, so asking again is safe for writes too.
      if (res.status === 401 && !authRetried) {
        authRetried = true;
        await this.auth.invalidate(token);
        continue;
      }
      if (read && RETRY_READ.has(res.status) && attempt < retries) {
        const ra = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 30_000) : 500 * 2 ** attempt);
        continue;
      }
      return { res };
    }
  }

  private async read<T>(url: string): Promise<T> {
    const { res, error, timedOut, redirected } = await this.send(url, {}, true);
    if (!res) throw new AgentError(timedOut ? 'TIMEOUT' : 'DATA_SOURCE_ERROR', error ?? 'Google Drive failed.', !redirected);
    if (res.ok) return (await res.json()) as T;
    throw await apiError(res);
  }

  /** A write: never retried; a lost or unclear reply is `uncertain`. */
  private async write(url: string, init: { headers: Record<string, string>; body: string }): Promise<DriveWriteOutcome> {
    const { res, error, redirected } = await this.send(url, { method: 'POST', ...init }, false);
    // A redirect answers instead of creating anything.
    if (redirected) return { status: 'failed', message: error!, code: 'DATA_SOURCE_ERROR' };
    if (!res) return { status: 'uncertain', message: `${error ?? 'No reply.'} The file may have been created.` };
    if (res.ok) {
      try {
        const file = (await res.json()) as Partial<DriveFileRef>;
        if (typeof file.id === 'string' && file.id) {
          return { status: 'created', file: { id: file.id, name: file.name ?? '', ...(file.mimeType && { mimeType: file.mimeType }), ...(file.webViewLink && { webViewLink: file.webViewLink }), ...(file.appProperties && { appProperties: file.appProperties }) } };
        }
      } catch {
        /* fall through */
      }
      return { status: 'uncertain', message: 'Google Drive accepted the upload but its reply could not be read.' };
    }
    // 5xx (and 408) after the request reached Google: it may still have been carried out.
    if (res.status >= 500 || res.status === 408) return { status: 'uncertain', message: `Google Drive answered ${res.status}. The file may have been created.` };
    const e = await apiError(res);
    log.warn('drive write refused', { status: res.status });
    return { status: 'failed', message: e.message, code: e.code };
  }

  /** The signed-in account, and whether Markdown can be converted to a Google Doc. */
  async account(): Promise<DriveAccount> {
    type Raw = { user?: { emailAddress?: string; displayName?: string }; importFormats?: Record<string, string[]> };
    const r = await this.read<Raw>(`${this.endpoints.drive}/about?fields=${encodeURIComponent('user(emailAddress,displayName),importFormats')}`);
    const email = r.user?.emailAddress ?? '';
    if (!email) throw new AgentError('AUTH_REQUIRED', 'Google did not say which account is signed in, so nothing was published.', true);
    return { email, name: r.user?.displayName ?? email, canConvertMarkdown: (r.importFormats?.['text/markdown'] ?? []).includes(DOC_MIME) };
  }

  /** Files this extension created with the given app property (not in the trash). */
  async findByAppProperty(key: string, value: string, mimeType?: string): Promise<DriveFileRef[]> {
    const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    let q = `appProperties has { key='${esc(key)}' and value='${esc(value)}' } and trashed=false`;
    if (mimeType) q += ` and mimeType='${esc(mimeType)}'`;
    const p = new URLSearchParams({ q, spaces: 'drive', pageSize: '10', fields: `files(${FILE_FIELDS})` });
    const r = await this.read<{ files?: DriveFileRef[] }>(`${this.endpoints.drive}/files?${p.toString()}`);
    return r.files ?? [];
  }

  /** Full metadata of any file the granted scope can see (research loop verification). */
  async fileMeta(id: string): Promise<DriveFileMeta> {
    return this.read<DriveFileMeta>(`${this.endpoints.drive}/files/${encodeURIComponent(id)}?fields=${encodeURIComponent(META_FIELDS)}&supportsAllDrives=true`);
  }

  /**
   * Files directly in a folder, not trashed, changed after `modifiedAfter`
   * (newest first), across pages, up to `DRIVE_LIST_LIMITS`. Use
   * `listFolderPaged` when it matters whether the folder held more.
   */
  async listFolder(folderId: string, modifiedAfter?: Date): Promise<DriveFileMeta[]> {
    return (await this.listFolderPaged(folderId, modifiedAfter)).files;
  }

  /**
   * Like `listFolder`, and says whether the listing was cut off: `truncated`
   * is true only when Drive still had files after `maxPages` pages or
   * `maxFiles` files. A failed page fails the whole listing (no partial result).
   */
  async listFolderPaged(folderId: string, modifiedAfter?: Date, limits: Partial<DriveListLimits> = {}): Promise<FolderListing> {
    const pageSize = limits.pageSize ?? DRIVE_LIST_LIMITS.pageSize;
    const maxPages = limits.maxPages ?? DRIVE_LIST_LIMITS.maxPages;
    const maxFiles = limits.maxFiles ?? DRIVE_LIST_LIMITS.maxFiles;
    const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    let q = `'${esc(folderId)}' in parents and trashed = false`;
    if (modifiedAfter) q += ` and modifiedTime > '${modifiedAfter.toISOString()}'`;
    const files: DriveFileMeta[] = [];
    const tokens = new Set<string>();
    let token: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const p = new URLSearchParams({ q, pageSize: String(pageSize), orderBy: 'modifiedTime desc', fields: `nextPageToken,files(${META_FIELDS})`, supportsAllDrives: 'true', includeItemsFromAllDrives: 'true' });
      if (token !== undefined) p.set('pageToken', token);
      const r = await this.read<{ files?: DriveFileMeta[]; nextPageToken?: unknown }>(`${this.endpoints.drive}/files?${p.toString()}`);
      const got = Array.isArray(r.files) ? r.files : [];
      const room = maxFiles - files.length;
      files.push(...got.slice(0, room));
      const next = typeof r.nextPageToken === 'string' && r.nextPageToken ? r.nextPageToken : undefined;
      if (got.length > room) return { files, truncated: true };
      if (next === undefined) return { files, truncated: false };
      if (files.length >= maxFiles) return { files, truncated: true };
      // A token seen before would list the same pages again: the listing cannot be trusted.
      if (tokens.has(next)) throw new AgentError('DATA_SOURCE_ERROR', 'Google Drive repeated a page of the folder listing.', true);
      tokens.add(next);
      token = next;
    }
    return { files, truncated: true };
  }

  /**
   * The text of a file, at most `maxChars` characters: Google Docs are exported
   * as plain text, other files are downloaded. Needs a scope that can read content.
   */
  async readText(file: Pick<DriveFileMeta, 'id' | 'mimeType'>, maxChars = 2_000_000): Promise<string> {
    const google = file.mimeType?.startsWith('application/vnd.google-apps.');
    const url = google
      ? `${this.endpoints.drive}/files/${encodeURIComponent(file.id)}/export?mimeType=${encodeURIComponent(file.mimeType === 'application/vnd.google-apps.spreadsheet' ? 'text/csv' : 'text/plain')}`
      : `${this.endpoints.drive}/files/${encodeURIComponent(file.id)}?alt=media&supportsAllDrives=true`;
    const { res, error, timedOut, redirected } = await this.send(url, {}, true);
    if (!res) throw new AgentError(timedOut ? 'TIMEOUT' : 'DATA_SOURCE_ERROR', error ?? 'Google Drive failed.', !redirected);
    if (!res.ok) throw await apiError(res);
    return (await res.text()).slice(0, maxChars);
  }

  async getFile(id: string): Promise<DriveFileRef> {
    return this.read<DriveFileRef>(`${this.endpoints.drive}/files/${encodeURIComponent(id)}?fields=${FILE_FIELDS}`);
  }

  createFolder(name: string, appProperties: Record<string, string>): Promise<DriveWriteOutcome> {
    return this.write(`${this.endpoints.drive}/files?fields=${FILE_FIELDS}`, {
      headers: { 'content-type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, appProperties }),
    });
  }

  /**
   * Reserves file ids for files not yet created (split reports, #7). Creates
   * nothing, so it is a read and may be retried. A file created with a
   * reserved id cannot be created twice: a repeated upload is refused.
   */
  async generateIds(count: number): Promise<string[]> {
    if (!Number.isInteger(count) || count < 1 || count > 100) throw new AgentError('INVALID_ACTION', 'Between 1 and 100 file ids can be reserved at a time.');
    const p = new URLSearchParams({ count: String(count), space: 'drive', type: 'files' });
    const r = await this.read<{ ids?: unknown }>(`${this.endpoints.drive}/files/generateIds?${p.toString()}`);
    const ids = Array.isArray(r.ids) ? r.ids.filter((x): x is string => typeof x === 'string' && /^[A-Za-z0-9_-]{10,64}$/.test(x)) : [];
    if (ids.length !== count || new Set(ids).size !== count) throw new AgentError('DATA_SOURCE_ERROR', 'Google Drive did not reserve the file ids that were asked for.', true);
    return ids;
  }

  /** Uploads Markdown as a file, or converted to a Google Doc. One request, never repeated. `id`: a reserved id (see `generateIds`). */
  uploadMarkdown(meta: { name: string; parents?: string[]; asDoc: boolean; appProperties: Record<string, string>; id?: string }, markdown: string): Promise<DriveWriteOutcome> {
    const boundary = `bia${crypto.randomUUID().replace(/-/g, '')}`;
    const metadata = { ...(meta.id && { id: meta.id }), name: meta.name, ...(meta.parents && { parents: meta.parents }), mimeType: meta.asDoc ? DOC_MIME : 'text/markdown', appProperties: meta.appProperties };
    const body = `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\ncontent-type: text/markdown; charset=UTF-8\r\n\r\n${markdown}\r\n--${boundary}--`;
    return this.write(`${this.endpoints.upload}/files?uploadType=multipart&fields=${FILE_FIELDS}`, { headers: { 'content-type': `multipart/related; boundary=${boundary}` }, body });
  }
}

async function apiError(res: Response): Promise<AgentError> {
  let message = `HTTP ${res.status}`;
  try {
    const j = (await res.json()) as { error?: { message?: string } };
    if (j.error?.message) message = j.error.message.slice(0, 300);
  } catch {
    /* keep status */
  }
  if (res.status === 401) return new AgentError('AUTH_REQUIRED', 'Google rejected the sign-in. Try publishing again to sign in.', true);
  if (res.status === 403) return new AgentError('DATA_SOURCE_ERROR', `Google Drive denied access: ${message}`, false, { status: 403 });
  if (res.status === 404) return new AgentError('NOT_FOUND', 'Google Drive file not found.', false, { status: 404 });
  return new AgentError('DATA_SOURCE_ERROR', `Google Drive error ${res.status}: ${message}`, res.status === 429, { status: res.status });
}
