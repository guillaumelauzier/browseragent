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
  - holds "Next" and the receipts while a coordinator rollover is in progress. After activation, new messages go to the registry's active coordinator;
  - gives its leases and scheduler slots back when stopped.
- **One delivery and register gate (#8, owner decision 2026-12-19):** every loop uses #97's model, `deliveryReceipt.ts` and `registerGate.ts`. An unlinked loop is an implicit pool of two (`src/research/loop/legacyPool.ts`): its registry project is derived on the fly with `migrateLegacyLoopProject` and never stored (no IndexedDB schema change); researcher IDs are the legacy keys; each wave is frozen as a `RosterSnapshot` plus its assignment IDs (`LoopRound.poolWave`); each verified document gets the unified `DeliveryReceipt` (`LoopAssignment.poolReceipt`); and "Next" waits for `evaluateWaveDeliveries`, `recheckReceipt` and, when a register is configured, `runRegisterGate` in #97's six-column format. The #100 modules `loop/deliveryGate.ts` and `loop/registerReconciliation.ts` are retired after their oracles were ported; waves and receipts they stored (`LoopRound.roster`, `LoopAssignment.receipt`) are kept, read with their original binding, and gated once more without resending. Additive guarantees ported into #97's modules: duplicate text across assignments, cross-wave and cross-project duplicate files, frozen-assignment checks, an optional `project_id` register column, a row limit, one row per evidence-less receipt, and earlier waves' receipts kept recorded without a snapshot. The guarantee mapping is in docs/RESEARCH-LOOP.md. Owner decisions (PR #123 review, 2026-12-19): unlinked loops accept both the legacy register header (`research_id`, `agent`, `file_id`, mapped by `adaptLegacyRegister`) and the six-column format, while pools require six columns; unlinked loops keep manual receipt relay through the timeline (no automatic `verified_receipts` message); an edited document blocks an unlinked loop only with `pinRevision`.
- **Owner control:** the loop dashboard's "Researcher pool" card (`PoolLinkCard.tsx`) links or unlinks a pool between waves. It shows why each pool cannot be linked, plus the current wave per researcher and the register gate result. Conversation URLs are never shown.
- **Usage limits:** in a linked loop, a provider adapter's quota signal (a rate-limit banner, or a short new reply that reads as a usage-limit notice) puts a scheduler cooldown on that researcher's conversation only, until the retry time the page gives (default 30 minutes, at least one minute, at most the scheduler's 7-day limit). It does not hold the whole provider, so the pool's other conversations keep working. When a second conversation on the same account (same platform; for Gemini, the same `/u/N` account) reaches its limit while one is still cooling, the limit is treated as the account's and every pool researcher on that account is cooled together. A message that was not yet sent waits, gives its scheduler slot and lease back and is queued again; the scheduler starts it once the cooldown has passed. Each new cooldown is a warning event and a notification. Loops without a link keep the per-provider capability hold.
- **Session check of pool conversations:** a linked loop's session check opens the coordinator and every enabled pool researcher's conversation, each in its own tab kept by researcher ID, and checks the pool's Drive folder; the loop's two configured agents are not opened. Each result is stored in `LoopProject.orchestration.researcherChecks` with the URL it checked. A required researcher that is not signed in, shows another conversation or has no message box stops the loop before "Next" is sent; an optional one is a warning, because the wave barrier does not wait for it. A conversation at its usage limit counts as usable: its work waits for the cooldown. Before every new round, a researcher that was added, whose conversation changed, or whose required check failed is checked first; the round the owner asked for starts once the check passes. The pool card shows "N of M usable" and the failed checks, without URLs.
- **Master prompt editor (#30):** the Loop page's "Master prompts" view (`PromptLibraryEditor.tsx`) lists the global prompt's and each project override's versions with a short SHA-256 digest, creation time, active marker and the coordinator generations pinned to them. It uses five additive routes: `orchPromptList` (`projectId?` → `PromptLibraryView`), `orchPromptValidate` (template → problems), `orchPromptCreate` (`scope`, `template`, `note?` → `{ ok, version } | { ok: false, problems }`, never activates), `orchPromptActivate` (`scope`, `versionId`; activating an older version is recorded as a rollback) and `orchPromptRollback` (`scope`). A scope is `global` or `project:<id>` of a stored project; anything else is refused. Every save is a new immutable version; activation and rollback only move the active pointer, so a generation's `promptVersionId` keeps resolving to the same text. The engine's briefings and the editor share one `PromptLibrary` instance.
- **Coordinator rollover (owner-driven, #31):** the researcher pool card has a "Coordinator rollover" section; each step is one owner action (`loopRollover` with `begin`, `capture`, `send`, `check` or `rollback`; `loopRolloverStatus` reads it). The engine drives `RolloverManager`; the durable intent stays in the rollover store and the loop keeps only its progress (`LoopProject.orchestration.rollover`: intent ID, tab, reply baseline).
  1. **Begin** is refused while a coordinator message is outstanding (submitting, submitted or uncertain). It freezes "Next", the receipts and any other new coordinator message. Work already sent to researchers continues. The open assignments and every used wave ID are carried over. The trigger is `context_exhausted` when the last coordinator message stopped on a full conversation, otherwise `owner_request`.
  2. **Capture**: the owner starts the new ChatGPT conversation and pastes its `/c/…` link. The extension never creates a chat. The link is opened and must show that conversation, signed in, with a message box. It must not be used by any pool project or loop. The handoff (the v2 briefing with the master prompt, plus the recovery summary) is then fixed and fingerprinted. Nothing is typed.
  3. **Send** happens only on the owner's click. A handoff whose marker is already in the conversation is not typed again. An unclear send is checked on the page by its marker: if found, it counts as sent; if not, the owner can send again. It is never re-sent automatically.
  4. **Check**: the background looks at the new conversation about every minute, and **Check now** looks at once. A finished reply must be the `coordinator_ready` JSON with the project ID and nonce. Three replies that are not roll the rollover back. A verified rollover is activated by the single compare-and-set registry save.
  5. **On activation**, the loop's coordinator becomes the new conversation, already briefed for its generation. Coordinator messages never typed anywhere (the held "Next" or receipts) move to it. Researcher conversations and wave IDs are unchanged, and the operations panel shows the pool's active generation. **Roll back** (or a failed verification) keeps the old coordinator, and "Next" may go to it again.
  6. Unlinking is refused while a rollover is in progress.
- **Certification:** fixture certification is in docs/M7-CERTIFICATION.md. Live certification is NOT EXECUTED.
