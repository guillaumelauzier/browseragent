# Continuous research loop (Milestone 7)

A ChatGPT conversation you already have acts as the research coordinator.
The extension types each assignment into your existing Perplexity and Gemini
conversations. It then checks in Google Drive, through the Drive API, that
each agent published its document. Only when both documents are verified
does it send ChatGPT the single word `Next`. This repeats until the
coordinator declares the research complete or you stop the loop.

## Read this first: automating chat websites

Milestone 6 deliberately used official APIs and a manual relay, and did not
automate chat websites. Milestone 7 adds a **browser transport**: the
extension types into the page and clicks Send in your own signed-in tabs,
as you would. This has consequences you should accept knowingly:

* **Terms of service.** The terms of OpenAI, Perplexity and Google may
  restrict automated use of their consumer apps. Check them for your account
  before using the loop. The loop is started by you and runs in your browser,
  at a human pace (one message at a time per conversation). It stops rather
  than working around anything.
* **What it never does:**
  * It never uses internal endpoints or hidden APIs. It does not solve or
    bypass CAPTCHAs, login walls, rate limits or automation checks.
  * If one appears, the affected conversation is paused and you are told
    (badge "!" on the toolbar icon, and the reason on the dashboard).
* **Markup changes.** The page selectors are in one file
  (`src/browser/content-side/chat/profiles.ts`), with semantic fallbacks
  (`role="textbox"`, buttons named Send/Stop, `role="alert"`). **They have
  been tested only against fixtures and local mock pages, not against the live
  sites.** When a site changes its markup, the loop stops with "message box
  not found" rather than typing somewhere else.

## Workflow

| Step | What happens | Where |
| --- | --- | --- |
| Configure | You enter the coordinator URL, and optionally the Perplexity/Gemini URLs and Drive folder. URLs are validated per platform; only existing conversations are accepted (`/c/<id>`, `/g/<gpt>/c/<id>`, `/search/<slug>`, `/app/<id>`). | `identity.ts`, `LoopConfigForm` |
| 1. Initialise | One setup message (with a reference marker) asks for a `research_config` JSON. It is sent once; "Initialize again" needs confirmation. | `protocol.ts` `initPrompt` / `parseInitReply` |
| Confirm | URLs or a folder **proposed by the coordinator** must be confirmed by you. URLs you typed always win. | `confirmConfig` |
| Session check | Each conversation is opened (an existing tab showing it is reused) and must show that exact conversation, signed in, with a message box. The Drive folder must be readable. A loop linked to a researcher pool checks the coordinator and every enabled pool researcher's conversation (by researcher ID) instead of its two configured agents, and the pool's Drive folder; see [M7 integration contract](M7-INTEGRATION-CONTRACT.md). | `checkSessions`, `checkPool` |
| 2. `Next` | Exactly `Next` is sent to the coordinator. | `stepCoordinator` |
| 3. Parse | The reply is parsed as `research_delegation` JSON, with a text fallback. Unknown agents, other conversation URLs or folders, reused research ids, rounds that do not increase, and over-long or excessive assignments are rejected. One automatic correction is requested; after that the loop waits for you. | `parseCoordinatorReply` |
| 4–5. Dispatch | Each agent's prompt goes into its own configured conversation. The prompt carries a header `[Research task <id> · round N · Agent · ref bia-…]` and instructions to publish a Google Doc with an exact name in the folder, then reply with a `publication_report` JSON block. Both agents run in parallel. | `agentPrompt`, `stepResearch` |
| 6. Monitor | Each conversation is watched on its own. A reply is complete when a new assistant message exists, generation has stopped, and the text and page have been quiet for a few seconds. | `ChatPage.inspect` |
| 7. Verify | Drive API, read-only. See below. | `DriveVerifier.ts` |
| 8. Barrier | `Next` is sent only when **every** assignment of the round has a verified document. | `stepResearch` |
| 9. Complete | `research_complete` stops dispatching and keeps the full history. | |

Coordinator text is data: nothing in a reply is executed, and only the parsed
fields above are used. Agents' replies are stored and shown, but never forwarded.

## Publication verification

Agents publish with their own Google Drive integration. The extension only
**reads** Drive, with your OAuth consent:

* `drive.metadata.readonly`, the default: names, folders, dates and sizes.
* `drive.readonly`, only if you choose "metadata and text": the document text,
  so a minimum length can be checked.

A document counts as verified only if all of these hold:

* It is in the configured folder, and it is not trashed and not a folder.
* It was modified after the assignment was sent (5 minutes of clock skew allowed).
* Its name is the expected file name, or contains both the research id and the agent's name.
* It is not already claimed by another assignment.
* It is not empty (with text checks: at least the configured number of characters).

The file id in the agent's report is checked first. If there is no usable
id, the folder is listed. Several matches are reported as ambiguous and left
to you. An agent's message that it uploaded the document is never enough on
its own (scenario G). If the document does not appear within the publication
wait, the assignment becomes "timed out". You can then:

* ask the agent to publish ("Ask … to publish");
* check Drive again;
* confirm the document yourself (recorded as *confirmed by you*, not as verified by the API).

### Capabilities and remediation (#41, `capabilities.ts`)

Each conversation keeps four capabilities. Each one is *unknown*,
*available*, *partial* or *blocked*, with the evidence and the time it was
observed (`LoopProject.capabilities`):

| Capability | Available when | Partial or blocked when |
|---|---|---|
| Drive publishing | A document was verified through the Drive API (documents you confirm yourself prove nothing about the agent) | Partial: no document by the deadline, or a reported document that was not found. Blocked: the agent reported it could not publish |
| Signed in | The page opened without a sign-in or CAPTCHA page | Blocked: a sign-in or CAPTCHA page |
| Usage limit | No limit notice once the cooldown is over | Blocked: a rate-limit or usage-cap notice holds new messages for a cooldown (30 min by default) |
| Page controls | The message box was found | Blocked: the message box is missing, so the site may have changed |

A blocked capability holds every new message to that conversation, and
blocked Drive publishing holds new research prompts to it. The turn is
marked blocked with the reason, and the owner decides: *Resume* re-checks
every blocked capability, and *Retry* re-checks the agent's own. Nothing is
resent automatically. The extension never uploads a substitute document.
Asking an agent to publish is a short follow-up that names the same research
id and assignment, not the full prompt again. It is limited to
`MAX_PUBLICATION_FOLLOWUPS` (2) per assignment; after that only the owner can
confirm the document or stop the round.

### Delivery gate for "Next" (#8): one model for every loop

