import type { DriveClient, DriveFileMeta } from '../../integrations/google-drive/DriveClient';
import { FOLDER_MIME } from '../../integrations/google-drive/DriveClient';
import { AgentError, toActionError } from '../../shared/types/results';
import { fingerprint, listFolderComplete, normalizedTextFingerprint, revisionKey, type DriveReadPort } from '../orchestration/deliveryReceipt';
import { parseDriveFileId } from './identity';
import { SESSION_LABEL, type DriveVerificationSettings, type LoopAssignment, type PublicationReport, type VerifiedArtifact } from './types';

export type FolderCheck = { ok: true; name: string } | { ok: false; reason: 'auth' | 'missing' | 'denied' | 'not_folder' | 'error'; message: string };

export type VerifyResult =
  | { status: 'verified'; artifact: VerifiedArtifact; notes: string[] }
  /** Nothing matching yet: keep waiting (publication may be delayed). */
  | { status: 'missing'; message: string }
  /** Several documents match: the user must pick, the loop does not guess. */
  | { status: 'ambiguous'; message: string; candidates: { id: string; name: string }[] }
  /** A document was found but does not qualify (old, wrong folder, empty, trashed…). */
  | { status: 'rejected'; message: string }
  | { status: 'error'; message: string; auth: boolean };

export interface VerifyInput {
  assignment: Pick<LoopAssignment, 'agent' | 'researchId' | 'expectedFile' | 'driveFolderId'>;
  report?: PublicationReport;
  /** The prompt's submission time: a document last changed before it is not this assignment's. */
  notBefore: number;
  settings: DriveVerificationSettings;
  /** Files already counted for other assignments (one file proves one assignment). */
  claimed: string[];
}

export interface PublicationVerifier {
  checkFolder(folderId: string): Promise<FolderCheck>;
  verify(input: VerifyInput): Promise<VerifyResult>;
  /**
   * Optional: the read-only Drive access behind this verifier, so receipts are
   * re-checked before "Next" with the unified `recheckReceipt` (#8).
   * Verifiers without it are not re-checked (unless the engine has a pool Drive port).
   */
  readPort?(): DriveReadPort;
}

/** Drive's clock and ours can differ a little. */
const CLOCK_SKEW_MS = 5 * 60_000;

const normName = (s: string) =>
  s
    .toLowerCase()
    .replace(/\.(md|markdown|txt|docx?|pdf|gdoc)$/i, '')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .trim();

/** The file is this assignment's by name: exactly the expected name, or the research id and the agent. */
export function nameMatches(name: string, a: VerifyInput['assignment']): boolean {
  const n = normName(name);
  if (n === normName(a.expectedFile)) return true;
  return n.includes(a.researchId.toLowerCase()) && n.includes(SESSION_LABEL[a.agent].toLowerCase());
}

function safeLink(f: DriveFileMeta): string {
  try {
    const u = new URL(f.webViewLink ?? '');
    if (u.protocol === 'https:' && (u.hostname === 'docs.google.com' || u.hostname === 'drive.google.com')) return u.toString();
  } catch {
    /* fall through */
  }
  return `https://drive.google.com/file/d/${encodeURIComponent(f.id)}/view`;
}

/**
 * Checks in Google Drive, independently of what the agent said, that an
 * assignment's document exists: in the configured folder, not trashed,
 * changed after the prompt was sent, named for this research id and agent,
 * and not empty. It reads metadata with drive.metadata.readonly; with
 * `content` verification it also reads the text (drive.readonly).
 */
export class DrivePublicationVerifier implements PublicationVerifier {
  constructor(
    /** `listFolderPaged` (DriveClient has it) lets a cut-off folder listing fail closed (#37). */
    private readonly meta: Pick<DriveClient, 'fileMeta' | 'listFolder'> & Partial<Pick<DriveClient, 'listFolderPaged'>>,
    private readonly content?: Pick<DriveClient, 'readText'>,
  ) {}

  async checkFolder(folderId: string): Promise<FolderCheck> {
    try {
      const f = await this.meta.fileMeta(folderId);
      if (f.mimeType !== FOLDER_MIME) return { ok: false, reason: 'not_folder', message: `"${f.name}" is not a folder.` };
      if (f.trashed) return { ok: false, reason: 'missing', message: `The folder "${f.name}" is in the trash.` };
      return { ok: true, name: f.name };
    } catch (e) {
      return { ok: false, ...classify(e, 'The Google Drive folder') };
    }
  }

