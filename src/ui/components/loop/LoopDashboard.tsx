import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { PLATFORM_ORIGINS } from '../../../research/loop/identity';
import { ASSIGNMENT_STATUS_LABEL, LOOP_AGENTS, SESSION_LABEL, type AssignmentStatus, type ChatTurn, type LoopAgent, type LoopAssignment, type LoopProjectView, type LoopSessionKey } from '../../../research/loop/types';
import { GOOGLE_API_ORIGINS } from '../../../integrations/google-sheets/GoogleAuth';
import type { LoopDriveStatus, UiRequest } from '../../../shared/types/messages';
import { request } from '../../api/client';
import { useBackground } from '../../hooks/useBackground';
import { Badge, Button, Card, Input, type Tone } from '../primitives';
import { PROJECT_LABEL, PROJECT_TONE, errText } from '../research/labels';
import { OpsPanel } from './OpsPanel';
import { CoordinatorRolloverCard } from './CoordinatorRolloverCard';
import { PoolLinkCard } from './PoolLinkCard';
import { SessionTabsPanel } from './SessionTabsPanel';

const E2E = import.meta.env.MODE === 'e2e';

const STATUS_TONE: Record<AssignmentStatus, Tone> = {
  pending: 'neutral',
  prompt_prepared: 'neutral',
  prompt_submitted: 'accent',
  research_in_progress: 'accent',
  waiting_for_publication: 'accent',
  publication_reported: 'accent',
  publication_verified: 'success',
  completed: 'success',
  failed: 'danger',
  timed_out: 'warning',
  auth_required: 'warning',
  manual_intervention: 'warning',
};

const time = (t?: number) => (t ? new Date(t).toLocaleTimeString() : '—');
const pad = (n?: number) => (n === undefined ? '—' : String(n).padStart(2, '0'));

/** Only Google Docs/Drive links become clickable; anything else a model wrote stays text. */
function DriveLink({ url, children }: { url?: string; children?: ReactNode }) {
  let ok = false;
  try {
    const u = new URL(url ?? '');
    ok = u.protocol === 'https:' && (u.hostname === 'docs.google.com' || u.hostname === 'drive.google.com');
  } catch {
    ok = false;
  }
  if (!ok) return <span className="mono small">{url}</span>;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer">
      {children ?? url}
    </a>
  );
}

/** Asks Chrome for access to the three AI sites and Google's APIs. Must run inside the click. */
function requestSiteAccess(): Promise<boolean> {
  if (E2E) return Promise.resolve(true);
  const origins = [...PLATFORM_ORIGINS.chatgpt, ...PLATFORM_ORIGINS.perplexity, ...PLATFORM_ORIGINS.gemini, ...GOOGLE_API_ORIGINS];
  return chrome.permissions.request({ permissions: ['identity'], origins });
}

