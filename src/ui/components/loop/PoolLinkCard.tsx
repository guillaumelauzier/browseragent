import { useEffect, useState } from 'react';
import { sameConversation } from '../../../research/loop/identity';
import { linkProblem } from '../../../research/loop/orchestrationLink';
import { ASSIGNMENT_STATUS_LABEL, type LoopAssignment, type LoopProject, type LoopRound } from '../../../research/loop/types';
import type { RegistryProject } from '../../../research/orchestration/registry';
import type { UiRequest } from '../../../shared/types/messages';
import { request } from '../../api/client';
import { Badge, Button, Card, Select } from '../primitives';
import { errText } from '../research/labels';
import { RolloverPanel } from './RolloverPanel';

export interface PoolChoice {
  pool: RegistryProject;
  /** Why it cannot drive this loop, or undefined. */
  problem?: string;
}

/** Every pool, with the reason (from the engine's own checks) it cannot be linked to this loop. */
export function poolChoices(pools: readonly RegistryProject[], p: LoopProject, allLoops: readonly Pick<LoopProject, 'id' | 'orchestration'>[] = []): PoolChoice[] {
  return pools
    .filter((pool) => !pool.archived)
    .map((pool) => {
      const problem =
        linkProblem(pool, p.config.coordinatorUrl, sameConversation) ??
        (pool.legacy && pool.legacy.loopProjectId !== p.id ? 'Migrated from another research loop.' : undefined) ??
        (allLoops.some((l) => l.id !== p.id && l.orchestration?.registryProjectId === pool.id) ? 'Already drives another research loop.' : undefined);
      return { pool, ...(problem && { problem }) };
    });
}

/** Why the link cannot change right now (the engine refuses the same cases), or undefined. */
export function linkLocked(p: LoopProject, round: LoopRound | undefined, assignments: readonly LoopAssignment[]): string | undefined {
  if (p.status === 'running') return 'Pause the loop to change its researcher pool.';
  if (p.status === 'completed' || p.status === 'stopped' || p.status === 'failed') return `The loop is ${p.status}.`;
  if ((round && !['completed', 'final', 'stopped'].includes(round.state)) || assignments.some((a) => a.status !== 'completed')) return 'Available between waves: finish or stop the open round first.';
  return undefined;
}

type Checks = NonNullable<NonNullable<LoopProject['orchestration']>['researcherChecks']>;
type PoolResearcher = RegistryProject['researchers'][number];

/** "3 of 4 usable", or why it has not run; a check of an older conversation does not count. */
export function checkSummary(researchers: readonly PoolResearcher[], checks: Checks | undefined): string {
  const current = researchers.filter((r) => checks?.[r.id]?.url && sameConversation(checks[r.id]!.url!, r.conversationUrl!));
  if (!current.length) return 'Not checked yet (runs before the next "Next")';
  const ok = current.filter((r) => checks![r.id]!.ok).length;
  const pending = researchers.length - current.length;
  return `${ok} of ${researchers.length} usable${pending ? ` · ${pending} not checked yet` : ''}`;
}

/** Researchers whose last check of their current conversation failed. Messages only, never URLs. */
export function failedChecks(researchers: readonly PoolResearcher[], checks: Checks | undefined): { id: string; label: string; required: boolean; message: string }[] {
  return researchers
    .filter((r) => {
      const c = checks?.[r.id];
      return c && !c.ok && c.url && sameConversation(c.url, r.conversationUrl!);
    })
    .map((r) => ({ id: r.id, label: r.label, required: r.required, message: checks![r.id]!.message }));
}

export interface PoolLinkViewProps {
  project: LoopProject;
  choices: PoolChoice[];
  round?: LoopRound;
  /** Assignments of the current round. */
  current: LoopAssignment[];
  locked?: string;
  selected: string;
  busy: boolean;
  onSelect: (id: string) => void;
  onLink: () => void;
  onUnlink: () => void;
}

