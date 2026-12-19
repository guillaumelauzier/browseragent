import { assertConfirmed, previewDraft, type PreviewResult } from '../research/orchestration/configDraft';
import { RegistryError, migrateLegacyLoopProject, type RegistryProject } from '../research/orchestration/registry';
import type { RegistryStore } from '../research/orchestration/RegistryStore';
import type { LoopRollover } from '../research/loop/coordinatorRollover';
import type { LoopRepository } from '../research/loop/LoopRepository';
import { AgentError } from '../shared/types/results';
import {
  DEFAULT_MASTER_TEMPLATE,
  MAX_TEMPLATE_CHARS,
  PromptLibraryError,
  parsePromptScope,
  placeholderList,
  projectScope,
  promptPins,
  scopeView,
  validateTemplate,
  type PromptLibrary,
  type PromptLibraryView,
  type PromptScope,
} from '../research/orchestration/promptLibrary';
import type { UiRequest, UiResponseMap } from '../shared/types/messages';

/** Project registry (#28) and its editor (#29). Local-only data; nothing here leaves the extension. */
export interface OrchestrationDeps {
  registry: RegistryStore;
  loops: Pick<LoopRepository, 'getProject'>;
  /** Master prompt library (#30). Absent: prompt requests are refused. */
  prompts?: PromptLibrary;
  now?: () => number;
  /** Coordinator rollover of linked loops (#31). Absent: rollover requests are refused. */
  rollover?: Pick<LoopRollover, 'status' | 'start' | 'capture' | 'confirm' | 'cancel'>;
}

const LOOP_ID = /^[\w:.-]{1,200}$/;
const MAX_REPLY_CHARS = 200_000;

function rolloverOf(d: OrchestrationDeps, loopId: unknown): { r: NonNullable<OrchestrationDeps['rollover']>; id: string } {
  if (!d.rollover) throw new AgentError('INVALID_STATE', 'Coordinator rollover is not available here.');
  if (typeof loopId !== 'string' || !LOOP_ID.test(loopId)) throw new AgentError('INVALID_ACTION', 'Unknown research loop.');
  return { r: d.rollover, id: loopId };
}

function text(v: unknown, what: string, max: number): string {
  if (typeof v !== 'string' || !v.trim()) throw new AgentError('INVALID_ACTION', `Paste ${what} first.`);
  if (v.length > max) throw new AgentError('INVALID_ACTION', `The ${what} is too long.`);
  return v;
}

type OrchRequest = Extract<UiRequest, { type: `orch${string}` }>;

export function isOrchestrationRequest(req: UiRequest): req is OrchRequest {
  return req.type.startsWith('orch');
}

export async function routeOrchestration(req: OrchRequest, d: OrchestrationDeps): Promise<UiResponseMap[OrchRequest['type']]> {
  const now = (d.now ?? Date.now)();
  switch (req.type) {
    case 'orchList':
      return d.registry.list();
    case 'orchPreview':
      return preview(req.draft, d, now);
    case 'orchSave': {
      const r = await preview(req.draft, d, now);
      if (!r.ok) throw new RegistryError(r.problems[0]!, 'invalid', r.problems);
      assertConfirmed(r.preview, req.confirmDestructive === true);
      return d.registry.save(r.preview.project, req.draft.baseRevision);
    }
    case 'orchMigrateLegacy': {
      const lp = await d.loops.getProject(req.loopId);
      if (!lp) throw new RegistryError('No such research loop.', 'not_found');
      const p = migrateLegacyLoopProject(lp, now);
      const existing = await d.registry.get(p.id);
      return existing ?? d.registry.save(p, null);
    }
    case 'orchRolloverStatus': {
      const { r, id } = rolloverOf(d, req.loopId);
      return r.status(id);
    }
    case 'orchRolloverStart': {
      const { r, id } = rolloverOf(d, req.loopId);
      return r.start(id);
    }
    case 'orchRolloverCapture': {
      const { r, id } = rolloverOf(d, req.loopId);
      return r.capture(id, text(req.url, 'the new conversation link', 2_000).trim());
    }
    case 'orchRolloverConfirm': {
      const { r, id } = rolloverOf(d, req.loopId);
      return r.confirm(id, text(req.reply, "the new coordinator's reply", MAX_REPLY_CHARS));
    }
    case 'orchRolloverCancel': {
      const { r, id } = rolloverOf(d, req.loopId);
      return r.cancel(id);
    }
    case 'orchPromptList':
    case 'orchPromptValidate':
    case 'orchPromptCreate':
    case 'orchPromptActivate':
    case 'orchPromptRollback':
      return routePrompts(req, d, now);
  }
}

