/**
 * Background service worker: composition root. Wires the browser layer,
 * security services and storage, then routes side-panel messages.
 */
import { BrowserController } from '../../src/browser/BrowserController';
import { ContentBridge } from '../../src/browser/content-bridge/ContentBridge';
import { NavigationController, chromeHistoryNavigator } from '../../src/browser/navigation/NavigationController';
import { ScreenshotController } from '../../src/browser/screenshots/ScreenshotController';
import { PointProbe } from '../../src/vision/PointProbe';
import { FrameAccessTracker } from '../../src/browser/frames/FrameReader';
import { TabManager } from '../../src/browser/tabs/TabManager';
import { EventHub } from '../../src/background/EventHub';
import { routeRequest } from '../../src/background/router';
import { ApprovalManager } from '../../src/security/approval/ApprovalManager';
import { BrowserSourceReader, chromePageStatus, SourceVerifier } from '../../src/research/SourceVerifier';
import { IndexedDbAuditLog, redactUrlsInText } from '../../src/security/audit/AuditLog';
import { DelegationService } from '../../src/agent/multi/DelegationService';
import { IndexedDbDelegationLogStore, openDelegationDatabase } from '../../src/agent/multi/durableLog';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { SettingsStore, chromeLocalArea } from '../../src/storage/settings/SettingsStore';
import { createLogger } from '../../src/shared/logging/logger';
import { restrictStorageToTrustedContexts } from '../../src/shared/privacy/storageAccess';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { IndexedDbTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { ProviderStore } from '../../src/agent/providers/ProviderStore';
import { createProvider } from '../../src/agent/providers/providerFactory';
import { OpenAICompatibleProvider } from '../../src/agent/providers/OpenAICompatibleProvider';
import { SessionRegistry } from '../../src/research/SessionRegistry';
import { IndexedDbResearchRepository } from '../../src/research/ResearchRepository';
import { ResearchProjects } from '../../src/research/ResearchProjects';
import { AssignmentDispatcher } from '../../src/research/AssignmentDispatcher';
import { ApiAdapter } from '../../src/research/adapters/ApiAdapter';
import { ManualAdapter } from '../../src/research/adapters/ManualAdapter';
import { ResearchOrchestrator } from '../../src/research/ResearchOrchestrator';
import { deadlineAlarmProject, deadlineScheduler } from '../../src/research/deadlineAlarms';
import { EVENT_PORT_NAME, type UiRequest } from '../../src/shared/types/messages';
import { GoogleAuth, type IdentityApi, type TokenStrategy } from '../../src/integrations/google-sheets/GoogleAuth';
import { DRIVE_ENDPOINTS, DriveClient } from '../../src/integrations/google-drive/DriveClient';
import { OffscreenAnnotator, OffscreenRedactor } from '../../src/vision/annotate';
import { PageVisualizer, providerTransferGate } from '../../src/vision/PageVisualizer';
import { OcrLocator } from '../../src/vision/OcrLocator';
import { chromeOffscreenHost, OffscreenOcrEngine } from '../../src/vision/OffscreenOcrEngine';
import { LookStore } from '../../src/vision/LookStore';
import { ReportPublisher } from '../../src/research/ReportPublisher';
import { IndexedDbLoopRepository } from '../../src/research/loop/LoopRepository';
import { redactPrivate } from '../../src/shared/privacy/redaction';
import { IndexedDbRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { IndexedDbLeaseStore } from '../../src/research/orchestration/leases';
import { IndexedDbPromptStore, PromptLibrary } from '../../src/research/orchestration/promptLibrary';
import { IndexedDbRolloverStore, RolloverManager } from '../../src/research/orchestration/rollover';
import { LoopRollover } from '../../src/research/loop/coordinatorRollover';
import { IndexedDbSchedulerStateStore } from '../../src/research/orchestration/scheduler';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import { BrowserChatDriver } from '../../src/research/loop/ChatDriver';
import { SessionTabService, type TabGroupsPort } from '../../src/research/loop/sessionTabs';
import { sessionTabProjectsFor } from '../../src/research/loop/sessionTabPool';
import { checkDomain } from '../../src/security/policy/SecurityPolicy';
import { DrivePublicationVerifier } from '../../src/research/loop/DriveVerifier';
import { startKeepAlive } from '../../src/agent/orchestrator/keepAlive';
import { SCOPES } from '../../src/integrations/google-sheets/GoogleAuth';
import { GOOGLE_ENDPOINTS, GoogleSheetTable, SheetsClient } from '../../src/integrations/google-sheets/SheetsClient';
import { IndexedDbLocalTables, LocalTable } from '../../src/integrations/table/LocalTableStore';
import { AgentError } from '../../src/shared/types/results';
import { IndexedDbJobRepository } from '../../src/jobs/JobRepository';
import { TableJobRunner } from '../../src/jobs/TableJobRunner';
import { IndexedDbWorkflowDefinitionRepository } from '../../src/workflows/WorkflowDefinitionRepository';
import { IndexedDbWorkflowRunRepository } from '../../src/workflows/WorkflowRunRepository';
import { WorkflowRunner } from '../../src/workflows/WorkflowRunner';
import { CrmService } from '../../src/crm/service';
import { CrmStore } from '../../src/crm/store';
import { sheetsClientTransport, sheetsClientWorkbook } from '../../src/crm/transport';
import { newId } from '../../src/shared/util/id';
import { MemoryStore, openMemoryDatabase } from '../../src/storage/memory/MemoryStore';
import { TaskMemory } from '../../src/agent/context/taskMemory';

const log = createLogger('background');

// #44: private configuration lives in local extension storage; content scripts (inside web pages) must not read it.
void restrictStorageToTrustedContexts({ local: chrome.storage.local, session: chrome.storage.session }).then((results) => {
  for (const r of results) if (!r.restricted && r.area === 'session') log.warn('could not restrict session storage to trusted contexts', { reason: r.reason });
});

let dbPromise: Promise<IDBDatabase> | null = null;
const getDb = () => (dbPromise ??= openDatabase().catch((e: unknown) => {
  dbPromise = null;
  throw e;
}));

const hub = new EventHub();
const settings = new SettingsStore(chromeLocalArea());
const approvals = new ApprovalManager();
const audit = new IndexedDbAuditLog(getDb);
// Milestone 6: research sessions refuse deletion while an active project uses them.
const researchRepo = new IndexedDbResearchRepository(getDb);
const researchSessions = new SessionRegistry(chromeLocalArea(), { inUse: (id) => researchRepo.sessionInUse(id) });
// E2E builds also accept the local fixture server as a source (#7). Never in production builds.
const researchProjects = new ResearchProjects(researchRepo, researchSessions, import.meta.env.MODE === 'e2e' ? { sourcePolicy: { allowOrigins: ['http://127.0.0.1:4173'] } } : {});
const researchDispatcher = new AssignmentDispatcher({
  repo: researchRepo,
  sessions: researchSessions,
  adapters: { api: new ApiAdapter({ getKey: (id) => researchSessions.apiCredential(id) }), manual: new ManualAdapter() },
  onChange: (a) => researchOrchestrator.onAssignmentChange(a),
  mayStart: (a) => researchOrchestrator.mayStart(a),
});
// Round-deadline wake-ups (#6) use chrome.alarms too, so they survive the worker being stopped.
const researchOrchestrator = new ResearchOrchestrator({ repo: researchRepo, sessions: researchSessions, dispatcher: researchDispatcher, emit: (project) => hub.emit({ type: 'research', project }), ...deadlineScheduler({ ...(chrome.alarms && { alarms: chrome.alarms }) }) });
// A research answer that was being awaited when the worker stopped is uncertain (never re-sent
// automatically); then every project that was being driven continues from its stored state.
const researchRecovered = researchDispatcher
  .recover()
  .then(() => researchOrchestrator.recover())
  .catch((e: unknown) => log.error('research recovery failed', { error: String(e) }));
chrome.alarms?.onAlarm.addListener((a) => {
  const projectId = deadlineAlarmProject(a.name);
  if (projectId) void researchRecovered.then(() => researchOrchestrator.wake(projectId));
});
const tabs = new TabManager(chrome.tabs, chrome.storage.session);
const navigation = new NavigationController(chrome.tabs, tabs, chromeHistoryNavigator);
const content = new ContentBridge();
const screenshots = new ScreenshotController();
// Cited-source checks (#7): one approval for the listed sites, read-only background tabs.
const sourceVerifier = new SourceVerifier({ projects: researchProjects, approvals, reader: new BrowserSourceReader({ tabs, navigation, content, pageStatus: chromePageStatus }), getDomainPolicy: async () => (await settings.get()).domainPolicy });

const frameAccess = new FrameAccessTracker();
const controller = new BrowserController({
  tabs,
  navigation,
  content,
  screenshots,
  approvals,
  audit,
  getSettings: () => settings.get(),
  emit: (entry) => hub.emit({ type: 'timeline', entry }),
  points: new PointProbe(screenshots),
  framePort: content,
  onFrames: (tabId, frames) => {
    if (frameAccess.update(tabId, frames)) hub.emit({ type: 'frameAccess', tabId, patterns: frameAccess.get(tabId) });
  },
});

const providers = new ProviderStore(chromeLocalArea());
// Project memory (M9, #10): its own database; used by tasks only when the user turns memory on.
let memoryDbPromise: Promise<IDBDatabase> | null = null;
const memoryStore = new MemoryStore({
  getDb: () => (memoryDbPromise ??= openMemoryDatabase().catch((e: unknown) => {
    memoryDbPromise = null;
    throw e;
  })),
});
// Retention applies whether or not memory is on: expired records are removed at every worker start.
void memoryStore.purgeExpired().catch((e: unknown) => log.warn('memory purge failed', { error: String(e) }));
// The last screenshot shown to the model per task, for the panel's "what the model saw" (memory only).
const looks = new LookStore();
const pageVisualizer = new PageVisualizer({
  executeAction: (action) => controller.executeAction(action, { initiator: 'agent' }),
  annotator: new OffscreenAnnotator(),
  // #15: a screenshot leaves only with consent for the provider's origin, after redaction.
  transfer: providerTransferGate({ provider: () => providers.getConfig(), settings: () => settings.get(), redactor: new OffscreenRedactor() }),
});
// #3: local OCR in an offscreen document, created on the first click_text only (needs allowLocalOcr).
const ocrLocator = new OcrLocator({
  executeAction: (action) => controller.executeAction(action, { initiator: 'agent' }),
  engine: new OffscreenOcrEngine(chromeOffscreenHost()),
  redactor: new OffscreenRedactor(),
  domainPolicy: async () => (await settings.get()).domainPolicy,
});
const orchestrator = new ExecutionOrchestrator({
  repo: new IndexedDbTaskRepository(getDb),
  executeAction: (action, opts) => controller.executeAction(action, { initiator: 'agent', ...opts }),
  getProvider: () => createProvider(providers),
  describeProvider: async () => {
    const c = await providers.getConfig();
    return { baseUrl: c.baseUrl, model: c.model };
  },
  getSettings: () => settings.get(),
  getTab: (tabId) => tabs.get(tabId).catch(() => undefined),
  cancelApprovals: () => approvals.cancelAll(),
  emit: (task) => hub.emit({ type: 'task', task }),
  // Milestone 4: set-of-marks screenshots, offered only with consent and a vision-capable model.
  look: (tabId) => pageVisualizer.look(tabId),
  visionCapable: async () => (await providers.getConfig()).supportsVision,
  onLook: (taskId, look) => looks.record(taskId, look),
  locateText: (tabId, text, signal) => ocrLocator.locate(tabId, text, signal),
  // The agent waits while a workflow run holds the browser (its own steps excepted).
  browserBusy: () => workflowRunner.activeLabel(),
  memory: new TaskMemory({ store: memoryStore, getSettings: () => settings.get() }),
  // M10 gate 4: used only by tasks started with agent.delegation.enabled; its own database, opened on first use.
  delegation: new DelegationService({
    store: () => {
      let db: Promise<IDBDatabase> | null = null;
      return new IndexedDbDelegationLogStore(() => (db ??= openDelegationDatabase().catch((e: unknown) => {
        db = null;
        throw e;
      })));
    },
    now: () => Date.now(),
    audit: (entry) => audit.append(entry),
    memory: memoryStore,
    redact: redactUrlsInText,
  }),
});

/* ---------------- Reusable workflows (Milestone 5) ---------------- */

const workflowDefinitions = new IndexedDbWorkflowDefinitionRepository(getDb);
const workflowRunner = new WorkflowRunner({
  definitions: workflowDefinitions,
  runs: new IndexedDbWorkflowRunRepository(getDb),
  // Same controller, policy, approvals, verification and audit as every other action.
  executeAction: (action, opts) => controller.executeAction(action, { initiator: 'workflow', ...opts }),
  tasks: orchestrator,
  getSettings: () => settings.get(),
  getTab: (tabId) => tabs.get(tabId).catch(() => undefined),
  emit: (run) => hub.emit({ type: 'workflowRun', run }),
});

// Tasks that were running when the worker was last terminated become paused (never auto-restarted);
// then workflow runs are reconciled: an interrupted step is repeated only if idempotent, otherwise a person decides.
void orchestrator
  .recover()
  .catch((e: unknown) => log.error('task recovery failed', { error: String(e) }))
  .then(() => workflowRunner.recover())
  .catch((e: unknown) => log.error('workflow recovery failed', { error: String(e) }));

/* ---------------- Google Sheets, local tables, table jobs (Milestone 3) ---------------- */

const E2E = import.meta.env.MODE === 'e2e';
// chrome.identity only exists once the optional "identity" permission is granted, so resolve it lazily.
const identity: IdentityApi = {
  getAuthToken: (d) => requireIdentity().getAuthToken(d) as ReturnType<IdentityApi['getAuthToken']>,
  removeCachedAuthToken: (d) => requireIdentity().removeCachedAuthToken(d),
  launchWebAuthFlow: (d) => requireIdentity().launchWebAuthFlow(d),
  getRedirectURL: (p) => (chrome.identity ? chrome.identity.getRedirectURL(p) : `https://${chrome.runtime.id}.chromiumapp.org/${p ?? ''}`),
};
function requireIdentity(): typeof chrome.identity {
  if (!chrome.identity) throw new AgentError('PERMISSION_REQUIRED', 'Allow Google sign-in (the "identity" permission) from the Data tab.');
  return chrome.identity;
}
// E2E builds use a fixed token against the mock Google API in tests/e2e/server.mjs. Never in production builds.
const e2eStrategy: TokenStrategy | undefined = E2E
  ? { method: 'test', acquire: async (scopes) => ({ token: 'e2e-token', expiresAt: Date.now() + 3_600_000, scopes }), invalidate: async () => undefined }
  : undefined;
const sessionArea = {
  get: (k: string) => chrome.storage.session.get(k),
  set: (items: Record<string, unknown>) => chrome.storage.session.set(items),
  remove: (k: string) => chrome.storage.session.remove(k),
};
const manifestClientId = (chrome.runtime.getManifest() as { oauth2?: { client_id?: string } }).oauth2?.client_id;
const google = new GoogleAuth({ identity, session: sessionArea, local: chromeLocalArea(), ...(manifestClientId && { manifestClientId }), ...(e2eStrategy && { strategy: e2eStrategy }) });
const sheets = new SheetsClient(google, undefined, E2E ? { sheets: 'http://127.0.0.1:4173/mock-google/sheets/v4', drive: 'http://127.0.0.1:4173/mock-google/drive/v3' } : GOOGLE_ENDPOINTS);
// CRM enrichment (#70): same authorized client, but no transport-level retries, so an
// uncertain write is reconciled by reading back instead of being resent.
const crmSheets = new SheetsClient(google, undefined, E2E ? { sheets: 'http://127.0.0.1:4173/mock-google/sheets/v4', drive: 'http://127.0.0.1:4173/mock-google/drive/v3' } : GOOGLE_ENDPOINTS, { retries: 0 });
const crm = new CrmService({ store: new CrmStore(chromeLocalArea()), transport: (ref) => sheetsClientTransport(crmSheets, ref), workbook: (id) => sheetsClientWorkbook(crmSheets, id), newId: () => newId('crm-'), audit: (e) => audit.append(e) });

// Research reports to Google Drive (6.8): drive.file scope, confirmed and audited.
const reportPublisher = new ReportPublisher({
  repo: researchRepo,
  drive: new DriveClient(google, undefined, E2E ? { drive: 'http://127.0.0.1:4173/mock-google/drive/v3', upload: 'http://127.0.0.1:4173/mock-google/upload/drive/v3' } : DRIVE_ENDPOINTS),
  auth: google,
  audit: (entry) => audit.append(entry),
  onChange: (a) => {
    void researchRepo.getProject(a.projectId).then((project) => project && hub.emit({ type: 'research', project }));
  },
});
void reportPublisher.recover().catch((e: unknown) => log.error('publication recovery failed', { error: String(e) }));

/* ---------------- Continuous research loop (Milestone 7) ---------------- */

const driveEndpoints = E2E ? { drive: 'http://127.0.0.1:4173/mock-google/drive/v3', upload: 'http://127.0.0.1:4173/mock-google/upload/drive/v3' } : DRIVE_ENDPOINTS;
const loopRepo = new IndexedDbLoopRepository(getDb);
/** Expanded orchestration project registry (#28): local IndexedDB only (#44). */
const registryStore = new IndexedDbRegistryStore(getDb);
/** Coordinator rollover (#31): shared by the engine (dispatch freeze) and session tabs (coordinator tab held). */
const rolloverIntents = new IndexedDbRolloverStore(getDb);
const rolloverManager = new RolloverManager({ intents: rolloverIntents, registry: registryStore, now: () => Date.now() });
/** Versioned master prompts (#30): one library for the engine's briefings, the rollover handoff and the side-panel editor. */
const promptLibrary = new PromptLibrary(new IndexedDbPromptStore(getDb));
let loopTimer: ReturnType<typeof setTimeout> | undefined;
let stopKeepAlive: (() => void) | undefined;
const loopChat = new BrowserChatDriver({ tabs, navigation, content, getDomainPolicy: async () => (await settings.get()).domainPolicy });
/**
 * Optional tab grouping: chrome.tabs.group needs no extra permission. A group
 * title needs chrome.tabGroups ("tabGroups" permission), which this extension
 * does not request, so groups stay untitled unless that API is present.
 */
const tabGroupsApi = (chrome as { tabGroups?: typeof chrome.tabGroups }).tabGroups;
const tabGroups: TabGroupsPort | undefined =
  typeof chrome.tabs.group === 'function'
    ? {
        group: (tabIds, groupId) => chrome.tabs.group({ tabIds: tabIds as [number, ...number[]], ...(groupId !== undefined && { groupId }) }),
        ...(tabGroupsApi && { title: async (groupId: number, title: string) => void (await tabGroupsApi.update(groupId, { title: title.slice(0, 40) })) }),
      }
    : undefined;
/** Session tabs (#66): navigation only, local-only associations and preferences. */
const sessionTabs = new SessionTabService({
  tabs,
  waitForLoad: (tabId, ms) => navigation.waitForLoad(tabId, ms),
  isAllowed: async (url) => checkDomain(url, (await settings.get()).domainPolicy).allowed,
  // Read-only check for a sign-in page or CAPTCHA; never types or clicks.
  inspect: (tabId, platform) => loopChat.inspect(tabId, platform),
  ...(tabGroups && { groups: tabGroups }),
  store: chrome.storage.local,
  // Linked loops read their researcher pool (active coordinator generation, every researcher) from the registry on every plan.
  listProjects: async () => sessionTabProjectsFor(await loopRepo.listProjects(), { registry: registryStore, rollover: rolloverManager }),
});
const loopEngine: ResearchLoopEngine = new ResearchLoopEngine({
  repo: loopRepo,
  // E2E builds poll the local mock chat pages faster; production keeps the defaults.
  ...(E2E && { timing: { replyQuietMs: 1_000, pollIntervalMs: 500, verifyIntervalMs: 1_000, verifyMaxIntervalMs: 3_000 } }),
  chat: loopChat,
  sessionTabs: { afterSave: (id, choice) => sessionTabs.afterSave(id, choice), reconcile: () => sessionTabs.reconcile() },
  // Read-only Drive access: metadata to find and check documents, text only if content checks are on.
  verifier: new DrivePublicationVerifier(new DriveClient(google, undefined, driveEndpoints, { scopes: [SCOPES.driveMetadata] }), new DriveClient(google, undefined, driveEndpoints, { scopes: [SCOPES.driveReadonly] })),
  // Researcher pools, only for loops the owner links to a registry project. Drive and the register are read-only here.
  orchestration: {
    registry: registryStore,
    scheduler: { store: new IndexedDbSchedulerStateStore(getDb) },
    leases: new IndexedDbLeaseStore(getDb),
    drive: new DriveClient(google, undefined, driveEndpoints, { scopes: [SCOPES.driveReadonly] }),
    sheets,
    rollover: rolloverManager,
    prompts: promptLibrary,
    // One holder for this extension: the fencing token, persisted with each assignment, is what survives worker restarts.
    holder: 'research-loop-engine',
  },
  emit: (project) => {
    hub.emit({ type: 'loop', project });
    void updateLoopBadge();
  },
  notify: () => void updateLoopBadge(),
  audit: (e) =>
    audit.append({
      timestamp: Date.now(),
      executionId: `loop_${e.projectId}`,
      initiator: 'workflow',
      actionType: 'chatMessage',
      // The message text is not recorded, only its length.
      action: { projectId: e.projectId, session: e.session, kind: e.kind, chars: e.chars },
      origin: new URL(e.url).origin,
      risk: 'sensitive',
      outcome: e.outcome,
      // #44: the audit trail records which kind of conversation, never its private link.
      targetSummary: `${e.session} conversation ${redactPrivate(e.url)}`,
    }),
  schedule: (ms) => {
    clearTimeout(loopTimer);
    loopTimer = setTimeout(() => void loopEngine.tick(), ms);
  },
});
/** Keeps the worker alive while a loop runs, and shows "!" on the toolbar icon when a loop needs the user. */
async function updateLoopBadge(): Promise<void> {
  const loops = await loopRepo.listProjects().catch(() => []);
  const running = loops.some((p) => p.status === 'running');
  if (running && !stopKeepAlive) stopKeepAlive = startKeepAlive();
  if (!running && stopKeepAlive) {
    stopKeepAlive();
    stopKeepAlive = undefined;
  }
  const attention = loops.some((p) => p.status === 'awaiting_user' || (p.status === 'paused' && !!p.blockedReason));
  await chrome.action.setBadgeText({ text: attention ? '!' : '' }).catch(() => undefined);
}
// Long research outlives the worker: an alarm wakes it every minute to continue running loops.
chrome.alarms?.create('bia-research-loop', { periodInMinutes: 1 });
chrome.alarms?.onAlarm.addListener((a) => {
  if (a.name === 'bia-research-loop') void loopEngine.tick().then(updateLoopBadge);
});
/** Owner-initiated coordinator rollover of linked loops (#31): the owner creates the new conversation; nothing is automated against ChatGPT. */
const loopRollover = new LoopRollover({ engine: loopEngine, repo: loopRepo, registry: registryStore, manager: rolloverManager, intents: rolloverIntents, prompts: promptLibrary });
// A rollover interrupted by a restart is reconciled (and a committed one adopted) before any loop continues.
void loopRollover
  .recover()
  .catch((e: unknown) => log.error('coordinator rollover recovery failed', { error: String(e) }))
  .then(() => loopEngine.recover())
  .then(updateLoopBadge)
  .catch((e: unknown) => log.error('research loop recovery failed', { error: String(e) }));
const localTables = new IndexedDbLocalTables(getDb);
const jobs = new TableJobRunner({
  repo: new IndexedDbJobRepository(getDb),
  openSource: async (ref) => {
    if (ref.kind === 'sheets') return new GoogleSheetTable(sheets, ref);
    const t = await localTables.get(ref.tableId);
    if (!t) throw new AgentError('NOT_FOUND', `Local table "${ref.name}" no longer exists.`);
    return new LocalTable(localTables, t);
  },
  tasks: orchestrator,
  executeAction: (action) => controller.executeAction(action, { initiator: 'workflow' }),
  getSettings: () => settings.get(),
  audit: (entry) => audit.append(entry),
  emit: (job) => hub.emit({ type: 'job', job }),
});
orchestrator.onUpdate((task) => jobs.onTaskUpdate(task));
void jobs.recover().catch((e: unknown) => log.error('job recovery failed', { error: String(e) }));

approvals.onChange((e) => {
  if (e.type === 'requested') hub.emit({ type: 'approvalRequested', approval: e.approval });
  else hub.emit({ type: 'approvalResolved', id: e.id, approved: e.approved });
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((e: unknown) => log.warn('setPanelBehavior failed', { error: String(e) }));
});

chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === 'local') settings.invalidate();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void tabs.forget(tabId);
  void sessionTabs.onTabRemoved(tabId).catch(() => undefined);
  controller.frames.forgetTab(tabId);
  frameAccess.forget(tabId);
});

