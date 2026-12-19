# Expanded M7 integration contract

Source audit baseline: PR #45 head 03afde7a2909412079df481fbf386e578c65d61c. src/research/loop/types.ts defines LOOP_AGENTS = ['perplexity','gemini'], LoopSessionKey = 'coordinator' | LoopAgent, fixed SESSION_PLATFORM/SESSION_LABEL maps, LoopConfig.agents Record<LoopAgent,...>, fixed ProposedConfig URLs and LoopConfigInput fields. This is an initial two-researcher implementation, not the expanded architecture.

## Integration sequence
1. #28/#35/#56 agree stable opaque agent IDs distinct from provider; version config and assignment schemas; preserve legacy IDs via explicit migration. Snapshot required roster per wave. Reject duplicate conversation identity across active projects.
2. #29 implements dynamic UI on agreed schema; #30 stores immutable prompt versions and project overrides locally. Never derive IDs from array indices.
3. #31 implements coordinator generation lifecycle with frozen dispatch, persisted recovery intent, verified private successor and atomic activation; retain old URL locally and researcher IDs unchanged.
4. #32–#34 adapt browser interaction to agent IDs, not provider keys; #36/#39 implement durable leases, fair scheduling, bounded provider budgets and ambiguous-send reconciliation.
5. #37/#38 require assignment-specific Drive content evidence and exact register record IDs; #21 barrier must reject metadata-only or user-attested delivery when independent content verification is mandatory. No Next until integration verified.
6. #44/#47 enforce local-only configuration and redaction; #43 independently reviews consent, sender validation, provider restrictions and cross-project isolation.
7. #42/#55 certify fixtures then owner-authorized live tests; #46 administrative settings and #51/#60 release gates remain mandatory.

## Parallel implementation boundary
Do not fork a second orchestration engine. Coordinate shared types and migration before modifying loop engine, repository, protocol, routes or UI. Claim leaf issues per AGENTS.md. PR #45 is still open; downstream implementation must explicitly declare its base and dependency rather than assume it is merged.

## Acceptance matrix
- Legacy two-agent project migrates without losing history.
- Four agents per provider and ten per provider have unique stable IDs; adding/removing a researcher does not mutate an active wave roster.
- Coordinator rollover during pending work preserves assignments and blocks duplicate Next.
- Two projects progress independently; same conversation cannot be leased twice.
- False Drive claims, stale files, wrong folder and missing register IDs block advancement.
- Private URLs, master prompts and IDs never appear in public logs, fixtures or exports without explicit local owner action.
- Crash after send is reconciled, not blindly retried.
- Record exact tests and candidate SHA; live certification and production release remain NOT EXECUTED until authorized and verified.

## Implementation status (#27–#38, #42, #44, #46)

These modules are typed and tested, under `src/research/orchestration/`, beside the legacy engine:

| Module | Issue |
|---|---|
| `registry.ts`, `RegistryStore.ts` | #28 |
| `configDraft.ts` + `ProjectRegistryEditor.tsx` + `orch*` routes | #29 |
| `promptLibrary.ts` + `PromptLibraryEditor.tsx` + `orchPrompt*` routes | #30 |
| `rollover.ts` | #31 |
| `adapters/` | #32–#34 |
| `assignmentProtocol.ts` | #35 |
| `scheduler.ts`, `leases.ts` | #36 |
| `deliveryReceipt.ts` | #37 |
| `registerGate.ts` | #38 |
| `privacy.ts` + `src/shared/privacy/` | #44 |