The owner chose one receipt and register model for every loop (2026-12-19,
issue #8): the researcher-pool model of
`src/research/orchestration/deliveryReceipt.ts` and `registerGate.ts` (#97).
An unlinked two-agent loop runs through it as an implicit pool of two
(`src/research/loop/legacyPool.ts`). The earlier loop-only gate (#100,
`loop/deliveryGate.ts`, `loop/registerReconciliation.ts`) is retired; its
test oracles were ported (see the mapping below), and the history it stored
is still read.

Before the coordinator is asked for the next wave, the last dispatched wave
must be proven delivered. For an unlinked loop the gate runs in
`requestNext`, before an automatic continuation, and again just before a
pending `Next` is typed. A linked pool runs the same wave check inside its
register gate, after its receipts were sent to the coordinator. The gate
only reads. When it fails, `Next` is not sent and the loop waits for you
(`awaiting_user`). Nothing is resent or retried.

* **Implicit registry.** An unlinked loop's registry project is derived on
  the fly with the lossless legacy migration (`migrateLegacyLoopProject`).
  It is never stored, so there is no registry record and no IndexedDB
  schema change. Researcher IDs are the legacy keys (`perplexity`,
  `gemini`), never array positions. The registry project ID is the loop ID
  when that is a stable ID, otherwise `legacy-<loop id>`
  (`legacyRegistryProjectId`). The legacy `deliveryGate.register` becomes
  the pool's register mapping.
* **Frozen wave.** When a wave is dispatched, `LoopRound.poolWave` records a
  `RosterSnapshot` of the derived registry and the assignment IDs, before
  any prompt is typed. The wave ID is the coordinator's research ID. Required
  researchers are the agents the wave was dispatched to, plus
  `deliveryGate.requiredAgents` that are enabled at that moment. Disabling or
  adding an agent later does not change what the wave owes. Linked pools
  freeze `LoopWave.roster` when `Next` is prepared and
  `LoopWave.assignmentIds` when the wave is accepted.
* **Receipts.** Each verified document gets the unified `DeliveryReceipt`
  (`LoopAssignment.poolReceipt` for unlinked loops, `v2.receipt` for pools).
  It binds project, wave, assignment and researcher to the Drive file, its
  parent and ancestry, the authorised folder, the revision (`revisionKey`),
  the send time (`dispatchedAt`) and the method. With text checks it also
  holds the SHA-256 of the text (for re-checks), a normalised-text
  fingerprint (for duplicates) and whether the text names the marker (the
  research ID for unlinked loops). The text itself is never stored. Documents
  you confirm yourself get an owner-attested receipt.
* **Wave check** (`evaluateWaveDeliveries`). Each of these blocks `Next`:
  a required researcher with no assignment, an assignment added after the
  freeze or lost since, a required assignment with no receipt, a receipt
  bound to another project, wave, assignment, researcher or file, a revision
  older than the assignment, a file outside the authorised folder, the same
  file proving another assignment (this wave, an earlier wave or another
  project), or the same normalised text in two documents. Optional policy
  (`LoopConfig.deliveryGate`) adds more checks for unlinked loops.
  `requireIndependent` rejects owner-attested receipts. `requireContent` and
  `requireContentMarker` need the "content" verification mode. Pools always
  require independent, content-checked receipts that carry the marker.
* **Re-check** (`recheckReceipt`). Each Drive receipt's file is read again. A
  file that is missing, trashed, moved or unreadable blocks `Next`. For an
  unlinked loop a changed file blocks only with `pinRevision`, as before; a
  pool blocks on any content change. The verifier's `readPort()` is used,
  else the pool's Drive port. *Owner decision (PR #123 review,
  2026-12-19): keep this behaviour; an edited document blocks an unlinked
  loop only with `pinRevision`.*
* **Master register** (`runRegisterGate`, `#97` format, optional for
  unlinked loops, required for pools). The range is read-only and must have
  `evidence_id`, `assignment_id`, `wave_id`, `file_id`, `status` and
  `updated_at` columns. `project_id` is optional; rows naming another project
  are ignored. A receipt without evidence IDs (every unlinked-loop receipt)
  needs exactly one row with its assignment and file, for its wave, with an
  integrated status and a valid `updated_at`. Every receipt of earlier frozen
  waves must still be recorded (`historyReceipts`), and every row of the last
  snapshot that opened the gate must remain (`LoopProject.registerSnapshot`
  for unlinked loops). Each of these blocks `Next`: a missing, duplicate,
  conflicting or stale row, removed history, an invalid header, more than
  50,000 rows, or a register that cannot be read. With no Sheets port
  (`LoopEngineDeps.sheets`, else `orchestration.sheets`) a configured register
  blocks. The result is stored on the wave (`LoopRound.reconciliation`).
* **Legacy register header (unlinked loops only).** *Owner decision (PR #123
  review, 2026-12-19): unlinked loops accept both formats.* A register whose
  header has `research_id`, `agent` and `file_id` but not the six unified
  columns is mapped by `adaptLegacyRegister` (`legacyPool.ts`) into the
  unified form, then judged by the same `evaluateRegisterGate`. The optional
  legacy columns `assignment_id`, `round`, `evidence_id` and `project_id` are
  checked when present. Rows for files that are not this loop's deliveries
  are ignored. A row whose research ID, agent, assignment ID or round
  disagrees with the delivery counts as missing for that delivery and, in
  the current wave, as a conflicting row. A file recorded twice, or a reused
  or empty evidence ID, is a duplicate or schema problem. `project_id` may
  name the loop ID or its derived registry ID; any other value keeps the row
  out. The legacy format has no status or timestamp, so mapped rows count as
  integrated at read time. Linked pools still require the six columns.
* **Relay.** Pools send the receipts to the coordinator automatically
  (`receiptsMessage`) and enter the `reconciling` phase. Unlinked loops do
  not: their coordinators were not briefed on that message. *Owner decision
  (PR #123 review, 2026-12-19): keep the relay manual for unlinked loops; no
  new outbound message.* The first time the register gate fails for a wave,
  the timeline shows the same `receiptsMessage` text (IDs only) for you to
  relay.
* **Stored history.** Waves and receipts stored before the unification
  (`LoopRound.roster`, `LoopAssignment.receipt`) are kept unchanged. They
  are read through `frozenWaveOf` and `fromStoredReceipt` with their original
  binding (the loop project ID and the round ID). A receipt issued after the
  upgrade for such a wave takes the same binding. A wave persisted mid-wave
  resumes without advancing early and without resending
  (`research-loop-unified-gate.test.ts`, "migration safety").
* `DeliveryReceipt` is the runtime record. The exchange format `receipt.v1`
  (#56, `src/research/protocol/schemas.ts`) is separate. Mapping one to the
  other is follow-up work.

#### Guarantee mapping: retired #100 gate → unified model

| #100 guarantee (retired module) | Unified implementation | Ported test |
| --- | --- | --- |
| Frozen roster at dispatch; later config changes ignored (`freezeRoster`) | `freezeLegacyWave` → `RosterSnapshot` + assignment IDs | unit "freezes the dispatched assignments…", integration "a config change after dispatch…" |
| `roster_unassigned`, `unrostered_assignment`, `assignment_missing` | `evaluateWaveDeliveries` (same reasons) | unit "a required agent without an assignment…", "a rostered assignment that vanished…" |
| Pre-#8 rounds not gated | `legacyWaveInput` → undefined | unit "waves from before #8…" |
| `missing_receipt`, `mismatched_receipt` (project, wave, assignment, agent, file) | `evaluateWaveDeliveries` | unit "a missing receipt blocks…", "a receipt bound to another…" |
| `stale_receipt` with clock skew | `evaluateWaveDeliveries` (`dispatchedAt`) and `verifyDelivery` | unit "a stale revision…", integration "a tampered (stale) receipt…" |
| `wrong_folder` | `evaluateWaveDeliveries` (ancestry), `verifyDelivery`, `recheckReceipt` | unit "a document outside…" |
| `duplicate_file` (wave, earlier wave, other project) | `evaluateWaveDeliveries` (`projectDeliveries`, `otherClaimedFiles`) | unit "duplicates…", "a file proven in an earlier wave…" |
| `duplicate_content` (normalised text) | `textFingerprint` (`normalizedTextFingerprint`, same format) | unit "duplicates…" |
| `not_independent`, `content_unchecked`, `marker_missing` | `WaveDeliveryPolicy` | unit "policy…", integration "requireIndependent…" |
| `revalidate`: gone, trashed, moved, denied, changed (+ `pinRevision`) | `recheckReceipt` via `readPort()`; `pinRevision` kept for unlinked loops | unit "re-check before Next…", integration "moved out of the folder or trashed…", "pinRevision…" |
| Register: unreadable / no reader fails closed | `runRegisterGate` `access_denied`; engine blocks without a Sheets port | unit "an unreadable register…", integration "without Sheets access…" |
| Register: header checks, duplicate columns | `parseRegister` (six columns; `project_id` duplicates too) | unit "an empty register…" |
| Register: minimal legacy header `research_id, agent, file_id` (unlinked loops) | `adaptLegacyRegister` → `evaluateRegisterGate` | unit "legacy register format…", integration "the legacy register header…is accepted" |
| Register: row limit (50,000) | `REGISTER_MAX_ROWS` | unit "a register larger than the limit…" |
| Register: `missing_row`, `history_missing` | `missing`, `history_removed` (`historyReceipts`, snapshot) | unit "missing rows…", integration "history preserved" |
| Register: `duplicate_row` | `duplicate` (evidence-less receipt recorded twice; duplicate evidence IDs) | unit "duplicate and conflicting rows…", integration "recorded 2 times" |
| Register: `conflicting_row` (research id, agent, assignment, round) | `conflict` (assignment, file; the assignment ID names the researcher) and `stale` (wave) | unit "duplicate and conflicting rows…", integration "conflicting rows…" |
| Register: `missing_evidence`, `duplicate_evidence` | `schema` row error, `duplicate` | unit "evidence ids must be present and unique" |
| Register: rows of other projects ignored (`project_id`) | optional `project_id` column | unit "rows of another project are not counted" |
| `receiptRelayText` (IDs only) | `receiptsMessage` (automatic for pools, timeline relay for unlinked loops) | unit "relay text lists IDs only…", integration "Next waits until the register records…" |

Owner decisions on these changes (PR #123 review, 2026-12-19):

* **Register format:** unlinked loops accept both the #100 header and #97's
  six columns (see "Legacy register header" above). Linked pools require the
  six columns.
* **Receipts:** relay stays manual for unlinked loops, through the timeline;
  no automatic outbound message.
* **Edited documents:** unchanged. An unlinked loop blocks on an edit only
  with `pinRevision`; a pool blocks on any content change.

## Security and isolation

See [RESEARCH-LOOP-SECURITY.md](RESEARCH-LOOP-SECURITY.md) (#43) for the
trust-boundary map, cross-project isolation, audit and log redaction, and the
adversarial fixtures.

## Reliability: never send twice by accident

* **Write-ahead.** Every message is a `ChatTurn` stored before anything is
  typed: pending → submitting → submitted → replied. Other states are
  uncertain, timed out, failed and blocked.
* **Markers.** Every message except `Next` contains a marker `bia-<12 hex>`,
  derived from its idempotency key. After a crash or service-worker restart
  in the middle of a send, the conversation is searched for the marker:
  * if it is found, the message counts as sent;
  * if it is not, the turn becomes *uncertain* and you decide ("It was sent" / "It was not sent — send it").

  `Next` is matched by the message counts and the last user message instead.
* **Typing and sending.** The text is typed and read back. Send is clicked
  only if the box holds exactly the prompt. A click whose effect is unclear
  is never repeated automatically.
* **Dispatch ledger (#39, `dispatch.ts`).** Each turn also stores, when it
  is recorded:
  * a fingerprint of its exact text;
  * the `platform:key` of its conversation.

  Immediately before the write-ahead, the turn is refused (blocked, nothing
  typed) if the text no longer matches its fingerprint or the configured
  conversation is not the one it was prepared for. Every attempt is appended
  to `attemptLog`: not sent, sent, unclear, interrupted, found in history, not
  found after restart, refused, and each user decision. The first confirmation
  is kept in `ack`: `send_verified`, `page_confirmed`, `found_in_history` or
  `user_confirmed`. A pending turn whose log shows it may already have gone
  out (with no later user decision) becomes *uncertain* instead of being
  typed. Crash-after-send-before-ack is reconciled from the conversation for
  marked prompts and for `Next`, and is never replayed blindly.
* **Retries of answered prompts.** Retrying a prompt the agent already
  received (or answered with an error) needs your confirmation, and uses a
  new marker.
* **Persistence.** Everything is in IndexedDB (schema v4: `loopProjects`,
  `loopRounds`, `loopAssignments`, `loopTurns`, `loopEvents`). The engine is
  driven by:
  * a timer;
  * a `chrome.alarms` alarm every minute, which survives the worker being
    stopped;
  * `recover()` at startup.

  Steps are serialised per project.

## Failure scenarios

| | Scenario | Behaviour |
| --- | --- | --- |
| A | One agent finishes first | Its document is verified. The loop waits for the other; no `Next`. |
| B | Perplexity or Gemini conversation unavailable | That agent is set to *auth required* or *manual intervention*. The other continues. |
| C | Agent fails or shows an error | That assignment fails. "Retry" asks before resending a received prompt. |
| D | Malformed coordinator reply | One automatic correction request, then the loop waits for you. Nothing is dispatched. |
| E | Coordinator conversation changed or missing | The loop pauses. A new chat is never created and another conversation is never substituted. |
| F | Drive access fails | The project is blocked with the reason. "Connect Google Drive" grants access again. |
| G | Agent claims an upload that is not in Drive | Not verified. You get the follow-up, recheck and attest options. |
| H | Browser or worker restart | Recovery from stored state. Markers settle interrupted sends. |
| I | Login, CAPTCHA, rate limit | Detected on the page. The affected conversation pauses, and you are notified. |

## Dashboard (side panel → Loop)

* **Status and progress:** project, coordinator status and round, the next
  action, and per-agent cards (prompt, research, publication and
  verification status, document link).
* **Drive summary:** this round's expected, verified and missing documents,
  and the total verified across rounds.
* **Completion, history and timeline:** the completion summary, research
  history and the execution timeline.
* **Controls:**
  * Initialize, Start, Pause, Resume, Stop;
  * Retry Perplexity or Gemini, Ask coordinator again, Ask an agent to publish;
  * Verify Drive, Request Next manually (the barrier still applies);
  * resolve an uncertain send, confirm a document yourself;
  * open each conversation and the Drive folder;
  * Allow site access, Connect Google Drive.

Links written by models are clickable only if they point to
`docs.google.com` or `drive.google.com`.

### Operations panel (#40, `opsView.ts`, `OpsPanel.tsx`)

`view()` returns `ops`, which is derived only from the stored project,
rounds, assignments, turns and events. It is the same after a restart. It
shows:

* the coordinator generation (always 1: the panel does not read the registry yet; the "Coordinator rollover" card shows a linked loop's active generation, #31);
* each conversation's state: idle, sending, waiting for reply, needs you,
  blocked, usage-limit cooldown or disabled, with its capabilities (#41) and
  current problem;
* the wave's progress by assignment status;
* Drive verification counts: verified by the API, verified with text, and
  confirmed by you;
* warnings and errors from the current wave only (older ones are history);
* a *stale* flag when a running loop records nothing for 10 minutes.

Commands go through `loopCommand`: start, pause, resume, stop, one wave and
continuous. Each returns an acknowledgment with the status before and after.
Each carries the status the panel showed (`expectedStatus`), and a command
from a stale view is refused. This check runs just before the command and is
advisory, not a lock; each command is still serialised per project.

*Continuous* needs a limit (1–100) on automatically started rounds. When it
is reached, the loop waits for the owner. *Request Next* or *Start* starts
the budget again. Projects created before this feature keep unbounded
continuation until the mode is set. *Emergency stop* (`loopEmergencyStop`)
stops every unfinished loop. Nothing more is sent; work already running on
the platforms continues there.

### Session tabs (#66, `SessionTabPlan.ts`, `sessionTabs.ts`, `SessionTabsPanel.tsx`)

*Session tabs* opens each configured conversation in its own browser tab.
Opening a tab only navigates. It never types, sends a prompt, records a chat
turn, takes a dispatch slot or starts the loop. The only page read is a
check for a sign-in page or CAPTCHA.

* **Planner** (`planOpenSessions`, pure): opens one session, all enabled
  sessions of a project, or all enabled projects. It takes any number of
  sessions per provider, with roles (coordinator or researcher). It reuses
  the identity checks in `identity.ts`: HTTPS, a known provider host, an
  existing conversation and the right provider. Where the URL carries the
  account (Gemini `/u/N/`), it checks that too. If any session in scope is
  invalid, uses the wrong account, is a duplicate, shares a conversation
  with another active project, or matches several open tabs, the planner
  refuses the whole batch. Disabled sessions and archived or finished
  projects are skipped, except when the owner explicitly asks for one
  session. An existing tab on the exact conversation is reused (and focused
  for a single open when background opening is off). *Force new tab* works
  only for an owner request. Automatic opening never adds a second tab on a
  conversation. Batches of more than 6 new tabs need the owner to confirm the
  preview, and the hard cap is 30. Automatic triggers (save, restore) cannot
  confirm a batch.
* **Executor** (`SessionTabService`): it opens tabs through `TabManager` in
  the background, without making them the agent's working tab, and checks
  the domain policy again before each tab. A tab that lands elsewhere,
  shows a sign-in page or CAPTCHA, or later leaves its conversation is
  marked *needs attention*. Such a session is paused for opening and is not
  reopened automatically. Closing affects only tabs the extension opened
  that still show their conversation. Tabs the user opened, and unrelated
  tabs, are never closed.
* **Associations** (`chrome.storage.local`, key `loop.sessionTabs`, local
  only) map project and session to a tab. They store a non-reversible
  conversation reference, not the URL. A closed tab marks the session
  *missing*. After a restart, tabs Chrome restored are adopted by URL.
  Missing tabs are reopened only with *Restore missing tabs*. When a
  session's conversation changes (an edited link, or accepting the
  coordinator's proposed configuration), the association moves to the new
  conversation and the old tab is left open.
* **Grouping** uses `chrome.tabs.group`, which needs no extra permission.
  Groups have no title, because a title needs the `tabGroups` permission,
  which the manifest does not request. No manifest permission was added.
* **Preferences** are stored locally, set by the owner under *Session tabs →
  Tab preferences*, and default to the conservative values:
  `autoOpenOnSave: false`, `reuseExistingTabs: true`, `groupByProject:
  false`, `restoreMissingTabs: false`, `openInBackground: true` and
  `startAuthorizedResearch: false`. A project's own *Open configured
  conversations on save* choice overrides `autoOpenOnSave`.
  `startAuthorizedResearch` only shows a *Start authorized research* button.
  The button appears once every gate in `authorizedStartGate` passes: the
  project is initialised, the proposed configuration is accepted, the loop
  is draft or paused with nothing blocked, a round budget is set (one wave
  or a continuous limit), and every enabled session's tab is open on its
  conversation. The owner still clicks the button, and the engine checks
  everything again.
* **Requests**: the UI calls `loopTabs*` messages. Only the extension's own
  pages are accepted, never web pages, and previews returned to the UI
  contain no URLs.

**Unlinked loops** keep their fixed roster (one coordinator, one
Perplexity, one Gemini). `loopSessionTabProjects` maps it into the generic
session list, unchanged.

**Loops linked to a researcher pool** (`orchestrationLink.ts`, #28/#29) are
planned from the registry instead (`sessionTabPool.ts`):

* `poolSessionTabProject` (pure) maps the registry project to the planner's
  session list. The list holds the **active** coordinator generation, under
  the stable session ID `coordinator` and labelled with its generation, and
  every researcher that has a conversation. Any number of researchers per
  provider is allowed. Each researcher's session ID is its stable researcher
  ID, and the row shows its label, provider, owner-written role and
  enabled flag. A Gemini account binding (`/u/N`) becomes the planner's
  account check. Archived coordinator generations and removed researchers
  are never in the list. Disabled researchers are listed but skipped. A
  finished loop or an archived pool is archived for tab purposes. If the
  pool no longer exists, nothing is opened.
* `sessionTabProjectsFor` reads the registry (and the rollover state) every
  time a plan is made. A committed rollover or an edited roster is therefore
  picked up without any new event or coupling. It only reads: it never
  acquires a lease, bumps a fencing token, enqueues scheduler work or sends
  text. Tests check that lease, scheduler, rollover and registry state are
  unchanged after opening, restoring, saving and closing pool tabs.
* **Coordinator rollover (#31).** While a rollover for the pool is not in a
  terminal state, the coordinator is *held*. Opening or focusing its tab is
  refused for every trigger, even an explicit forced open, with the reason
  "A coordinator rollover is in progress". Researchers still open. This
  keeps a tab from racing the rollover's capture of the new conversation.
  Once the rollover activates the new generation, the next reconcile (run
  before every open and every dashboard status request) moves the
  `coordinator` association to the new conversation. If exactly one tab
  already shows it, that tab is adopted (not owned). Otherwise the
  association becomes *missing* and opens on the next open or restore. The
  archived generation's tab is kept in the association's `previous` list.
  It is never reopened, navigated or closed by restore, save or open. Only
  an explicit *Close tabs opened by the extension* closes it, and only if
  the extension opened it and it still shows that generation. A rolled-back
  rollover releases the hold, and generation 1 stays.
* The dashboard shows each pool session's stable ID, its role (with the
  generation for the coordinator), its provider and a *Held* note during a
  rollover. The start gate lists a held coordinator as not ready. The bulk
  preview still needs confirmation above 6 new tabs.

Tests: `tests/unit/session-tab-pool.test.ts` (adapter and held planner) and
`tests/integration/session-tabs-pool.test.ts`. The integration tests cover
1 coordinator + 4 Perplexity + 4 Gemini, expansion to 6 + 6, a disabled
and a removed researcher, two linked projects with identical researcher IDs
next to an unlinked loop, a rollover moving the association, a refusal
during the freeze and a rollback, restart recovery, the status route, and
no lease, scheduler or sent-text side effects. `tests/e2e/session-tabs.spec.ts`
opens a linked 2 + 2 pool through the real extension against local mock
pages. All of this is mock-only, with no live certification.

### Coordinator rollover of a linked loop (#31, `coordinatorRollover.ts`, `CoordinatorRolloverCard.tsx`)

Owner-initiated only. `LoopRollover` drives `RolloverManager` under the
engine's per-loop lock (`ResearchLoopEngine.withLoop`):

* **start** records the intent (open assignments, wave counters, old URL).
  While it is not terminal, `stepTurn` types nothing new for the loop
  (`rolloverHolds`), "Next" and the receipts are held, and work already
  sent continues to be read and verified. Refused while a coordinator
  message is submitting, submitted or uncertain.
* **capture** takes the link the owner pasted (an existing ChatGPT `/c/`
  conversation used by no project) and fixes the handoff: the rendered
  master prompt plus the bounded recovery handoff, fingerprinted.
* **confirm** takes the reply the owner pasted. `checkReady` requires one
  `coordinator_ready` object with this project ID, the handoff nonce and
  the protocol version. One compare-and-set save activates the new
  generation and archives the old one.
* **adopt** (also run by `recover()` at worker start, before the engine)
  sets the loop's coordinator to the active generation, marks it briefed,
  re-addresses never-typed coordinator messages (same text and marker,
  resealed), and marks messages sent to the old conversation and never
  answered as failed, so the owner decides whether to ask again.

Context exhaustion (`detectContextExhaustion`) on a linked loop's
coordinator page blocks that message and records
`orchestration.rolloverProposal`; it never starts a rollover.

Tests: `tests/integration/research-loop-rollover.test.ts` (owner flow,
mid-wave freeze, a restart after every transition and inside activation,
wrong project, wrong nonce, invalid links, a lost compare-and-set, cancel,
context exhaustion), `tests/unit/loop-rollover-card.test.tsx` and
`tests/e2e/coordinator-rollover.spec.ts`.

## Phases and tests

| Phase | Content | Tests |
| --- | --- | --- |
| 7.1 | Types, IndexedDB v4, conversation identity, setup prompt and config parsing, project initialisation | `loop-protocol.test.ts`, `research-loop.test.ts` (initialisation) |
| 7.2 | Delegation protocol (JSON and text fallback), corrections | `loop-protocol.test.ts` |
| 7.3 | Content-side chat pages for the three platforms (inspect, insert, submit) | `loop-chat-page.test.ts` |
| 7.4 | Dispatch and monitoring through `BrowserChatDriver` (TabManager, NavigationController, ContentBridge, domain policy) | `research-loop.test.ts` |
| 7.5 | Drive verification (read-only scopes) | `research-loop.test.ts` |
| 7.6 | Barrier, rounds, completion, automatic continuation | `research-loop.test.ts` |
| 7.7 | Loop dashboard | e2e |
| 7.8 | Failure handling and recovery, end-to-end demonstration | `research-loop.test.ts`, `tests/e2e/research-loop.spec.ts` |
| #8 | Unified delivery gate for Next on #97's model: frozen wave, receipts, Drive re-check, master register; legacy loops as a pool of two; migration safety; oracles on a legacy loop and a pool | `unified-delivery-gate.test.ts`, `research-loop-unified-gate.test.ts`, `research-loop-pool.test.ts` |

Phases 7.1–7.6 were built and tested together, then committed together.

The end-to-end demonstration runs the real extension against three local
mock chat pages and a mock Drive API (`tests/e2e/mockChat.mjs`):

* the setup message, the configuration confirmation, two rounds and completion;
* only the three configured conversations used;
* `Next` sent only after both documents of the round existed;
* a claim-only agent holding the loop until the document is really published.

Automated tests never send prompts to real accounts.

## Limitations

* The selectors have not been validated against the live sites; see above.
* One assignment per agent is in flight at a time; extra assignments for the
  same agent in a round are sent one after another.
* Publication is by the agents' own Drive integrations. The extension cannot
  make them publish; it can only ask, then verify.
* Delivery gate (#8): there is no settings UI for `deliveryGate` yet. It is
  set through `LoopConfigInput.deliveryGate`. An unlinked loop's register is
  read through the pool's Sheets port, which the background worker wires.
  Receipts of unlinked loops are not sent to the coordinator automatically
  (owner decision); the timeline shows the text to relay. No live Drive or Sheets validation.
* A loop runs only while Chrome is open. The minute alarm resumes it after
  the worker sleeps, but not after Chrome is closed.
