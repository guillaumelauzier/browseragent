import { useEffect, useState } from 'react';
import type { RolloverView } from '../../../research/loop/rolloverFlow';
import type { LoopProject } from '../../../research/loop/types';
import type { UiRequest } from '../../../shared/types/messages';
import { request } from '../../api/client';
import { Badge, Button, Field, Input } from '../primitives';
import { errText } from '../research/labels';

type Action = 'begin' | 'capture' | 'send' | 'check' | 'rollback';

export interface RolloverPanelViewProps {
  rollover: RolloverView | null;
  /** The coordinator generation the pool has active now. */
  generation?: number;
  url: string;
  busy: boolean;
  onUrl: (url: string) => void;
  onAction: (action: Action) => void;
}

const TONE: Record<RolloverView['state'], 'neutral' | 'accent' | 'success' | 'warning' | 'danger'> = {
  requested: 'warning',
  conversation_captured: 'accent',
  handoff_prepared: 'accent',
  handoff_submitted: 'accent',
  submit_uncertain: 'warning',
  verified: 'success',
  activated: 'success',
  rolled_back: 'danger',
};

/**
 * Pure view of the coordinator rollover (#31) of a linked loop: one owner step
 * at a time. Never shows conversation URLs or the handoff text.
 */
export function RolloverPanelView({ rollover: r, generation, url, busy, onUrl, onAction }: RolloverPanelViewProps) {
  const active = r && !r.done;
  return (
    <div data-testid="loop-rollover" style={{ marginTop: 12 }}>
      <h4 style={{ margin: '0 0 4px' }}>Coordinator rollover</h4>
      {!active && (
        <>
          <p className="muted small">
            Moves the coordinator to a new ChatGPT conversation{generation ? ` (generation ${generation + 1})` : ''} when the current one is full, without losing work: open assignments and used wave IDs are carried over, and researcher conversations are unchanged. "Next" and the receipts wait until the new coordinator is activated.
          </p>
          {r?.done && (
            <p className="small" data-testid="loop-rollover-last">
              Last rollover: <Badge tone={TONE[r.state]}>{r.label}</Badge>
              {r.state === 'activated' ? ` · generation ${r.oldGeneration + 1}` : r.error ? ` · ${r.error}` : ''}
            </p>
          )}
          <Button size="sm" disabled={busy} onClick={() => onAction('begin')}>
            Start coordinator rollover
          </Button>
        </>
      )}
      {active && (
        <>
          <dl className="facts">
            <dt>Status</dt>
            <dd>
              <Badge tone={TONE[r.state]}>{r.label}</Badge>
              {r.trigger === 'context_exhausted' ? ' · the conversation was full' : ' · you asked'}
            </dd>
            <dt>Carried over</dt>
            <dd>
              {r.pendingCount} open assignment(s){r.lastWaveId ? ` · last wave ${r.lastWaveId}` : ''} · from generation {r.oldGeneration}
            </dd>
            {r.handoffChars !== undefined && (
              <>
                <dt>Handoff</dt>
                <dd>{r.handoffChars} characters (master prompt and recovery summary)</dd>
              </>
            )}
            {r.verifyAttempts > 0 && (
              <>
                <dt>Confirmation</dt>
                <dd>{r.verifyAttempts} reply(ies) were not a valid confirmation</dd>
              </>
            )}
          </dl>
          {r.error && <p className="warning-text small">{r.error}</p>}
          {(r.state === 'requested' || r.state === 'conversation_captured') && (
            <>
              <p className="muted small">Start a new conversation in ChatGPT yourself and send it any first message, so it has a /c/… link. Then paste that link here: it is opened and checked, and nothing is typed until you send the handoff.</p>
              <Field label="New coordinator conversation">
                <Input value={url} onChange={(e) => onUrl(e.target.value)} aria-label="New coordinator conversation" placeholder="https://chatgpt.com/c/…" disabled={busy} />
              </Field>
              <Button size="sm" variant="primary" disabled={busy || !url.trim()} onClick={() => onAction('capture')}>
                Capture conversation
              </Button>
            </>
          )}
          {r.state === 'handoff_prepared' && (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => onAction('send')}>
              Send handoff to the new coordinator
            </Button>
          )}
          {(r.state === 'handoff_submitted' || r.state === 'submit_uncertain' || r.state === 'verified') && (
            <Button size="sm" disabled={busy} onClick={() => onAction('check')}>
              Check now
            </Button>
          )}
          <div className="row wrap" style={{ marginTop: 8 }}>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction('rollback')}>
              Roll back
            </Button>
          </div>
          {r.log.length > 0 && (
            <ul className="small muted" data-testid="loop-rollover-log">
              {r.log.map((l, i) => (
                <li key={i}>
                  {new Date(l.at).toISOString().slice(11, 16)} UTC · {l.label}
                  {l.note ? ` · ${l.note}` : ''}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

const CONFIRM: Partial<Record<Action, string>> = {
  begin: 'Start a coordinator rollover? "Next" and the receipts are held until a new coordinator conversation is activated or the rollover is rolled back. Work already sent to researchers continues.',
  send: 'Send the handoff (master prompt and recovery summary) to the new coordinator conversation?',
  rollback: 'Roll back the coordinator rollover? The current coordinator stays active.',
};

/** Loads the loop's rollover and wires the view to `loopRollover`. */
export function RolloverPanel({ project: p, generation, busy, act }: { project: LoopProject; generation?: number; busy: boolean; act: (req: UiRequest, confirmText?: string) => Promise<void> }) {
  const [rollover, setRollover] = useState<RolloverView | null>(null);
  const [url, setUrl] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    request({ type: 'loopRolloverStatus', id: p.id })
      .then(setRollover)
      .catch((e: unknown) => setError(errText(e)));
  }, [p.id, p.updatedAt]);
  return (
    <>
      {error && <p className="error-text">{error}</p>}
      <RolloverPanelView
        rollover={rollover}
        {...(generation !== undefined && { generation })}
        url={url}
        busy={busy}
        onUrl={setUrl}
        onAction={(action) => void act({ type: 'loopRollover', id: p.id, action, ...(action === 'capture' && { url: url.trim() }) }, CONFIRM[action])}
      />
    </>
  );
}
