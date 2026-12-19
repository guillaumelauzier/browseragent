import type { BrowserAction, ClickAtAction, ElementTarget, PageAction, WaitCondition } from './actions';
import type { ActionError, ActionResult, PageChangeSummary, PageSnapshot, ResolvedElement, TabInfo, Verification } from './results';
import type { Settings, SettingsPatch } from './settings';
import type { RiskLevel } from '../../security/policy/types';
import type { ProviderConfigView, TaskRecord } from '../../agent/types';
import type { ProviderConfigPatch } from '../../agent/providers/ProviderStore';
import type { ProviderTestResult } from '../../agent/providers/providerFactory';
import type { GoogleAuthStatus } from '../../integrations/google-sheets/GoogleAuth';
import type { DriveFile, SpreadsheetInfo } from '../../integrations/google-sheets/SheetsClient';
import type { LocalTableRecord, TableSourceRef } from '../../integrations/table/types';
import type { JobConfig, JobPreview, JobRecord, SourceInspection } from '../../jobs/types';
import type { PreviewResult, ProjectDraft } from '../../research/orchestration/configDraft';
import type { RegistryProject } from '../../research/orchestration/registry';
import type { LoopRolloverView } from '../../research/loop/coordinatorRollover';
import type { PromptActivation, PromptCreateResult, PromptLibraryView } from '../../research/orchestration/promptLibrary';
import type { LoopAgent, LoopCommand, LoopCommandAck, LoopConfigInput, LoopProject, LoopProjectView, LoopSessionKey } from '../../research/loop/types';
import type { OpenSessionsPlan, SessionTabPreferences, SessionTabScope } from '../../research/loop/SessionTabPlan';
import type { AuthorizedStartGate, SessionTabRow } from '../../research/loop/sessionTabs';
import type { PublicationFolder, PublicationFormat, PublishPreview, ResearchArtifact, ResearchAssignment, ResearchBudget, ResearchProject, ResearchProjectView, ResearchProjectInput, ResearchSessionInput, ResearchSessionPatch, ResearchSessionView, SourceVerificationState } from '../../research/types';
import type { ProjectSources } from '../../research/ResearchProjects';
import type { SourceCheckRun } from '../../research/SourceVerifier';
import type { ShownLook } from '../../vision/LookStore';
import type { WorkflowDefinition, WorkflowRun } from '../../workflows/types';
import type { WorkflowSummary } from '../../workflows/WorkflowDefinitionRepository';
import type { RunView, WorkflowRunner } from '../../workflows/WorkflowRunner';
import type { UncertainDecision } from '../../workflows/checkpoints';
import type { WorkflowDraft } from '../../workflows/authoring';
import type { CaptureInput, FieldError } from '../../crm/capture';
import type { IcpTaxonomy } from '../../crm/icp';
import type { FieldApproval } from '../../crm/plan';
import type { QueueImportIssue } from '../../crm/reviewQueue';
import type { CrmSchema } from '../../crm/schema';
import type { CrmView, ReviewAction } from '../../crm/service';
import type { SyncJob } from '../../crm/sync';
import type { MemoryRequest, MemoryResponseMap } from './memoryMessages';

export type LocalTableSummary = Pick<LocalTableRecord, 'id' | 'name' | 'createdAt' | 'updatedAt'> & { rows: number; columns: number };

export type Envelope<T> = { ok: true; data: T } | { ok: false; error: ActionError };

/* ------------------------------------------------------------------ */
/* Side panel → background                                             */
/* ------------------------------------------------------------------ */

export type Initiator = 'user' | 'agent' | 'workflow';