/** The Research Loop dashboard (Milestone 7): status, controls, agents, Drive and the timeline. */
export function LoopDashboard({ id, onEdit, onDeleted }: { id: string; onEdit: () => void; onDeleted: () => void }) {
  const { loopRev } = useBackground();
  const [view, setView] = useState<LoopProjectView | null>(null);
  const [drive, setDrive] = useState<LoopDriveStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    request({ type: 'loopGet', id }).then(setView).catch((e: unknown) => setError(errText(e)));
  }, [id]);
  useEffect(load, [load, loopRev]);
  useEffect(() => {
    request({ type: 'loopDriveStatus' }).then(setDrive).catch(() => undefined);
  }, [loopRev]);

  const act = async (req: UiRequest, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    setError(null);
    try {
      await request(req);
      load();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!view) return <Card>{error ?? 'Loading…'}</Card>;
  const { project: p, rounds, assignments, turns, events } = view;
  const round = rounds.find((r) => r.id === p.currentRoundId);
  const current = assignments.filter((a) => a.roundId === p.currentRoundId);
  const coordTurns = turns.filter((t) => t.session === 'coordinator');
  const coordTurn = coordTurns.at(-1);
  const live = p.status === 'running' || p.status === 'awaiting_user' || p.status === 'paused';
  const finished = p.status === 'completed' || p.status === 'stopped';

  const connectDrive = async () => {
    setError(null);
    try {
      const ok = await requestSiteAccess();
      if (!ok) throw new Error('Access was not granted.');
      setDrive(await request({ type: 'loopDriveConnect', content: p.config.verification.mode === 'content' }));
    } catch (e) {
      setError(errText(e));
    }
  };

  return (
    <div className="stack" data-testid="loop-dashboard">
      <Card
        title={
          <span className="row">
            <span>{p.config.projectName}</span>
            <Badge tone={PROJECT_TONE[p.status]}>{PROJECT_LABEL[p.status]}</Badge>
          </span>
        }
      >
        <dl className="facts">
          <dt>Project</dt>
          <dd data-testid="loop-project">{p.config.projectName}</dd>
          <dt>Coordinator</dt>
          <dd data-testid="loop-coordinator">
            ChatGPT — {p.sessionChecks.coordinator?.ok ? 'Connected' : p.sessionChecks.coordinator ? 'Not reachable' : 'Not checked'}
            {p.initializedAt ? ' · initialised' : ' · not initialised'}
          </dd>
          <dt>Research round</dt>
          <dd data-testid="loop-round">
            Round {pad(round?.round)}
            {round?.researchId && ` · ${round.researchId}`}
            {rounds.length > 0 && <span className="muted"> · request {rounds.length}</span>}
          </dd>
          <dt>Next action</dt>
          <dd data-testid="loop-next-action">{view.nextAction}</dd>
        </dl>
        {p.blockedReason && p.status !== 'completed' && (
          <div className="pending" role="alert" data-testid="loop-blocked">
            {p.blockedReason}
          </div>
        )}
        <div className="row wrap" style={{ marginTop: 8 }}>
          <Button size="sm" variant="secondary" onClick={() => void requestSiteAccess().then((ok) => !ok && setError('Site access was not granted.'))}>
            Allow site access
          </Button>
          {!p.initializedAt && !finished && (
            <Button size="sm" variant="primary" disabled={busy || p.phase === 'initializing'} onClick={() => void act({ type: 'loopInitialize', id })}>
              Initialize project
            </Button>
          )}
          {p.initializedAt && !finished && (p.phase === 'ready' || p.status === 'draft') && (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void act({ type: 'loopStart', id })}>
              Start research loop
            </Button>
          )}
          {(p.status === 'running' || p.status === 'awaiting_user') && (
            <Button size="sm" disabled={busy} onClick={() => void act({ type: 'loopPause', id })}>
              Pause
            </Button>
          )}
          {(p.status === 'paused' || (p.status === 'awaiting_user' && p.phase !== 'confirming_config')) && (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void act({ type: 'loopResume', id })}>
              Resume
            </Button>
          )}
          {live && (
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void act({ type: 'loopStop', id }, 'Stop the research loop? Nothing more is sent; the history is kept.')}>
              Stop
            </Button>
          )}
          {p.initializedAt && !finished && (
            <Button size="sm" disabled={busy} onClick={() => void act({ type: 'loopRequestNext', id })}>
              Request Next manually
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => void act({ type: 'loopOpenSession', id, session: 'coordinator' })}>
            Open coordinator conversation
          </Button>
          {p.status !== 'running' && (
            <Button size="sm" variant="ghost" onClick={onEdit}>
              Edit configuration
            </Button>
          )}
          {p.initializedAt && !finished && p.status !== 'running' && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act({ type: 'loopInitialize', id, reinitialize: true }, 'Send the setup message to the coordinator again?')}>
              Initialize again
            </Button>
          )}
          {p.status !== 'running' && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                void (async () => {
                  if (!window.confirm('Delete this research loop and its history?')) return;
                  try {
                    await request({ type: 'loopDelete', id });
                    onDeleted();
                  } catch (e) {
                    setError(errText(e));
                  }
                })()
              }
            >
              Delete
            </Button>
          )}
        </div>
        {error && (
          <div className="banner-danger small" role="alert" style={{ marginTop: 6 }}>
            {error}
          </div>
        )}
      </Card>

      {p.phase === 'confirming_config' && p.proposed && (
        <div className="confirm-box" data-testid="loop-proposed">
          <div className="strong">The coordinator provided this configuration</div>
          <dl className="facts">
            {p.proposed.perplexityUrl && (
              <>
                <dt>Perplexity</dt>
                <dd className="mono small">{p.proposed.perplexityUrl}</dd>
              </>
            )}
            {p.proposed.geminiUrl && (
              <>
                <dt>Gemini</dt>
                <dd className="mono small">{p.proposed.geminiUrl}</dd>
              </>
            )}
            {p.proposed.driveFolderId && (
              <>
                <dt>Drive folder</dt>
                <dd className="mono small">{p.proposed.driveFolderId}</dd>
              </>
            )}
          </dl>
          <div className="small muted">Prompts will be typed only into these conversations. Check that they are yours.</div>
          <div className="row end">
            <Button size="sm" variant="ghost" onClick={() => void act({ type: 'loopConfirmConfig', id, accept: false })}>
              Reject
            </Button>
            <Button size="sm" variant="primary" onClick={() => void act({ type: 'loopConfirmConfig', id, accept: true })}>
              Use this configuration
            </Button>
          </div>
        </div>
      )}

      <OpsPanel id={id} ops={view.ops} status={p.status} busy={busy} act={act} />

      <SessionTabsPanel projectId={id} status={p.status} refreshKey={loopRev} act={act} />

      <Card title="ChatGPT coordinator">
        <div className="stack small">
          <div className="mono truncate" title={p.config.coordinatorUrl}>
            {p.config.coordinatorUrl}
          </div>
          {coordTurn && <TurnLine turn={coordTurn} />}
          {coordTurn && (coordTurn.state !== 'replied' || coordTurn.error) && coordTurn.state !== 'submitted' && coordTurn.state !== 'pending' && coordTurn.state !== 'submitting' && (
            <div className="row wrap">
              {coordTurn.state === 'uncertain' ? (
                <UncertainActions turn={coordTurn} act={act} />
              ) : (
                <Button size="sm" disabled={busy} onClick={() => void act({ type: 'loopRetryCoordinator', id, ...(coordTurn.state === 'failed' && coordTurn.submittedAt && { confirmDuplicate: window.confirm('ChatGPT received this message and answered with an error. Send it again?') }) })}>
                  Ask coordinator again
                </Button>
              )}
            </div>
          )}
        </div>
      </Card>

      <PoolLinkCard project={p} {...(round && { round })} current={current} assignments={assignments} busy={busy} act={act} />
      {p.orchestration && <CoordinatorRolloverCard loopId={p.id} refreshKey={p.updatedAt} onChanged={load} />}

      {LOOP_AGENTS.filter((a) => p.config.agents[a].enabled).map((agent) => (
        <AgentCard key={agent} agent={agent} view={view} assignments={current.filter((a) => a.agent === agent)} busy={busy} act={act} />
      ))}

      <Card
        title="Google Drive"
        actions={
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act({ type: 'loopVerifyDrive', id })}>
            Verify Drive
          </Button>
        }
      >
        <dl className="facts" data-testid="loop-drive">
          <dt>Destination</dt>
          <dd>{view.drive.folderUrl ? <DriveLink url={view.drive.folderUrl}>Open Google Drive destination</DriveLink> : 'Not configured'}</dd>
          <dt>Access</dt>
          <dd>
            {drive?.metadata ? `Connected (${drive.content ? 'metadata and text' : 'metadata'})` : 'Not connected'}{' '}
            {(!drive?.metadata || (p.config.verification.mode === 'content' && !drive.content)) && (
              <Button size="sm" variant="secondary" onClick={() => void connectDrive()}>
                Connect Google Drive
              </Button>
            )}
          </dd>
          <dt>Expected this round</dt>
          <dd data-testid="loop-drive-expected">{view.drive.expected}</dd>
          <dt>Verified this round</dt>
          <dd data-testid="loop-drive-verified">{view.drive.verified}</dd>
          <dt>Missing this round</dt>
          <dd data-testid="loop-drive-missing">{view.drive.missing.length ? view.drive.missing.join(', ') : 'none'}</dd>
          <dt>Verified in all rounds</dt>
          <dd data-testid="loop-drive-total">{view.drive.verifiedTotal}</dd>
        </dl>
      </Card>

      {p.completion && (
        <Card title={p.status === 'completed' ? 'Research completed' : 'Completion flagged'}>
          <div className="stack small" data-testid="loop-completion">
            {p.completion.flagged && <div className="pending">{p.completion.flagged}</div>}
            <div className="summary">{p.completion.summary || 'No summary given.'}</div>
            {p.completion.deliverables.length > 0 && (
              <>
                <div className="muted">Final deliverables (as stated by the coordinator):</div>
                <ul className="citations">
                  {p.completion.deliverables.map((d) => (
                    <li key={d}>
                      <DriveLink url={d} />
                    </li>
                  ))}
                </ul>
              </>
            )}
            <div className="muted">
              {rounds.filter((r) => r.researchId).length} round(s) · {assignments.filter((a) => a.artifact).length} verified document(s)
            </div>
          </div>
        </Card>
      )}

      <History view={view} />

      <Card title="Execution timeline">
        <ol className="timeline" data-testid="loop-timeline">
          {[...events].reverse().map((e) => (
            <li key={e.id} className={`tl-item ${e.level === 'error' ? 'tl-failed' : e.level === 'success' ? 'tl-completed' : e.level === 'warning' ? 'tl-awaiting_approval' : 'tl-started'}`}>
              <span className="tl-dot" />
              <div>
                <div className="tl-summary small">{e.message}</div>
                <div className="tl-meta">
                  {time(e.at)}
                  {e.session && <span>{SESSION_LABEL[e.session]}</span>}
                </div>
              </div>
            </li>
          ))}
        </ol>
      </Card>
    </div>
  );
}