- **Storage:** IndexedDB schema v5 adds the local-only stores `orchestrationRegistry`, `orchestrationPrompts` and `orchestrationState`.
- **IDs:** legacy loops migrate explicitly. The legacy keys `perplexity` and `gemini` become stable researcher IDs.
- **Engine integration (opt-in):** `ResearchLoopEngine` drives a researcher pool when the owner links a loop to a registry project (`loopLinkRegistry`, see `src/research/loop/orchestrationLink.ts`). Unlinked loops keep the legacy two-agent dispatch and coordinator protocol, but their delivery gate is the pool's (see "One delivery and register gate" below). A linked loop:
  - can only be linked between waves, to a pool whose active coordinator is the loop's coordinator and which has a Drive folder and a master register;
  - freezes the roster and writes a nonce into every "Next". The first "Next" for each coordinator generation carries the rendered master prompt as a briefing;
  - accepts only `bia.assignments/v2` envelopes that echo the nonce. A bad reply gets a v2 correction request, and nothing is dispatched;
  - takes a Drive baseline before dispatch, queues the wave in the shared scheduler and sends each assignment to its researcher's own conversation under a lease. The fencing token is checked right before the write-ahead; a conversation held elsewhere gets nothing;
  - verifies each delivery with `verifyDelivery`, with content checked. Owner attestation is refused, because the gate counts only extension-verified receipts;
  - checks the whole wave with `evaluateWaveDeliveries` inside the register gate (frozen roster and assignments, binding, staleness, folder, duplicate files and texts across waves and projects, #8);
  - lets an optional researcher's definitive failure not block the wave. Required work always blocks;
  - sends the receipts (IDs only) to the coordinator, then runs the read-only register gate. "Next" stays blocked until the gate opens; resume re-checks it;
  - holds "Next", the receipts and every not-yet-typed message (researcher prompts included) while a coordinator rollover is in progress. After activation, new messages go to the registry's active coordinator;
  - gives its leases and scheduler slots back when stopped.
- **One delivery and register gate (#8, owner decision 2026-12-19):** every loop uses #97's model, `deliveryReceipt.ts` and `registerGate.ts`. An unlinked loop is an implicit pool of two (`src/research/loop/legacyPool.ts`): its registry project is derived on the fly with `migrateLegacyLoopProject` and never stored (no IndexedDB schema change); researcher IDs are the legacy keys; each wave is frozen as a `RosterSnapshot` plus its assignment IDs (`LoopRound.poolWave`); each verified document gets the unified `DeliveryReceipt` (`LoopAssignment.poolReceipt`); and "Next" waits for `evaluateWaveDeliveries`, `recheckReceipt` and, when a register is configured, `runRegisterGate` in #97's six-column format. The #100 modules `loop/deliveryGate.ts` and `loop/registerReconciliation.ts` are retired after their oracles were ported; waves and receipts they stored (`LoopRound.roster`, `LoopAssignment.receipt`) are kept, read with their original binding, and gated once more without resending. Additive guarantees ported into #97's modules: duplicate text across assignments, cross-wave and cross-project duplicate files, frozen-assignment checks, an optional `project_id` register column, a row limit, one row per evidence-less receipt, and earlier waves' receipts kept recorded without a snapshot. The guarantee mapping is in docs/RESEARCH-LOOP.md. Owner decisions (PR #123 review, 2026-12-19): unlinked loops accept both the legacy register header (`research_id`, `agent`, `file_id`, mapped by `adaptLegacyRegister`) and the six-column format, while pools require six columns; unlinked loops keep manual receipt relay through the timeline (no automatic `verified_receipts` message); an edited document blocks an unlinked loop only with `pinRevision`.
- **Coordinator rollover (#31, linked loops):** owner-initiated from the dashboard's "Coordinator rollover" card (`CoordinatorRolloverCard.tsx`, routes `orchRollover*`, flow in `src/research/loop/coordinatorRollover.ts` over `RolloverManager`). Start freezes dispatch and records pending work, wave counters and the old URL. The owner creates the new private ChatGPT conversation and pastes its link; the extension never creates, opens or types into it. The owner sends the handoff (rendered master prompt + bounded recovery handoff) and pastes the reply, which must echo the project ID and the handoff nonce. One compare-and-set registry save activates the new generation and archives the old one; the loop then adopts it (never-typed coordinator messages are re-addressed, messages already sent to the old conversation are marked failed for the owner to ask again). A reply naming another project rolls back at once; other bad replies roll back after three attempts; a lost compare-and-set rolls back. Context exhaustion seen on the ChatGPT page only proposes a rollover (the loop waits for the owner). `recover()` runs before the engine after a restart. Unlinked loops keep the manual procedure in docs/OPERATIONS.md.
- **Owner control:** the loop dashboard's "Researcher pool" card (`PoolLinkCard.tsx`) links or unlinks a pool between waves. It shows why each pool cannot be linked, plus the current wave per researcher and the register gate result. Conversation URLs are never shown.
- **Registry consumed by the engine (#28 with #117/#123):** linked loops dispatch to the registry's roster by stable ID; unlinked loops use a derived registry. Engine-path tests cover 1, 4 and 10 researchers per provider and cross-project isolation (`tests/integration/research-loop-pool-scale.test.ts`).
- **Usage limits:** in a linked loop, a provider adapter's quota signal (a rate-limit banner, or a short new reply that reads as a usage-limit notice) puts a scheduler cooldown on that researcher's conversation only, until the retry time the page gives (default 30 minutes, at least one minute, at most the scheduler's 7-day limit). It does not hold the whole provider, so the pool's other conversations keep working. When a second conversation on the same account (same platform; for Gemini, the same `/u/N` account) reaches its limit while one is still cooling, the limit is treated as the account's and every pool researcher on that account is cooled together. A message that was not yet sent waits, gives its scheduler slot and lease back and is queued again; the scheduler starts it once the cooldown has passed. Each new cooldown is a warning event and a notification. Loops without a link keep the per-provider capability hold.
- **Session check of pool conversations:** a linked loop's session check opens the coordinator and every enabled pool researcher's conversation, each in its own tab kept by researcher ID, and checks the pool's Drive folder; the loop's two configured agents are not opened. Each result is stored in `LoopProject.orchestration.researcherChecks` with the URL it checked. A required researcher that is not signed in, shows another conversation or has no message box stops the loop before "Next" is sent; an optional one is a warning, because the wave barrier does not wait for it. A conversation at its usage limit counts as usable: its work waits for the cooldown. Before every new round, a researcher that was added, whose conversation changed, or whose required check failed is checked first; the round the owner asked for starts once the check passes. The pool card shows "N of M usable" and the failed checks, without URLs.
- **Master prompt editor (#30):** the Loop page's "Master prompts" view (`PromptLibraryEditor.tsx`) lists the global prompt's and each project override's versions with a short SHA-256 digest, creation time, active marker and the coordinator generations pinned to them. It uses five additive routes: `orchPromptList` (`projectId?` → `PromptLibraryView`), `orchPromptValidate` (template → problems), `orchPromptCreate` (`scope`, `template`, `note?` → `{ ok, version } | { ok: false, problems }`, never activates), `orchPromptActivate` (`scope`, `versionId`; activating an older version is recorded as a rollback) and `orchPromptRollback` (`scope`). A scope is `global` or `project:<id>` of a stored project; anything else is refused. Every save is a new immutable version; activation and rollback only move the active pointer, so a generation's `promptVersionId` keeps resolving to the same text. The engine's briefings and the editor share one `PromptLibrary` instance.
- **Not wired yet:** automated capture of a successor conversation, and the operations panel's coordinator generation (it still shows 1).
- **Certification:** fixture certification is in docs/M7-CERTIFICATION.md. Live certification is NOT EXECUTED.