export type UiRequest =
  | { type: 'executeAction'; action: BrowserAction; initiator: Initiator }
  | { type: 'getActiveTab' }
  | { type: 'getSettings' }
  | { type: 'updateSettings'; patch: SettingsPatch }
  | { type: 'resolveApproval'; id: string; approved: boolean }
  | { type: 'getPendingApprovals' }
  | { type: 'getAuditLog'; limit?: number }
  | { type: 'clearAuditLog' }
  | { type: 'getTimeline' }
  /** Permission patterns of embedded frames on the tab that could not be read for lack of access (phase 4.3). */
  | { type: 'getFrameAccess'; tabId: number }
  | { type: 'startTask'; instruction: string; tabId?: number }
  | { type: 'approvePlan'; id: string; approved: boolean }
  | { type: 'pauseTask'; id: string }
  | { type: 'resumeTask'; id: string }
  | { type: 'stopTask'; id: string }
  | { type: 'answerTask'; id: string; text: string }
  /** Delegation (M10 gate 4): the tree a task belongs to (null when it does not delegate). */
  | { type: 'delegationView'; id: string }
  /** Delegation (M10 gate 4): the user's decision on an uncertain delegation command of the task's tree. */
  | { type: 'delegationResolveUncertain'; id: string; seq: number; decision: 'continue' | 'stop' }
  | { type: 'listTasks'; limit?: number }
  | { type: 'getTask'; id: string }
  | { type: 'deleteTask'; id: string }
  /** The screenshot last shown to the model for a task (memory only; null when none is kept). */
  | { type: 'getLastLook'; taskId: string }
  | { type: 'getProvider' }
  | { type: 'updateProvider'; patch: ProviderConfigPatch }
  | { type: 'testProvider' }
  | { type: 'googleStatus' }
  | { type: 'googleSetClientId'; clientId: string }
  | { type: 'googleConnect'; browse?: boolean }
  | { type: 'googleDisconnect' }
  | { type: 'sheetsOpen'; url: string }
  | { type: 'sheetsList'; query?: string }
  | { type: 'tablesList' }
  | { type: 'tableImport'; name: string; text: string }
  | { type: 'tableExport'; id: string }
  | { type: 'tableDelete'; id: string }
  | { type: 'sourceInspect'; source: TableSourceRef }
  | { type: 'jobPreview'; config: JobConfig }
  | { type: 'jobCreate'; config: JobConfig }
  | { type: 'jobApprovePlan'; id: string; approved: boolean }
  | { type: 'jobPause'; id: string }
  | { type: 'jobResume'; id: string }
  | { type: 'jobStop'; id: string }
  | { type: 'jobManual'; id: string; values?: Record<string, string>; skip?: boolean }
  | { type: 'jobRemap'; id: string; remap: Record<string, number> }
  | { type: 'jobsList'; limit?: number }
  | { type: 'jobDelete'; id: string }
  | { type: 'researchSessionsList' }
  | { type: 'researchSessionCreate'; input: ResearchSessionInput }
  | { type: 'researchSessionUpdate'; id: string; patch: ResearchSessionPatch }
  | { type: 'researchSessionDelete'; id: string }
  | { type: 'researchSessionTest'; id: string }
  | { type: 'researchProjectsList'; limit?: number }
  | { type: 'researchProjectCreate'; input: ResearchProjectInput }
  | { type: 'researchProjectGet'; id: string }
  | { type: 'researchReportBuild'; projectId: string }
  | { type: 'researchPublishPrepare'; artifactId: string }
  | { type: 'researchPublishConfirm'; prepareId: string; format: PublicationFormat; folder: PublicationFolder }
  | { type: 'researchPublishCheck'; artifactId: string; key: string }
  | { type: 'researchPublishRetry'; artifactId: string; key: string }
  | { type: 'researchProjectDelete'; id: string }
  | { type: 'researchProjectStart'; id: string }
  | { type: 'researchProjectStop'; id: string }
  | { type: 'researchProjectPause'; id: string }
  | { type: 'researchProjectResume'; id: string }
  | { type: 'researchProjectSetBudget'; id: string; budget: ResearchBudget }
  /** Changes the round deadline of an existing project (#6); null clears it. */
  | { type: 'researchProjectSetRoundDeadline'; id: string; roundDeadlineMs: number | null }
  | { type: 'researchRunApprove'; projectId: string; runId: string; skip?: string[]; edits?: Record<string, string> }
  | { type: 'researchCoordinatorRetry'; projectId: string }
  | { type: 'researchAssignmentResend'; id: string; confirmDuplicate?: boolean }
  | { type: 'researchAssignmentSubmit'; id: string; text: string }
  | { type: 'researchAssignmentSkip'; id: string }
  | { type: 'researchAssignmentCancel'; id: string }
  | { type: 'researchAssignmentRelayText'; id: string }
  | { type: 'researchProjectsSearch'; query?: string; includeArchived?: boolean; limit?: number }
  | { type: 'researchProjectArchive'; id: string; archived: boolean }
  | { type: 'researchSourcesList'; projectId: string }
  | { type: 'researchSourceVerify'; projectId: string; evidenceId: string; state: SourceVerificationState; note?: string }
  | { type: 'researchSourcesCheck'; projectId: string }
  | { type: 'researchSourcesCheckStatus'; projectId: string }
  | { type: 'researchSourcesCheckCancel'; projectId: string }
  /* Workflows (Milestone 5) */
  | { type: 'wfList' }
  | { type: 'wfGet'; workflowId: string; version?: number }
  | { type: 'wfPublish'; definition: unknown }
  | { type: 'wfRuns' }
  | { type: 'wfRunStart'; workflowId: string; version?: number; inputs: Record<string, unknown>; tabId?: number }
  | { type: 'wfRunGet'; runId: string }
  | { type: 'wfRunPause'; runId: string }
  | { type: 'wfRunResume'; runId: string }
  | { type: 'wfRunStop'; runId: string }
  | { type: 'wfRunContinue'; runId: string }
  | { type: 'wfRunResolve'; runId: string; decision: UncertainDecision }
  | { type: 'wfRunDelete'; runId: string }
  | { type: 'wfRunExport'; runId: string }
  /** A draft definition from a finished agent task (M5 phase 5.3); never published by this request. */
  | { type: 'wfDraftFromTask'; taskId: string }
  | { type: 'loopList' }
  | { type: 'loopCreate'; input: LoopConfigInput }
  | { type: 'loopUpdate'; id: string; input: LoopConfigInput }
  | { type: 'loopGet'; id: string }
  | { type: 'loopDelete'; id: string }
  | { type: 'loopInitialize'; id: string; reinitialize?: boolean }
  | { type: 'loopConfirmConfig'; id: string; accept: boolean }
  | { type: 'loopStart'; id: string }
  | { type: 'loopPause'; id: string }
  | { type: 'loopResume'; id: string }
  | { type: 'loopStop'; id: string }
  | { type: 'loopRequestNext'; id: string }
  /** Opt-in researcher pool: link the loop to a registry project, or unlink it with null. */
  | { type: 'loopLinkRegistry'; id: string; registryProjectId: string | null }
  | { type: 'loopRetryCoordinator'; id: string; confirmDuplicate?: boolean }
  | { type: 'loopRetryAgent'; id: string; agent: LoopAgent; confirmDuplicate?: boolean }
  | { type: 'loopResolveUncertain'; turnId: string; sent: boolean }
  | { type: 'loopRequestPublication'; assignmentId: string }
  | { type: 'loopVerifyDrive'; id: string }
  | { type: 'loopAttest'; assignmentId: string; url: string }
  | { type: 'loopOpenSession'; id: string; session: LoopSessionKey }
  | { type: 'loopDriveStatus' }
  | { type: 'loopDriveConnect'; content?: boolean }
  | { type: 'loopCommand'; command: LoopCommand }
  | { type: 'loopEmergencyStop' }
  // CRM enrichment (#70). LinkedIn stays manual-only: no request here touches a page.
  | { type: 'crmView' }
  | { type: 'crmConfigure'; sheet?: { url: string; sheetId: number }; schema?: CrmSchema; retentionDays?: number; taxonomy?: IcpTaxonomy; batchRows?: number }
  | { type: 'crmImport' }
  | { type: 'crmReview'; contactId: string; action: ReviewAction }
  | { type: 'crmCapture'; input: CaptureInput }
  | { type: 'crmPreview' }
  | { type: 'crmApprove'; jobId: string; approvals: FieldApproval[]; formatting: boolean; append?: string[] }
  | { type: 'crmCreateWorksheet'; title: string; url?: string }
  | { type: 'crmPause'; jobId: string }
  | { type: 'crmResume'; jobId: string }
  | { type: 'crmReconcile'; jobId: string }
  | { type: 'crmCancel'; jobId: string }
  | { type: 'crmDeleteContact'; contactId: string }
  | { type: 'crmPurge' }
  | { type: 'crmWipe' }
  | { type: 'crmExport' }
  | { type: 'loopTabsPrefs' }
  | { type: 'loopTabsSetPrefs'; prefs: Partial<SessionTabPreferences> }
  | { type: 'loopTabsPreview'; scope: SessionTabScope; forceNewTab?: boolean; includeDisabled?: boolean }
  | { type: 'loopTabsOpen'; scope: SessionTabScope; forceNewTab?: boolean; includeDisabled?: boolean; confirmed?: boolean }
  | { type: 'loopTabsClose'; projectId: string; sessionId?: string }
  | { type: 'loopTabsStatus'; projectId: string }
  /* Expanded orchestration: project registry and editor (#28, #29). */
  | { type: 'orchList' }
  | { type: 'orchPreview'; draft: ProjectDraft }
  | { type: 'orchSave'; draft: ProjectDraft; confirmDestructive?: boolean }
  | { type: 'orchMigrateLegacy'; loopId: string }
  /* Coordinator rollover of a linked loop (#31): owner-initiated; the owner creates the new conversation and pastes its link. */
  | { type: 'orchRolloverStatus'; loopId: string }
  | { type: 'orchRolloverStart'; loopId: string }
  | { type: 'orchRolloverCapture'; loopId: string; url: string }
  | { type: 'orchRolloverConfirm'; loopId: string; reply: string }
  | { type: 'orchRolloverCancel'; loopId: string }
  /* Versioned master prompt library (#30). `scope` is "global" or "project:<id>". */
  | { type: 'orchPromptList'; projectId?: string }
  | { type: 'orchPromptValidate'; template: string }
  | { type: 'orchPromptCreate'; scope: string; template: string; note?: string }
  | { type: 'orchPromptActivate'; scope: string; versionId: string }
  | { type: 'orchPromptRollback'; scope: string }
  // Project memory (M9, #10).
  | MemoryRequest;