function TurnLine({ turn }: { turn: ChatTurn }) {
  const label: Record<ChatTurn['state'], string> = {
    pending: 'Not sent yet',
    submitting: 'Sending…',
    submitted: 'Sent — waiting for the reply',
    replied: 'Replied',
    uncertain: 'Unknown whether it was sent',
    timed_out: 'Timed out',
    failed: 'Failed',
    blocked: 'Needs you',
  };
  const kind: Record<ChatTurn['kind'], string> = { init: 'Setup message', next: '"Next"', correction: 'Correction request', research: 'Research prompt', publication_followup: 'Publication request', check: 'Check', receipts: 'Verified receipts' };
  return (
    <div>
      <span className="strong">{kind[turn.kind]}</span>: {label[turn.state]}
      {turn.submittedAt && <span className="muted"> · sent {time(turn.submittedAt)}</span>}
      {turn.repliedAt && <span className="muted"> · replied {time(turn.repliedAt)}</span>}
      {turn.error && <div className="tl-error">{turn.error}</div>}
    </div>
  );
}

function UncertainActions({ turn, act }: { turn: ChatTurn; act: (r: UiRequest, c?: string) => Promise<void> }) {
  return (
    <>
      <Button size="sm" onClick={() => void act({ type: 'loopResolveUncertain', turnId: turn.id, sent: true })}>
        It was sent
      </Button>
      <Button size="sm" onClick={() => void act({ type: 'loopResolveUncertain', turnId: turn.id, sent: false }, `Send the message to ${SESSION_LABEL[turn.session]}? Only do this if the conversation does not show it.`)}>
        It was not sent — send it
      </Button>
    </>
  );
}

