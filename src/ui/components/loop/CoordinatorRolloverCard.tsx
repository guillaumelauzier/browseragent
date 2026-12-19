import { useCallback, useEffect, useState } from 'react';
import type { LoopRolloverView } from '../../../research/loop/coordinatorRollover';
import type { UiRequest, UiResponseMap } from '../../../shared/types/messages';
import { request } from '../../api/client';
import { Badge, Button, Card, Input, TextArea } from '../primitives';
import { errText } from '../research/labels';

const STATE_LABEL: Record<NonNullable<LoopRolloverView['current']>['state'], string> = {
  requested: 'waiting for the new conversation link',
  conversation_captured: 'conversation captured',
  handoff_prepared: 'waiting for you to send the handoff',
  handoff_submitted: 'waiting for the confirmation',
  submit_uncertain: 'handoff send unclear',
  verified: 'verified',
  activated: 'activated',
  rolled_back: 'rolled back',
};

export interface RolloverViewProps {
  view: LoopRolloverView;
  busy: boolean;
  url: string;
  reply: string;
  onUrl: (v: string) => void;
  onReply: (v: string) => void;
  onStart: () => void;
  onCapture: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Pure view of a linked loop's coordinator rollover (#31). The owner creates
 * the new ChatGPT conversation, pastes its link, sends the handoff and pastes
 * the reply; nothing here opens or types into ChatGPT. Never shows a URL.
 */
export function RolloverView({ view: v, busy, url, reply, onUrl, onReply, onStart, onCapture, onConfirm, onCancel }: RolloverViewProps) {
  const c = v.current;
  return (
    <div data-testid="loop-rollover">
      <dl className="facts">
        <dt>Coordinator</dt>
        <dd data-testid="loop-rollover-generation">{v.generation ? `generation ${v.generation}` : '—'}</dd>
        {c && (
          <>
            <dt>Rollover</dt>
            <dd data-testid="loop-rollover-state">
              <Badge tone="warning">{STATE_LABEL[c.state]}</Badge> · {c.pending} open assignment(s) kept{c.lastWaveId ? ` · last wave ${c.lastWaveId}` : ''}
            </dd>
          </>
        )}
        {!c && v.last && (
          <>
            <dt>Last rollover</dt>
            <dd data-testid="loop-rollover-last">
              <Badge tone={v.last.state === 'activated' ? 'success' : 'danger'}>{STATE_LABEL[v.last.state]}</Badge>
              {v.last.error ? ` · ${v.last.error}` : ''}
            </dd>
          </>
        )}
      </dl>
      {v.proposal && !c && (
        <p className="small" data-testid="loop-rollover-proposal">
          <Badge tone="warning">proposed</Badge> {v.proposal.evidence}. Starting a rollover is your decision.
        </p>
      )}
      {c?.error && (
        <p className="error-text small" data-testid="loop-rollover-error">
          {c.error}
        </p>
      )}
      {!c && (
        <>
          <p className="muted small">Replace the coordinator conversation when it is full or you want a fresh one. Dispatch freezes until the new coordinator confirms; wave IDs, open assignments and researchers are kept.</p>
          <div className="row wrap">
            <Button size="sm" disabled={busy || !!v.startProblem} title={v.startProblem} onClick={onStart}>
              Start coordinator rollover
            </Button>
            {v.startProblem && <span className="muted small">{v.startProblem}</span>}
          </div>
        </>
      )}
      {c?.state === 'requested' && (
        <div className="stack" style={{ marginTop: 8 }}>
          <p className="small">Create a new private ChatGPT conversation yourself (send it any first message so it gets a /c/ link), then paste its link.</p>
          <div className="row wrap">
            <Input aria-label="New coordinator conversation link" placeholder="https://chatgpt.com/c/…" value={url} onChange={(e) => onUrl(e.target.value)} disabled={busy} />
            <Button size="sm" variant="primary" disabled={busy || !url.trim()} onClick={onCapture}>
              Use this conversation
            </Button>
          </div>
        </div>
      )}
      {c?.handoffText && (
        <div className="stack" style={{ marginTop: 8 }}>
          <p className="small">Paste this handoff into the new conversation and send it, then paste the coordinator's whole reply below.</p>
          <TextArea aria-label="Coordinator handoff" readOnly rows={6} value={c.handoffText} data-testid="loop-rollover-handoff" />
          <TextArea aria-label="New coordinator reply" rows={4} placeholder="The reply with the coordinator_ready JSON block" value={reply} onChange={(e) => onReply(e.target.value)} disabled={busy} />
          <div className="row wrap">
            <Button size="sm" variant="primary" disabled={busy || !reply.trim()} onClick={onConfirm}>
              Confirm new coordinator
            </Button>
            {c.verifyAttempts > 0 && <span className="muted small">{c.verifyAttempts} confirmation(s) not accepted</span>}
          </div>
        </div>
      )}
      {c && (
        <div className="row wrap" style={{ marginTop: 8 }}>
          <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel rollover
          </Button>
        </div>
      )}
    </div>
  );
}

/** Loads the rollover state of a linked loop and wires the view to the `orchRollover*` routes. */
export function CoordinatorRolloverCard({ loopId, refreshKey, onChanged }: { loopId: string; refreshKey?: unknown; onChanged?: () => void }) {
  const [view, setView] = useState<LoopRolloverView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState('');
  const [reply, setReply] = useState('');
  const load = useCallback(() => {
    request({ type: 'orchRolloverStatus', loopId })
      .then(setView)
      .catch((e: unknown) => setError(errText(e)));
  }, [loopId]);
  useEffect(load, [load, refreshKey]);
  const run = async (req: Extract<UiRequest, { type: `orchRollover${string}` }>, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    setError(null);
    try {
      const v = (await request(req)) as UiResponseMap['orchRolloverStatus'];
      setView(v);
      if (req.type === 'orchRolloverCapture') setUrl('');
      if (req.type === 'orchRolloverConfirm' && !v.current) setReply('');
      onChanged?.();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Coordinator rollover">
      {error && <p className="error-text">{error}</p>}
      {view ? (
        <RolloverView
          view={view}
          busy={busy}
          url={url}
          reply={reply}
          onUrl={setUrl}
          onReply={setReply}
          onStart={() => void run({ type: 'orchRolloverStart', loopId }, 'Start a coordinator rollover? Nothing new is sent to the coordinator or the researchers until it is confirmed or cancelled.')}
          onCapture={() => void run({ type: 'orchRolloverCapture', loopId, url })}
          onConfirm={() => void run({ type: 'orchRolloverConfirm', loopId, reply })}
          onCancel={() => void run({ type: 'orchRolloverCancel', loopId }, 'Cancel the rollover? The current coordinator stays active.')}
        />
      ) : (
        !error && <p className="muted small">Loading…</p>
      )}
    </Card>
  );
}