export interface UiResponseMap extends MemoryResponseMap {
  executeAction: ActionResult;
  getActiveTab: TabInfo | null;
  getSettings: Settings;
  updateSettings: Settings;
  resolveApproval: boolean;
  getPendingApprovals: ApprovalRequest[];
  getAuditLog: AuditEntry[];
  clearAuditLog: true;
  getTimeline: TimelineEntry[];
  getFrameAccess: string[];
  startTask: TaskRecord;
  approvePlan: TaskRecord;
  pauseTask: TaskRecord;
  resumeTask: TaskRecord;
  stopTask: TaskRecord;
  answerTask: TaskRecord;
  delegationView: unknown;
  delegationResolveUncertain: TaskRecord;
  listTasks: TaskRecord[];
  getTask: TaskRecord;
  deleteTask: true;
  getLastLook: ShownLook | null;
  getProvider: ProviderConfigView;
  updateProvider: ProviderConfigView;
  testProvider: ProviderTestResult;
  googleStatus: GoogleAuthStatus;
  googleSetClientId: GoogleAuthStatus;
  googleConnect: GoogleAuthStatus;
  googleDisconnect: GoogleAuthStatus;
  sheetsOpen: SpreadsheetInfo;
  sheetsList: DriveFile[];
  tablesList: LocalTableSummary[];
  tableImport: LocalTableSummary;
  tableExport: { name: string; csv: string };
  tableDelete: true;
  sourceInspect: SourceInspection;
  jobPreview: JobPreview;
  jobCreate: JobRecord;
  jobApprovePlan: JobRecord;
  jobPause: JobRecord;
  jobResume: JobRecord;
  jobStop: JobRecord;
  jobManual: JobRecord;
  jobRemap: JobRecord;
  jobsList: JobRecord[];
  jobDelete: true;
  researchSessionsList: ResearchSessionView[];
  researchSessionCreate: ResearchSessionView;
  researchSessionUpdate: ResearchSessionView;
  researchSessionDelete: true;
  researchSessionTest: ResearchSessionView;
  researchProjectsList: ResearchProject[];
  researchProjectCreate: ResearchProject;
  researchProjectGet: ResearchProjectView;
  researchReportBuild: { markdown: string };
  researchPublishPrepare: PublishPreview;
  researchPublishConfirm: ResearchArtifact;
  researchPublishCheck: ResearchArtifact;
  researchPublishRetry: ResearchArtifact;
  researchProjectDelete: true;
  researchProjectStart: ResearchProject;
  researchProjectStop: ResearchProject;
  researchProjectPause: ResearchProject;
  researchProjectResume: ResearchProject;
  researchProjectSetBudget: ResearchProject;
  researchProjectSetRoundDeadline: ResearchProject;
  researchRunApprove: ResearchProject;
  researchCoordinatorRetry: ResearchProject;
  researchAssignmentResend: ResearchAssignment;
  researchAssignmentSubmit: ResearchAssignment;
  researchAssignmentSkip: ResearchAssignment;
  researchAssignmentCancel: boolean;
  researchAssignmentRelayText: { text: string; openUrl?: string; firstMessage: boolean; recapped?: number };
  researchProjectsSearch: ResearchProject[];
  researchProjectArchive: ResearchProject;
  researchSourcesList: ProjectSources;
  researchSourceVerify: ProjectSources;
  researchSourcesCheck: SourceCheckRun;
  researchSourcesCheckStatus: SourceCheckRun | null;
  researchSourcesCheckCancel: SourceCheckRun | null;
  wfList: WorkflowSummary[];
  wfGet: WorkflowDefinition;
  wfPublish: { workflowId: string; version: number; unchanged: boolean };
  wfRuns: WorkflowRun[];
  wfRunStart: WorkflowRun;
  wfRunGet: RunView;
  wfRunPause: WorkflowRun;
  wfRunResume: WorkflowRun;
  wfRunStop: WorkflowRun;
  wfRunContinue: WorkflowRun;
  wfRunResolve: WorkflowRun;
  wfRunDelete: true;
  wfRunExport: Awaited<ReturnType<WorkflowRunner['export']>>;
  wfDraftFromTask: WorkflowDraft;
  loopList: LoopProject[];
  loopCreate: LoopProject;
  loopUpdate: LoopProject;
  loopGet: LoopProjectView;
  loopDelete: true;
  loopInitialize: LoopProject;
  loopConfirmConfig: LoopProject;
  loopStart: LoopProject;
  loopPause: LoopProject;
  loopResume: LoopProject;
  loopStop: LoopProject;
  loopRequestNext: LoopProject;
  loopLinkRegistry: LoopProject;
  loopRetryCoordinator: LoopProject;
  loopRetryAgent: LoopProject;
  loopResolveUncertain: LoopProject;
  loopRequestPublication: LoopProject;
  loopVerifyDrive: LoopProject;
  loopAttest: LoopProject;
  loopOpenSession: true;
  loopDriveStatus: LoopDriveStatus;
  loopDriveConnect: LoopDriveStatus;
  loopCommand: LoopCommandAck;
  loopEmergencyStop: { stopped: string[]; failed: { id: string; error: string }[] };
  orchList: RegistryProject[];
  orchPreview: PreviewResult;
  orchSave: RegistryProject;
  orchMigrateLegacy: RegistryProject;
  orchRolloverStatus: LoopRolloverView;
  orchRolloverStart: LoopRolloverView;
  orchRolloverCapture: LoopRolloverView;
  orchRolloverConfirm: LoopRolloverView;
  orchRolloverCancel: LoopRolloverView;
  orchPromptList: PromptLibraryView;
  orchPromptValidate: string[];
  orchPromptCreate: PromptCreateResult;
  orchPromptActivate: PromptActivation;
  orchPromptRollback: PromptActivation;
  crmView: CrmView;
  crmConfigure: CrmView;
  crmImport: { view: CrmView; added: number; kept: number; issues: QueueImportIssue[] };
  crmReview: CrmView;
  crmCapture: { ok: true; view: CrmView } | { ok: false; errors: FieldError[] };
  crmPreview: SyncJob;
  crmApprove: SyncJob;
  crmCreateWorksheet: CrmView;
  crmPause: SyncJob;
  crmResume: SyncJob;
  crmReconcile: SyncJob;
  crmCancel: SyncJob;
  crmDeleteContact: CrmView;
  crmPurge: { purged: number; view: CrmView };
  crmWipe: CrmView;
  crmExport: { name: string; csv: string };
  loopTabsPrefs: SessionTabPreferences;
  loopTabsSetPrefs: SessionTabPreferences;
  loopTabsPreview: SessionTabPreview;
  loopTabsOpen: SessionTabOpenView;
  loopTabsClose: { closed: number; kept: number };
  loopTabsStatus: { rows: SessionTabRow[]; prefs: SessionTabPreferences; gate: AuthorizedStartGate };
}