// A session tab that leaves its conversation (sign-in, another chat) is marked as needing attention.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url) void sessionTabs.onTabNavigated(tabId, info.url).catch(() => undefined);
});
// After a browser restart: adopt tabs Chrome restored; reopen missing ones only if the owner enabled it.
// The delay lets Chrome finish restoring its own tabs first, so they are adopted rather than duplicated.
chrome.runtime.onStartup.addListener(() => {
  setTimeout(() => void sessionTabs.restore().catch((e: unknown) => log.warn('session tab restore failed', { error: String(e) })), 5_000);
});
void sessionTabs.reconcile().catch(() => undefined);

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== EVENT_PORT_NAME) return;
  hub.attach(port);
  // Heartbeat messages from the panel keep the worker alive during long actions.
  port.onMessage.addListener(() => undefined);
});

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  // Only accept requests from our own extension pages (side panel), never from content scripts,
  // which run inside web pages and could be influenced by them.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return undefined;
  const req = msg as UiRequest & { channel?: string };
  if (!req || typeof req.type !== 'string' || req.channel === 'bia') return undefined;
  routeRequest(req, { frameAccess, looks, controller, tabs, approvals, audit, settings, hub, orchestrator, providers, data: { google, sheets, tables: localTables, jobs }, research: { sessions: researchSessions, projects: researchProjects, orchestrator: researchOrchestrator, publisher: reportPublisher, sourceVerifier, makeProvider: (c, k) => new OpenAICompatibleProvider(c, k) }, loop: { engine: loopEngine, google, sessionTabs }, orchestration: { registry: registryStore, loops: loopRepo, prompts: promptLibrary, rollover: loopRollover }, workflows: { definitions: workflowDefinitions, runner: workflowRunner, activeTabId: async () => (await tabs.getActive().catch(() => undefined))?.id, getTask: (id) => orchestrator.get(id) }, crm: { service: crm, sheets }, memory: { store: memoryStore } }).then(sendResponse);
  return true;
});

log.info('service worker started');