  async verify(input: VerifyInput): Promise<VerifyResult> {
    const { assignment: a, report } = input;
    const notes: string[] = [];
    const since = input.notBefore - CLOCK_SKEW_MS;
    try {
      let candidate: DriveFileMeta | undefined;
      const reportedId = report?.fileId ?? parseDriveFileId(report?.url);
      if (reportedId) {
        try {
          const f = await this.meta.fileMeta(reportedId);
          const problem = this.disqualify(f, input, since);
          if (problem) return { status: 'rejected', message: `The reported document (${f.name || reportedId}) ${problem}` };
          candidate = f;
        } catch (e) {
          const c = classify(e, 'The reported document');
          if (c.reason === 'auth') return { status: 'error', message: c.message, auth: true };
          notes.push(`${c.message} Searching the folder instead.`);
        }
      }
      if (!candidate) {
        const listing = await listFolderComplete(this.readPort(), a.driveFolderId, new Date(since));
        const files = listing.files.filter((f) => !this.disqualify(f, input, since));
        if (listing.truncated) {
          // The cut-off part may hold the document or a second match: never verified, never "missing" (#37).
          if (files.length > 1) return { status: 'ambiguous', message: `${files.length} documents in the folder match ${a.researchId} (${SESSION_LABEL[a.agent]}), and the folder holds more than can be listed. Confirm the right one yourself.`, candidates: files.slice(0, 10).map((f) => ({ id: f.id, name: f.name })) };
          return { status: 'error', message: `The Drive folder has more files changed since the prompt was sent than can be listed (${listing.files.length} read), so the document for ${a.researchId} (${SESSION_LABEL[a.agent]}) cannot be confirmed. Report its file ID, or move older files out of the folder.`, auth: false };
        }
        if (!files.length) return { status: 'missing', message: `No document for ${a.researchId} (${SESSION_LABEL[a.agent]}) in the folder yet${notes.length ? `. ${notes.join(' ')}` : '.'}` };
        const exact = files.filter((f) => normName(f.name) === normName(a.expectedFile));
        const pick = exact.length === 1 ? exact : files;
        if (pick.length > 1) {
          return { status: 'ambiguous', message: `${pick.length} documents in the folder match ${a.researchId} (${SESSION_LABEL[a.agent]}). Confirm the right one yourself.`, candidates: pick.slice(0, 10).map((f) => ({ id: f.id, name: f.name })) };
        }
        candidate = pick[0]!;
        if (reportedId) notes.push(`Found "${candidate.name}" by name; the agent reported a different file.`);
      }
      let content: VerifiedArtifact['content'] = 'metadata_only';
      let contentChars: number | undefined;
      let textFacts: Pick<VerifiedArtifact, 'contentFingerprint' | 'contentSha256' | 'markerFound'> = {};
      if (input.settings.mode === 'content') {
        if (!this.content) return { status: 'error', message: 'Document content checks are turned on but Drive read access is not set up.', auth: true };
        const text = await this.content.readText(candidate);
        contentChars = text.trim().length;
        if (contentChars < input.settings.minChars) return { status: 'rejected', message: `"${candidate.name}" has only ${contentChars} characters of text (at least ${input.settings.minChars} expected).` };
        content = 'checked';
        // Only fingerprints and a yes/no are kept: the text itself is not stored (#37).
        textFacts = { contentFingerprint: normalizedTextFingerprint(text), contentSha256: await fingerprint(text), markerFound: text.toLowerCase().includes(a.researchId.toLowerCase()) };
      }
      return {
        status: 'verified',
        notes,
        artifact: {
          fileId: candidate.id,
          name: candidate.name,
          mimeType: candidate.mimeType ?? '',
          webViewLink: safeLink(candidate),
          modifiedTime: candidate.modifiedTime ?? '',
          method: 'drive_api',
          content,
          ...(contentChars !== undefined && { contentChars }),
          ...textFacts,
          ...(candidate.parents && { parents: [...candidate.parents] }),
          revisionKey: revisionKey(candidate),
          ...(candidate.version && { version: candidate.version }),
          ...(candidate.headRevisionId && { headRevisionId: candidate.headRevisionId }),
          verifiedAt: Date.now(),
        },
      };
    } catch (e) {
      const c = classify(e, 'Google Drive');
      return { status: 'error', message: c.message, auth: c.reason === 'auth' };
    }
  }

  readPort(): DriveReadPort {
    const content = this.content;
    return {
      fileMeta: (id) => this.meta.fileMeta(id),
      listFolder: (id, after) => this.meta.listFolder(id, after),
      ...(this.meta.listFolderPaged && { listFolderPaged: (id: string, after?: Date) => this.meta.listFolderPaged!(id, after) }),
      readText: async (f) => {
        if (!content) throw new AgentError('AUTH_REQUIRED', 'Document content checks are not set up.');
        return content.readText(f);
      },
    };
  }

  /** Why a file cannot be this assignment's document, or undefined when it can. */
  private disqualify(f: DriveFileMeta, input: VerifyInput, since: number): string | undefined {
    const a = input.assignment;
    if (f.trashed) return 'is in the trash.';
    if (f.mimeType === FOLDER_MIME) return 'is a folder, not a document.';
    if (!(f.parents ?? []).includes(a.driveFolderId)) return 'is not in the configured Drive folder.';
    if (input.claimed.includes(f.id)) return 'already counts for another assignment.';
    const modified = Date.parse(f.modifiedTime ?? '');
    if (!Number.isFinite(modified) || modified < since) return 'was last changed before this assignment was sent, so it is an older document.';
    if (!nameMatches(f.name, a)) return `is named "${f.name}", which matches neither "${a.expectedFile}" nor ${a.researchId} + ${SESSION_LABEL[a.agent]}.`;
    if (!f.mimeType?.startsWith('application/vnd.google-apps.') && f.size !== undefined && Number(f.size) === 0) return 'is empty.';
    return undefined;
  }
}

function classify(e: unknown, what: string): { reason: 'auth' | 'missing' | 'denied' | 'error'; message: string } {
  const err = e instanceof AgentError ? e : toActionError(e);
  if (err.code === 'AUTH_REQUIRED') return { reason: 'auth', message: 'Connect Google Drive (Research loop → Google Drive) so documents can be checked.' };
  if (err.code === 'NOT_FOUND') return { reason: 'missing', message: `${what} was not found, or this Google account cannot see it.` };
  if (err.code === 'DATA_SOURCE_ERROR' && (err as { details?: { status?: number } }).details?.status === 403) return { reason: 'denied', message: `${what} cannot be read with this Google account.` };
  return { reason: 'error', message: `${what} could not be checked: ${err.message}` };
}