/** A session tab plan as the UI sees it: roles, providers and references, never the conversation URLs. */
export type SessionTabPreview = Omit<OpenSessionsPlan, 'actions'>;
export interface SessionTabOpenView {
  plan: SessionTabPreview;
  executed: boolean;
  opened: number;
  reused: number;
  needsAttention: number;
  failed: number;
  warning?: string;
}

/** Google Drive access for research-loop verification. */
export interface LoopDriveStatus {
  configured: boolean;
  /** Can read file metadata (drive.metadata.readonly). */
  metadata: boolean;
  /** Can read document text (drive.readonly), for content checks. */
  content: boolean;
}

export type UiResponse<R extends UiRequest> = UiResponseMap[R['type']];

/* ------------------------------------------------------------------ */
/* Background → side panel (event port)                                */
/* ------------------------------------------------------------------ */

export const EVENT_PORT_NAME = 'bia-events';

export interface ApprovalRequest {
  id: string;
  createdAt: number;
  expiresAt: number;
  action: BrowserAction;
  /** Human-readable summary, e.g. 'Click button "Delete account" on example.com'. */
  summary: string;
  reasons: string[];
  origin?: string;
  target?: ResolvedElement;
  /** Point clicks: a zoomed crop of the page with a crosshair where the click lands. Shown locally only. */
  preview?: string;
}