/** Pure view: link state, pool choice, and the current wave per researcher. Never shows conversation URLs. */
export function PoolLinkView({ project: p, choices, round, current, locked, selected, busy, onSelect, onLink, onUnlink }: PoolLinkViewProps) {
  const linked = p.orchestration ? choices.find((c) => c.pool.id === p.orchestration!.registryProjectId)?.pool : undefined;
  if (p.orchestration) {
    const gate = round?.wave?.gate;
    const researchers = linked?.researchers.filter((r) => r.enabled && r.conversationUrl) ?? [];
    return (
      <div data-testid="loop-pool">
        <dl className="facts">
          <dt>Pool</dt>
          <dd>{linked ? `${linked.name} (${linked.id})` : `${p.orchestration.registryProjectId} (not found)`}</dd>
          <dt>Researchers</dt>
          <dd>{linked ? `${researchers.length} enabled (${researchers.filter((r) => r.required).length} required)` : '—'}</dd>
          {linked && (
            <>
              <dt>Session check</dt>
              <dd data-testid="loop-pool-check">{checkSummary(researchers, p.orchestration.researcherChecks)}</dd>
            </>
          )}
          <dt>Protocol</dt>
          <dd>{p.orchestration.briefedGeneration ? `v2 · coordinator generation ${p.orchestration.briefedGeneration} briefed` : 'v2 · the next "Next" briefs the coordinator'}</dd>
          {round?.wave && (
            <>
              <dt>Wave</dt>
              <dd data-testid="loop-pool-wave">
                {round.wave.waveId ?? 'requested'}
                {gate && (
                  <>
                    {' · register gate '}
                    <Badge tone={gate.open ? 'success' : 'warning'}>{gate.open ? 'open' : 'closed'}</Badge>
                  </>
                )}
              </dd>
            </>
          )}
        </dl>
        {failedChecks(researchers, p.orchestration.researcherChecks).length > 0 && (
          <ul className="small" data-testid="loop-pool-check-problems">
            {failedChecks(researchers, p.orchestration.researcherChecks).map((f) => (
              <li key={f.id}>
                {f.label} <span className="mono">({f.id})</span>
                {f.required ? '' : ' (optional)'}: {f.message}
              </li>
            ))}
          </ul>
        )}
        {gate && !gate.open && gate.problems.length > 0 && (
          <ul className="small" data-testid="loop-pool-gate-problems">
            {gate.problems.slice(0, 5).map((m, i) => (
              <li key={i}>{m}</li>
            ))}
          </ul>
        )}
        {current.some((a) => a.v2) && (
          <table className="table small" data-testid="loop-pool-assignments">
            <thead>
              <tr>
                <th>Assignment</th>
                <th>Researcher</th>
                <th>Status</th>
                <th>Receipt</th>
              </tr>
            </thead>
            <tbody>
              {current
                .filter((a) => a.v2)
                .map((a) => (
                  <tr key={a.id}>
                    <td className="mono">{a.v2!.assignmentId}</td>
                    <td className="mono">
                      {a.v2!.agentId}
                      {!a.v2!.required && <span className="muted"> (optional)</span>}
                    </td>
                    <td>{ASSIGNMENT_STATUS_LABEL[a.status]}</td>
                    <td>{a.v2!.receipt ? 'verified' : '—'}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        )}
        <div className="row wrap" style={{ marginTop: 8 }}>
          <Button size="sm" variant="ghost" disabled={busy || !!locked} title={locked} onClick={onUnlink}>
            Unlink pool
          </Button>
          {locked && <span className="muted small">{locked}</span>}
        </div>
      </div>
    );
  }
  const pick = choices.find((c) => c.pool.id === selected);
  return (
    <div data-testid="loop-pool">
      <p className="muted small">Optional. A researcher pool sends each wave to many researchers by stable ID, with leases, Drive receipts and a master register gate before every "Next". Without one, the loop uses its two configured agents.</p>
      {choices.length === 0 ? (
        <p className="muted small">No researcher pools yet. Create one under "Researcher pools".</p>
      ) : (
        <div className="row wrap">
          <Select aria-label="Researcher pool" value={selected} onChange={(e) => onSelect(e.target.value)} disabled={busy}>
            <option value="">Choose a pool…</option>
            {choices.map((c) => (
              <option key={c.pool.id} value={c.pool.id} disabled={!!c.problem}>
                {c.pool.name}
                {c.problem ? ' (not available)' : ''}
              </option>
            ))}
          </Select>
          <Button size="sm" variant="primary" disabled={busy || !!locked || !pick || !!pick.problem} onClick={onLink}>
            Link to researcher pool
          </Button>
        </div>
      )}
      {choices.some((c) => c.problem) && (
        <ul className="small muted" data-testid="loop-pool-problems">
          {choices
            .filter((c) => c.problem)
            .map((c) => (
              <li key={c.pool.id}>
                {c.pool.name}: {c.problem}
              </li>
            ))}
        </ul>
      )}
      {locked && <p className="muted small">{locked}</p>}
    </div>
  );
}

/** Loads the pools and wires the view to the engine's `loopLinkRegistry`. */
export function PoolLinkCard(props: { project: LoopProject; round?: LoopRound; current: LoopAssignment[]; assignments: LoopAssignment[]; busy: boolean; act: (req: UiRequest, confirmText?: string) => Promise<void> }) {
  const { project: p, round, current, assignments, busy, act } = props;
  const [pools, setPools] = useState<RegistryProject[]>([]);
  const [loops, setLoops] = useState<LoopProject[]>([]);
  const [selected, setSelected] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    Promise.all([request({ type: 'orchList' }), request({ type: 'loopList' })])
      .then(([pl, ll]) => {
        setPools(pl);
        setLoops(ll);
      })
      .catch((e: unknown) => setError(errText(e)));
  }, [p.orchestration?.registryProjectId, p.orchestration?.briefedGeneration]);
  const choices = poolChoices(pools, p, loops);
  const linkedPool = p.orchestration ? pools.find((x) => x.id === p.orchestration!.registryProjectId) : undefined;
  return (
    <Card title="Researcher pool">
      {error && <p className="error-text">{error}</p>}
      <PoolLinkView
        project={p}
        choices={choices}
        {...(round && { round })}
        current={current}
        {...(linkLocked(p, round, assignments) && { locked: linkLocked(p, round, assignments)! })}
        selected={selected}
        busy={busy}
        onSelect={setSelected}
        onLink={() => {
          const pool = choices.find((c) => c.pool.id === selected)?.pool;
          if (pool) void act({ type: 'loopLinkRegistry', id: p.id, registryProjectId: pool.id }, `Link this loop to the researcher pool "${pool.name}"? From the next "Next", waves go to the pool's researchers under the v2 protocol.`);
        }}
        onUnlink={() => void act({ type: 'loopLinkRegistry', id: p.id, registryProjectId: null }, 'Unlink the researcher pool? The loop goes back to its two configured agents.')}
      />
      {p.orchestration && <RolloverPanel project={p} {...(linkedPool && { generation: linkedPool.coordinator.active.generation })} busy={busy} act={act} />}
    </Card>
  );
}