function AgentCard({ agent, view, assignments, busy, act }: { agent: LoopAgent; view: LoopProjectView; assignments: LoopAssignment[]; busy: boolean; act: (r: UiRequest, c?: string) => Promise<void> }) {
  const p = view.project;
  const [attestFor, setAttestFor] = useState<string | null>(null);
  const [attestUrl, setAttestUrl] = useState('');
  const open = assignments.find((a) => a.status !== 'completed');
  const lastTurn = open ? view.turns.find((t) => t.id === open.turnIds.at(-1)) : undefined;
  const label = SESSION_LABEL[agent as LoopSessionKey];
  const retry = () => {
    const needsConfirm = lastTurn && (lastTurn.state === 'uncertain' || (lastTurn.state === 'failed' && !!lastTurn.submittedAt));
    if (needsConfirm && !window.confirm(`${label} may already have received this prompt. Send it again?`)) return;
    void act({ type: 'loopRetryAgent', id: p.id, agent, ...(needsConfirm && { confirmDuplicate: true }) });
  };
  return (
    <Card title={label} actions={<Button size="sm" variant="ghost" onClick={() => void act({ type: 'loopOpenSession', id: p.id, session: agent })}>Open {label} conversation</Button>}>
      <div className="stack small" data-testid={`loop-agent-${agent}`}>
        <div className="mono truncate muted" title={p.config.agents[agent].url}>
          {p.config.agents[agent].url ?? 'No conversation configured'} · {p.config.agents[agent].role}
          {p.sessionChecks[agent] && !p.sessionChecks[agent]!.ok && <span className="warning-text"> · {p.sessionChecks[agent]!.message}</span>}
        </div>
        {assignments.length === 0 && <div className="muted">No assignment in this round.</div>}
        {assignments.map((a) => {
          const t = view.turns.find((x) => x.id === a.turnIds.at(-1));
          return (
            <div key={a.id} className={`assignment ${a.status === 'completed' ? 'assignment-completed' : STATUS_TONE[a.status] === 'danger' ? 'assignment-failed' : STATUS_TONE[a.status] === 'warning' ? 'assignment-needs_user' : 'assignment-sending'}`}>
              <div className="row between">
                <span className="strong">
                  {a.researchId} · {a.objective}
                </span>
                <Badge tone={STATUS_TONE[a.status]}>{ASSIGNMENT_STATUS_LABEL[a.status]}</Badge>
              </div>
              <dl className="facts">
                <dt>Prompt</dt>
                <dd>{a.submittedAt ? `submitted ${time(a.submittedAt)}` : 'not submitted'}</dd>
                <dt>Research</dt>
                <dd>{a.researchDoneAt ? `finished ${time(a.researchDoneAt)}` : a.submittedAt ? 'in progress' : '—'}</dd>
                <dt>Drive publication</dt>
                <dd>{a.report ? <>reported{a.report.url && <> — <DriveLink url={a.report.url}>{a.report.title ?? 'document'}</DriveLink></>}</> : a.researchDoneAt ? 'not reported' : '—'}</dd>
                <dt>Verification</dt>
                <dd data-testid={`loop-verification-${agent}`}>
                  {a.artifact ? (
                    <>
                      {a.artifact.method === 'user_attested' ? 'Confirmed by you' : 'Verified in Drive'} — <DriveLink url={a.artifact.webViewLink}>{a.artifact.name}</DriveLink>
                      <span className="muted"> · file {a.artifact.fileId}</span>
                    </>
                  ) : a.verification.attempts ? (
                    `${a.verification.attempts} check(s): ${a.verification.lastMessage ?? ''}`
                  ) : (
                    'not checked yet'
                  )}
                </dd>
                <dt>Expected file</dt>
                <dd className="mono">{a.expectedFile}</dd>
              </dl>
              {a.error && <div className="tl-error">{a.error}</div>}
              <details>
                <summary>Submitted prompt</summary>
                <pre className="answer">{view.turns.find((x) => x.id === a.turnIds[0])?.text}</pre>
              </details>
              {t?.reply && (
                <details>
                  <summary>Agent reply ({t.reply.length} characters)</summary>
                  <pre className="answer">{t.reply}</pre>
                </details>
              )}
              {a.status !== 'completed' && (
                <div className="row wrap">
                  {t?.state === 'uncertain' ? (
                    <UncertainActions turn={t} act={act} />
                  ) : (
                    ['failed', 'timed_out', 'auth_required', 'manual_intervention'].includes(a.status) && (
                      <Button size="sm" disabled={busy} onClick={retry}>
                        Retry {label}
                      </Button>
                    )
                  )}
                  {t?.state === 'replied' && (
                    <Button size="sm" disabled={busy} onClick={() => void act({ type: 'loopRequestPublication', assignmentId: a.id })}>
                      Ask {label} to publish
                    </Button>
                  )}
                  {t?.state === 'replied' && (
                    <Button size="sm" variant="ghost" onClick={() => setAttestFor(attestFor === a.id ? null : a.id)}>
                      I checked the document myself
                    </Button>
                  )}
                </div>
              )}
              {attestFor === a.id && (
                <div className="paste">
                  <div className="muted">Only if the extension cannot read the document (for example, it is in another account). Open it, check it, then paste its link. It is recorded as confirmed by you.</div>
                  <Input value={attestUrl} onChange={(e) => setAttestUrl(e.target.value)} aria-label="Document link" placeholder="https://docs.google.com/document/d/…" />
                  <div className="row end">
                    <Button size="sm" variant="primary" onClick={() => void act({ type: 'loopAttest', assignmentId: a.id, url: attestUrl }).then(() => setAttestFor(null))}>
                      Confirm document
                    </Button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function History({ view }: { view: LoopProjectView }) {
  const done = view.rounds.filter((r) => r.researchId && r.id !== view.project.currentRoundId);
  if (!done.length) return null;
  return (
    <Card title="Research history">
      <ul className="task-list small" data-testid="loop-history">
        {[...done].reverse().map((r) => (
          <li key={r.id} className="stack" style={{ padding: '4px 0', borderBottom: '1px solid var(--border)' }}>
            <div className="row between">
              <span className="strong">
                Round {pad(r.round)} · {r.researchId}
              </span>
              <span className="muted">{r.state}</span>
            </div>
            {view.assignments
              .filter((a) => a.roundId === r.id)
              .map((a) => (
                <div key={a.id}>
                  {SESSION_LABEL[a.agent]}: {a.artifact ? <DriveLink url={a.artifact.webViewLink}>{a.artifact.name}</DriveLink> : ASSIGNMENT_STATUS_LABEL[a.status]}
                </div>
              ))}
          </li>
        ))}
      </ul>
    </Card>
  );
}