export type TimelinePhase = 'started' | 'awaiting_approval' | 'completed' | 'failed' | 'blocked';

export interface TimelineEntry {
  id: string;
  /** Correlates entries of the same action execution. */
  executionId: string;
  timestamp: number;
  phase: TimelinePhase;
  summary: string;
  initiator: Initiator;
  risk?: RiskLevel;
  result?: ActionResult;
}

export type BackgroundEvent =
  | { type: 'timeline'; entry: TimelineEntry }
  | { type: 'approvalRequested'; approval: ApprovalRequest }
  | { type: 'approvalResolved'; id: string; approved: boolean }
  | { type: 'settingsChanged'; settings: Settings }
  | { type: 'task'; task: TaskRecord }
  | { type: 'job'; job: JobRecord }
  | { type: 'research'; project: ResearchProject }
  | { type: 'frameAccess'; tabId: number; patterns: string[] }
  | { type: 'workflowRun'; run: WorkflowRun }

  | { type: 'loop'; project: LoopProject };

/* ------------------------------------------------------------------ */
/* Audit                                                               */
/* ------------------------------------------------------------------ */

export interface AuditEntry {
  id?: number;
  timestamp: number;
  executionId: string;
  initiator: Initiator;
  actionType: BrowserAction['type'] | 'tableWrite' | 'publish' | 'chatMessage' | 'delegation';
  /** Redacted action (typed text replaced by its length). */
  action: Record<string, unknown>;
  origin?: string;
  risk: RiskLevel;
  outcome: 'success' | 'failure' | 'blocked' | 'rejected';
  verification?: Verification['status'];
  errorCode?: string;
  targetSummary?: string;
}

