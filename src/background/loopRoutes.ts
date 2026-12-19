import { SCOPES, type GoogleAuth } from '../integrations/google-sheets/GoogleAuth';
import type { ResearchLoopEngine } from '../research/loop/ResearchLoopEngine';
import { authorizedStartGate, loopSessionTabProjects, sessionTabRows, type SessionTabService } from '../research/loop/sessionTabs';
import type { OpenSessionsPlan, SessionTabScope } from '../research/loop/SessionTabPlan';
import { AgentError } from '../shared/types/results';
import type { LoopDriveStatus, SessionTabPreview, UiRequest, UiResponseMap } from '../shared/types/messages';

export interface LoopDeps {
  engine: ResearchLoopEngine;
  google: Pick<GoogleAuth, 'status' | 'getToken'>;
  /** Session tabs (#66). Requests reach it only from the extension's own pages (see the background message listener). */
  sessionTabs?: SessionTabService;
}

const ID = /^[\w:.-]{1,200}$/;

/** Requests come from extension pages only, but the scope is still checked before it is used. */
function scopeOf(raw: unknown): SessionTabScope {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const id = (v: unknown) => (typeof v === 'string' && ID.test(v) ? v : undefined);
  if (r.kind === 'all') return { kind: 'all' };
  const projectId = id(r.projectId);
  if (r.kind === 'project' && projectId) return { kind: 'project', projectId };
  const sessionId = id(r.sessionId);
  if (r.kind === 'session' && projectId && sessionId) return { kind: 'session', projectId, sessionId };
  throw new AgentError('INVALID_ACTION', 'Unknown session tab scope.');
}

/** The UI never receives the plan's URLs. */
const viewOf = ({ actions: _actions, ...rest }: OpenSessionsPlan): SessionTabPreview => rest;

function tabsOf(d: LoopDeps): SessionTabService {
  if (!d.sessionTabs) throw new AgentError('INVALID_STATE', 'Session tabs are not available.');
  return d.sessionTabs;
}

type LoopRequest = Extract<UiRequest, { type: `loop${string}` }>;

export function isLoopRequest(req: UiRequest): req is LoopRequest {
  return req.type.startsWith('loop');
}

/** The continuous research loop (Milestone 7). */
export async function routeLoop(req: LoopRequest, d: LoopDeps): Promise<UiResponseMap[LoopRequest['type']]> {
  const e = d.engine;
  switch (req.type) {
    case 'loopList':
      return e.list();
    case 'loopCreate':
      return e.create(req.input);
    case 'loopUpdate':
      return e.updateConfig(req.id, req.input);
    case 'loopGet':
      return e.view(req.id);
    case 'loopDelete':
      return e.remove(req.id);
    case 'loopInitialize':
      return e.initialize(req.id, { reinitialize: req.reinitialize === true });
    case 'loopConfirmConfig':
      return e.confirmConfig(req.id, req.accept);
    case 'loopStart':
      return e.start(req.id);
    case 'loopPause':
      return e.pause(req.id);
    case 'loopResume':
      return e.resume(req.id);
    case 'loopStop':
      return e.stop(req.id);
    case 'loopRequestNext':
      return e.requestNext(req.id);
    case 'loopLinkRegistry':
      return e.linkRegistry(req.id, req.registryProjectId);
    case 'loopRolloverStatus':
      return e.rolloverStatus(req.id);
    case 'loopRollover':
      switch (req.action) {
        case 'begin':
          return e.rolloverBegin(req.id);
        case 'capture':
          return e.rolloverCapture(req.id, req.url ?? '');
        case 'send':
          return e.rolloverSend(req.id);
        case 'check':
          return e.rolloverCheck(req.id);
        case 'rollback':
          return e.rolloverRollback(req.id);
        default:
          throw new AgentError('INVALID_ACTION', 'Unknown rollover action.');
      }
    case 'loopRetryCoordinator':
      return e.retryCoordinator(req.id, { confirmDuplicate: req.confirmDuplicate === true });
    case 'loopRetryAgent':
      return e.retryAgent(req.id, req.agent, { confirmDuplicate: req.confirmDuplicate === true });
    case 'loopResolveUncertain':
      return e.resolveUncertain(req.turnId, req.sent);
    case 'loopRequestPublication':
      return e.requestPublication(req.assignmentId);
    case 'loopVerifyDrive':
      return e.verifyNow(req.id);
    case 'loopAttest':
      return e.attestPublication(req.assignmentId, req.url);
    case 'loopOpenSession':
      await e.openSession(req.id, req.session);
      return true as const;
    case 'loopCommand':
      return e.command(req.command);
    case 'loopEmergencyStop':
      return e.emergencyStopAll();
    case 'loopTabsPrefs':
      return tabsOf(d).preferences();
    case 'loopTabsSetPrefs':
      return tabsOf(d).setPreferences(req.prefs);
    case 'loopTabsPreview':
      return viewOf(await tabsOf(d).preview(scopeOf(req.scope), { forceNewTab: req.forceNewTab === true, includeDisabled: req.includeDisabled === true }));
    case 'loopTabsOpen': {
      const r = await tabsOf(d).open(scopeOf(req.scope), { trigger: 'user', forceNewTab: req.forceNewTab === true, includeDisabled: req.includeDisabled === true, confirmed: req.confirmed === true });
      return { ...r, plan: viewOf(r.plan) };
    }
    case 'loopTabsClose': {
      const scope = scopeOf(req.sessionId === undefined ? { kind: 'project', projectId: req.projectId } : { kind: 'session', projectId: req.projectId, sessionId: req.sessionId });
      if (scope.kind === 'all') throw new AgentError('INVALID_ACTION', 'Close one project at a time.');
      return tabsOf(d).close(scope.projectId, scope.kind === 'session' ? scope.sessionId : undefined);
    }
    case 'loopTabsStatus': {
      const t = tabsOf(d);
      const project = (await e.view(req.projectId)).project;
      // Picks up a committed coordinator rollover or an edited pool before reporting.
      await t.reconcile();
      const [tabs, prefs, all] = await Promise.all([t.status(project.id), t.preferences(), t.projects()]);
      // A linked loop is planned from its researcher pool; otherwise the loop's own roster.
      const mapped = all.find((x) => x.id === project.id) ?? loopSessionTabProjects([project])[0];
      return { rows: mapped ? sessionTabRows(mapped, tabs) : [], prefs, gate: authorizedStartGate(project, prefs, tabs, mapped) };
    }
    case 'loopDriveStatus':
      return driveStatus(d);
    case 'loopDriveConnect':
      // Interactive: opens Google's consent screen for read-only Drive access.
      await d.google.getToken(req.content ? [SCOPES.driveMetadata, SCOPES.driveReadonly] : [SCOPES.driveMetadata], true);
      return driveStatus(d);
  }
}

async function driveStatus(d: LoopDeps): Promise<LoopDriveStatus> {
  const s = await d.google.status();
  return { configured: s.configured, metadata: s.connected && (s.scopes.includes(SCOPES.driveMetadata) || s.scopes.includes(SCOPES.driveReadonly)), content: s.connected && s.scopes.includes(SCOPES.driveReadonly) };
}
