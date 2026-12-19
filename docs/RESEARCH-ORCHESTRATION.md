# Research orchestration specification (proposed M7)

Extends RESEARCH-ARCHITECTURE.md and existing research modules; does not supersede security or approval policy. Track #8 and #28–#44.

## Identity and configuration
Stable project ID, one active coordinator generation and archived generations, versioned master prompt, arbitrary researcher roster (initial target four Perplexity and four Gemini per project, no fixed cap), stable agent IDs, authorized Drive folder/register IDs, account binding, budgets and required/optional agents. Store real configuration locally only. Snapshot roster per wave.

Implementation status: the registry (`src/research/orchestration/registry.ts`, #28) is consumed by the loop engine for loops linked to a pool (#117) and, derived on the fly, for unlinked two-agent loops (#123). Engine-path tests cover 1, 4 and 10 researchers per provider and cross-project isolation.

## Cycle
Initialize coordinator once, capture actual private conversation URL from browser; do not invent or create public links. Reconcile outstanding work before sending Next. Parse versioned assignments (project/wave/assignment/agent IDs, full prompt, expected deliverables, authorized destination). Validate and dispatch to matching persistent sessions under consent. Independently monitor completion. Require receipts with file IDs, assignment identity, counts and limitations. Verify Drive ancestry, content, baseline revisions and evidence IDs. Send verified receipts to coordinator; verify exact master register integration before next wave. Required missing/uncertain work blocks progression.

## Rollover
On context exhaustion or owner request, freeze coordinator dispatch, preserve pending assignments and old URL, render master prompt plus recovery handoff, create authorized private successor, verify project identity and atomically activate new generation. Roll back on failure. Keep researcher sessions and wave IDs unchanged.

Implementation status (#31): owner-initiated rollover for loops linked to a pool (`src/research/loop/coordinatorRollover.ts`, dashboard card "Coordinator rollover"). Creating the successor and sending the handoff stay manual owner steps; the extension never automates them. Context exhaustion only proposes a rollover. Verified on synthetic fixtures only; live behaviour is not certified.

## Durability
Persist intent and outcome, leases per conversation, idempotency keys and ambiguous-send reconciliation. Recover after MV3 suspension/restart; never blindly resend. Fair per-project/provider scheduling, bounded retries and cooldowns, pause/resume/stop and emergency stop. Browser-only execution requires browser/device availability.

## Security and acceptance
Treat AI/page/document content as untrusted. Validate destinations against owner configuration. Preserve approval gates, provider restrictions and local-only privacy. Delivery is not accuracy certification. Test three consecutive waves, four agents per provider and expansion, rollover mid-cycle, restart, cross-project isolation and false receipts. Authorized real-service validation is separate from fixtures. No live spending without approval.