/* ------------------------------------------------------------------ */
/* Background → content script                                         */
/* ------------------------------------------------------------------ */

export interface SnapshotOptions { viewportOnly?: boolean; maxElements?: number }

export interface PerformResult {
  target?: ResolvedElement;
  result?: unknown;
  verification: Verification;
  changes?: PageChangeSummary;
}

export interface PageInfo { url: string; title: string; readyState: DocumentReadyState; documentId: string }

export type ContentRequest =
  | { channel: 'bia'; type: 'ping' }
  | { channel: 'bia'; type: 'pageInfo' }
  /** Embedded frames: tokens this document received from its parent's content script. */
  | { channel: 'bia'; type: 'frameTokens' }
  | { channel: 'bia'; type: 'snapshot'; options: SnapshotOptions }
  | { channel: 'bia'; type: 'resolve'; target: ElementTarget }
  /** What is at a viewport point (read-only); refuses if the view changed since `expect`. */
  | { channel: 'bia'; type: 'hitTest'; x: number; y: number; expect: ClickAtAction['expect'] }
  | { channel: 'bia'; type: 'perform'; action: PageAction; timeoutMs: number }
  | { channel: 'bia'; type: 'extractText'; target?: ElementTarget; maxLength?: number }
  | { channel: 'bia'; type: 'waitFor'; condition: WaitCondition; timeoutMs: number }
  | { channel: 'bia'; type: 'chatInspect'; platform: ChatPlatformId }
  | { channel: 'bia'; type: 'chatInsert'; platform: ChatPlatformId; text: string }
  | { channel: 'bia'; type: 'chatSubmit'; platform: ChatPlatformId; expected: string };