type PromptRequest = Extract<OrchRequest, { type: `orchPrompt${string}` }>;

/** Master prompt library (#30): every edit is a new immutable version; activation and rollback only move the active pointer. */
async function routePrompts(req: PromptRequest, d: OrchestrationDeps, now: number): Promise<UiResponseMap[PromptRequest['type']]> {
  const lib = d.prompts;
  if (!lib) throw new PromptLibraryError('The master prompt library is not available.');
  const scopeOf = async (raw: unknown): Promise<PromptScope> => {
    const scope = parsePromptScope(raw, (await d.registry.list()).map((p) => p.id));
    if (!scope) throw new PromptLibraryError('Unknown master prompt scope: use "global" or a stored project.');
    return scope;
  };
  switch (req.type) {
    case 'orchPromptList': {
      const projects = await d.registry.list();
      if (req.projectId !== undefined && !projects.some((p) => p.id === req.projectId)) throw new RegistryError('No such project.', 'not_found');
      const global = await scopeView(lib, 'global');
      const project = req.projectId === undefined ? undefined : await scopeView(lib, projectScope(req.projectId));
      const ids = new Set([...global.versions, ...(project?.versions ?? [])].map((v) => v.id));
      const view: PromptLibraryView = { global, ...(project && { project }), pins: promptPins(projects, ids), placeholders: placeholderList(), defaultTemplate: DEFAULT_MASTER_TEMPLATE };
      return view;
    }
    case 'orchPromptValidate':
      return typeof req.template === 'string' ? validateTemplate(req.template) : ['The master prompt must be text.'];
    case 'orchPromptCreate': {
      const scope = await scopeOf(req.scope);
      if (typeof req.template !== 'string') return { ok: false, problems: ['The master prompt must be text.'] };
      // validateTemplate also checks the length; this bound keeps the work small for oversized input.
      if (req.template.length > MAX_TEMPLATE_CHARS * 2) return { ok: false, problems: [`The master prompt is longer than ${MAX_TEMPLATE_CHARS} characters.`] };
      const problems = validateTemplate(req.template);
      if (problems.length) return { ok: false, problems };
      const note = typeof req.note === 'string' ? req.note : undefined;
      return { ok: true, version: await lib.createVersion(scope, req.template, now, note) };
    }
    case 'orchPromptActivate': {
      const scope = await scopeOf(req.scope);
      if (typeof req.versionId !== 'string') throw new PromptLibraryError('Choose a version to activate.');
      const [versions, current] = await Promise.all([lib.history(scope), lib.activation(scope)]);
      const target = versions.find((v) => v.id === req.versionId);
      const active = versions.find((v) => v.id === current?.activeVersionId);
      // Re-activating an older version is a rollback; the history records it as such.
      return lib.activate(scope, req.versionId, now, target && active && target.version < active.version ? 'rollback' : 'activate');
    }
    case 'orchPromptRollback':
      return lib.rollback(await scopeOf(req.scope), now);
  }
}

async function preview(draft: Parameters<typeof previewDraft>[0], d: OrchestrationDeps, now: number): Promise<PreviewResult> {
  const all: RegistryProject[] = await d.registry.list();
  const current = draft.projectId ? all.find((p) => p.id === draft.projectId) : undefined;
  return previewDraft(draft, current, all, now);
}