/* Research loop chat pages (Milestone 7). */
export type ChatPlatformId = 'chatgpt' | 'perplexity' | 'gemini';

export interface ChatInspection {
  url: string;
  title: string;
  composer: { found: boolean; length: number };
  /** A Send button is present and enabled. */
  canSend: boolean;
  /** A reply is being written (a Stop button is shown). */
  generating: boolean;
  userCount: number;
  assistantCount: number;
  /** The last user message, whitespace-collapsed, at most 500 characters. */
  lastUserText: string;
  /** Extension markers (bia-…) found in the user's messages. */
  markers: string[];
  /** The full text of the last reply (untrusted). */
  lastAssistantText: string;
  /** Time since the page last changed. */
  quietMs: number;
  blocker?: { kind: 'login' | 'captcha' | 'error' | 'rate_limit'; message: string };
  /**
   * Deep-research status when the page shows one (#33, #34): a research plan
   * waiting for the user's approval, research running, or a finished report.
   * Absent on pages without deep-research markup. The extension never
   * approves a plan itself.
   */
  research?: { state: 'plan' | 'running' | 'done'; text: string };
}

export interface ChatInsertResult {
  verified: boolean;
  method: 'insertText' | 'paste';
  length: number;
  expected: number;
}

export interface ChatSubmitResult {
  sent: 'verified' | 'unclear';
  evidence: string[];
  userCount: number;
}

export interface ContentResponseMap {
  ping: PageInfo;
  pageInfo: PageInfo;
  frameTokens: string[];
  snapshot: PageSnapshot;
  resolve: ResolvedElement;
  hitTest: ResolvedElement;
  perform: PerformResult;
  extractText: { text: string; truncated: boolean };
  waitFor: { satisfied: true; elapsedMs: number };
  chatInspect: ChatInspection;
  chatInsert: ChatInsertResult;
  chatSubmit: ChatSubmitResult;
}

/** Distributive helper so callers can omit `channel`. */
export type ContentRequestBody = ContentRequest extends infer R ? (R extends ContentRequest ? Omit<R, 'channel'> : never) : never;
