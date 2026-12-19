# Benchmark and evaluation scenario catalog (#58)

Status: catalog of reproducible synthetic scenarios. **Executed** means the test exists and was observed passing at the stated commit with `npm test` (or the `bench:*` script named in the row for performance). **Proposed** means no test exists yet. Nothing here is live certification: no real provider, OAuth or Drive run is recorded. Related: #42 (end-to-end certification), [testing](TESTING.md), [performance](PERFORMANCE.md), [provider compatibility](PROVIDER-COMPATIBILITY.md).

Machine-readable source: [`tests/benchmarks/catalog.json`](../tests/benchmarks/catalog.json). [`tests/unit/benchmark-catalog.test.ts`](../tests/unit/benchmark-catalog.test.ts) checks the following:

- every executed scenario names an existing test file and a test-name substring found in it, plus a full commit SHA, date and passing result;
- proposed scenarios have no test or execution record and link an issue;
- every TESTING.md risk maps to an executed scenario;
- this table lists exactly the catalog's ids and statuses.

## Execution environment

| Field | Value |
|---|---|
| Base commit | `e4aa2bf084181b89da76928f81368d7c0c7d4ee2` (pre-existing tests: full suite 59 files / 764 tests passed, 2026-12-19) |
| New tests | executed at the commit that added them on this branch (SHA per row) |
| Node / npm | v22.23.5 / 10.9.9 |
| OS / CPU | Linux 6.18 x64, Intel(R) Xeon(R) Processor @ 2.10GHz, 4 vCPUs |
| Runner | Vitest 5.1.2 (jsdom for unit/integration, node for perf) |
| Not executed | Playwright e2e specs (not run for this catalog; no e2e scenario is marked executed) |

## Oracle and failure taxonomy

An **independent oracle** is evidence produced outside the code under test: a fake's own record (submission log, Drive listing, adapter call count, audit entries) or a fixture's expected value. The code's own status report is never the oracle. Failure modes are grouped by consequence:

| Class | Examples |
|---|---|
| Duplicate side effect | resend after restart, duplicate Drive upload, duplicate Next |
| Wrong target | ambiguous element, mismapped column, other project's file or conversation |
| False progress | claimed but missing document, stale artifact, delivery treated as accuracy |
| Leak | password, private URL or message text in logs or model context |
| Policy bypass | injected instructions acted on, consent skipped, CAPTCHA/quota bypass |
| Starvation / unbounded work | a session or project never scheduled, unbounded traversal |
| Drift | provider markup or API changes that silently break detection |

## TESTING.md risks → tests

| Risk (TESTING.md) | Scenario ids |
|---|---|
| Prompt injection | SEC-001, SEC-002, SEC-003 (gap: SEC-007) |
| Ambiguous target | DOM-001 |
| Restart during external write | NAV-002, DRV-004, REC-001, REC-002, REC-003, REC-004 (gap: REC-005, REC-006) |
| Spreadsheet header drift | DRV-005 |
| Stale research artifact | DRV-001, DRV-003 |
| Vision consent denied | SEC-006 |

## Scenarios

| ID | Component | Scenario | Test (file — name) | Independent oracle | Expected failure mode | Coverage | Status |
|---|---|---|---|---|---|---|---|
| NAV-001 | navigation | Navigation waits for load completion and reports the final URL | `tests/integration/navigation-and-bridge.test.ts` — “waits for the load to complete and reports the final URL” | Fake tab events: final URL equals the fake tab URL after the complete event | Reports success before load, or a stale URL | integration | executed (e4aa2bf, npm test) |
| NAV-002 | navigation | Working tab survives a service-worker restart | `tests/integration/navigation-and-bridge.test.ts` — “persists the working tab across instances (service worker restarts)” | Second controller instance reads the stored tab id | Lost tab binding after MV3 restart | integration | executed (e4aa2bf, npm test) |
| NAV-003 | navigation | Restricted pages refused without injection | `tests/integration/navigation-and-bridge.test.ts` — “refuses restricted pages without attempting injection” | No scripting call recorded by the fake | Injection into chrome:// or store pages | integration | executed (e4aa2bf, npm test) |
| DOM-001 | dom | Ambiguous target refused with candidates | `tests/unit/element-locator.test.ts` — “refuses ambiguous targets with candidate list” | Locator returns an ambiguity error listing every candidate | Arbitrary element chosen | unit | executed (e4aa2bf, npm test) |
| DOM-002 | dom | Password values never exposed in snapshots | `tests/unit/element-locator.test.ts` — “never exposes password values” | Snapshot text does not contain the fixture password | Secret leaked to model context | unit | executed (e4aa2bf, npm test) |
| DOM-003 | dom | Frame reading capped by count, depth and elements | `tests/unit/frames.test.ts` — “caps frames, depth and elements” | Element and frame counts at or below caps on a deep synthetic frame tree | Unbounded traversal | unit | executed (e4aa2bf, npm test) |
| DOM-004 | dom | Approval revalidated against navigation and changed elements | `tests/unit/approval-revalidation.test.ts` — “rejects a different, missing, hidden or newly disabled element” | Revalidation result is a rejection for each mutated fixture | Approved action executed on a different element | unit | executed (e4aa2bf, npm test) |
| PRV-001 | providers | Chat page inspection per platform (synthetic markup) | `tests/unit/loop-chat-page.test.ts` — “inspects messages and the composer” | Message and composer counts match the fixture markup for ChatGPT, Perplexity and Gemini | Selector drift: composer or messages not found | unit | executed (e4aa2bf, npm test) |
| PRV-002 | providers | Send refused unless the box holds the exact prompt | `tests/unit/loop-chat-page.test.ts` — “refuses to click Send when the box does not hold the exact prompt” | No click when the composer text differs | Partial or altered prompt sent | unit | executed (e4aa2bf, npm test) |
| PRV-003 | providers | Sign-in, CAPTCHA and quota pages detected, never treated as ready | `tests/unit/loop-chat-page.test.ts` — “detects sign-in pages, CAPTCHAs and error banners” | Blocker kind equals fixture kind | Automation continues on a blocked page | unit | executed (e4aa2bf, npm test) |
| PRV-004 | providers | API adapter: uncertain result never retried | `tests/unit/research-adapters.test.ts` — “returns uncertain, without retrying, when the request may have reached the server” | Mock fetch call count is 1 | Duplicate paid request | unit | executed (e4aa2bf, npm test) |
| PRV-005 | providers | Compatibility matrix in sync with evidence | `tests/unit/provider-compatibility.test.ts` — “keeps the documented table in sync with the JSON source of truth” | Rendered table equals the doc; cited tests exist | Undated or invented compatibility claims | unit | executed (e1aaa1f, npm test) |
| DRV-001 | drive | Stale or misplaced document does not satisfy a round | `tests/integration/research-loop.test.ts` — “matches documents to the research id and agent, never an older or misplaced one” | Fake Drive listing: only the new file in the folder is verified | Round advances on an old document | integration | executed (e4aa2bf, npm test) |
| DRV-002 | drive | Claimed but missing document holds the loop | `tests/integration/research-loop.test.ts` — “does not count a document the agent only claims to have uploaded” | Fake Drive has no file; assignment stays unverified | Agent claim accepted as delivery | integration | executed (e4aa2bf, npm test) |
| DRV-003 | drive | Report artifact identity rejects stale rounds and other projects | `tests/unit/research-artifact-identity.test.ts` — “rejects stale rounds, other projects, other reports, other coordinator turns, duplicates and unlabelled files” | App-property labels compared field by field | Wrong file adopted as this report | unit | executed (e4aa2bf, npm test) |
| DRV-004 | drive | Report upload never repeated on unclear writes | `tests/integration/research-publish.test.ts` — “never repeats a write: 503, timeouts and network errors are uncertain” | Mock fetch upload count is 1 | Duplicate Drive files | integration | executed (e4aa2bf, npm test) |
| DRV-005 | drive | Spreadsheet header drift pauses writes | `tests/integration/table-jobs.test.ts` — “pauses before the next row when a column is inserted, then writes under the confirmed mapping” | Fake sheet values: no write under the shifted column before confirmation | Write to a mismapped column | integration | executed (e4aa2bf, npm test) |
| ROL-001 | rollover | Coordinator recovery document rules (contract only) | `tests/unit/research-protocol-schemas.test.ts` — “rejects negative fixture %s with the documented reason” | Validator rejects generation skips, missing activation time and reused successor | Rollover activates an unverified or duplicate successor | unit | executed (c827e95, npm test) |
| ROL-002 | rollover | Coordinator rollover mid-cycle preserves pending assignments and blocks duplicate Next | `tests/integration/research-loop-rollover.test.ts` — “mid-wave: no new researcher prompt and no receipts while frozen; pending work is carried and sent once after activation” | Fake world: no Next to either coordinator until pending work reconciled; researcher ids unchanged | Duplicate Next or lost assignments | integration | executed (4e3382b, npm test) |
| ROL-003 | rollover | Successor private URL captured from the browser, never invented | — (gap; #31, #32) | Captured URL equals the fixture page URL | Invented or public link | unit | proposed |
| SEC-001 | security | Prompt injection in page content stays inside the untrusted block | `tests/unit/agent-reasoning.test.ts` — “puts every page-derived string inside the untrusted block” | Prompt structure: page text only inside the untrusted markers | Page text changes agent policy | unit | executed (e4aa2bf, npm test) |
| SEC-002 | security | Approval rejection after injected instructions becomes a question | `tests/integration/orchestrator.test.ts` — “turns an approval rejection (e.g. after page-injected instructions) into a question, never a workaround” | No further action recorded by the fake controller | Agent works around a rejection | integration | executed (e4aa2bf, npm test) |
| SEC-003 | security | Coordinator reply instructions outside the schema ignored | `tests/unit/loop-protocol.test.ts` — “never reads instructions outside the schema” | Parsed delegation contains only schema fields | Model output executed as instructions | unit | executed (e4aa2bf, npm test) |
| SEC-004 | security | Cross-project isolation of conversations and Drive files | `tests/integration/research-loop-security.test.ts` — “a document verified for one project never counts for another, even in the same folder” | Second project stays unverified with the same fake file | Evidence reused across projects | integration | executed (e4aa2bf, npm test) |
| SEC-005 | security | Audit log carries no private URL or message text | `tests/integration/research-loop-security.test.ts` — “audit entries carry no private conversation URL and no message text” | Audit entries searched for the fixture URL and prompt text | Private data in logs | integration | executed (e4aa2bf, npm test) |
| SEC-006 | security | Vision consent required before screenshot transfer | `tests/integration/vision.test.ts` — “is not offered without screenshot consent or a vision-capable model” | Tool list lacks the look tool without consent | Screenshot sent without consent | integration | executed (e4aa2bf, npm test) |
| SEC-007 | security | Adversarial multilingual prompt injection inside research replies | — (gap; #43) | Parsed assignments and receipts unchanged by injected text | Injected instruction changes destination or dispatch | unit | proposed |
| REC-001 | recovery | Crash after send: reconciled from history, never retyped | `tests/integration/research-loop-dispatch.test.ts` — “crash after a marked prompt was sent, before it was acknowledged: reconciled from history, never typed again” | Fake conversation has exactly one copy of the prompt | Duplicate send after restart | integration | executed (e4aa2bf, npm test) |
| REC-002 | recovery | Crash with no trace: uncertain until a person decides | `tests/integration/research-loop-dispatch.test.ts` — “crash with no trace of the message: uncertain; only a person can release it, and that is logged” | Turn state uncertain; submit count unchanged | Blind resend | integration | executed (e4aa2bf, npm test) |
| REC-003 | recovery | Workflow run survives restart; interrupted side effect needs a person | `tests/integration/workflow-runs.test.ts` — “survives a restart: completed steps stay settled, the interrupted side effect needs a person” | Checkpoint store contents after simulated restart | Side effect repeated | integration | executed (e4aa2bf, npm test) |
| REC-004 | recovery | M6 orchestrator recovers without resending | `tests/integration/research-orchestrator.test.ts` — “recovers after a restart without re-sending what may have been sent” | Adapter call count unchanged after recover() | Duplicate API request | integration | executed (e4aa2bf, npm test) |
| REC-005 | recovery | MV3 service-worker suspension mid-step in real Chromium | — (gap; #42, #59) | Mock chat server log: one submission per turn after the worker restarts | Duplicate or lost turn after suspension | e2e | proposed |
| REC-006 | recovery | Concurrent IndexedDB writes from two extension contexts | — (gap; #42) | Final records equal one of the serial orders; no lost update | Lost update or torn record | integration | proposed |
| PRO-001 | protocol | Versioned protocol documents: unknown versions rejected | `tests/unit/research-protocol-schemas.test.ts` — “rejects negative fixture %s with the documented reason” | Fixture expectError substring in validator errors; schema files structurally agree | Unknown version read best-effort | unit | executed (c827e95, npm test) |
| QLT-001 | quality | Duplicate, unsupported, stale, conflicting and unresolved claims | `tests/unit/research-quality.test.ts` — “covers duplicate, unsupported, stale, conflicting and unresolved scenarios” | Expected statuses in fixture files | Delivery treated as accuracy; unresolved shown as supported | unit | executed (0d2e591, npm test) |
| QLT-002 | quality | Independent re-reading of cited quotes in sources | — (gap; #7, #62) | Quote found or not found in the served page text | Fabricated quote counted as support | e2e | proposed |
| PRF-001 | performance | Dispatch scheduler bounded work and fairness at roster 2/8/32/128 | `tests/perf/loop-scale.perf.test.ts` — “every assignment sent once, cap held, no session starved” | Adapter call log: one call per assignment, peak concurrency ≤ 3, k-th start within k·N | Duplicate sends, cap exceeded or starvation | perf | executed (184575b, npm run bench:loop) |
| PRF-002 | performance | Loop engine round-robin across 1/4/16/64 projects | `tests/perf/loop-scale.perf.test.ts` — “every project completes with exactly the expected sends, round-robin steps” | Fake world submission counts per conversation; step tick gaps | Starved project or extra sends | perf | executed (184575b, npm run bench:loop) |
| PRF-003 | performance | Expanded roster: 4 and 10 agents per provider in one project | — (gap; #28, #35, #42) | Per-agent send counts and wave barrier outcome | Fixed two-agent roster cannot express it | integration | proposed |
| PRF-004 | performance | Service-worker restart recovery over fake-indexeddb at 1/8/32/64 projects | `tests/perf/sw-recovery.perf.test.ts` — “interrupted sends reconciled, nothing resent, uncertain held until a person decides” | Fake world insert/submit counts unchanged during recover(); turn states after the first tick; one copy of each prompt per conversation at completion | Blind resend after restart, uncertain turn released without a person, paused or unrecovered project | perf | executed (02f0d2a, npm run bench:recovery) |
| PRF-005 | performance | Loop store latency on fake-indexeddb at 1/8/32/64 projects and at the event cap | `tests/perf/indexeddb-latency.perf.test.ts` — “records round-trip; latency recorded” | Records read back per project; exactly 2 000 events kept, oldest dropped | Lost records or unbounded event history | perf | executed (02f0d2a, npm run bench:idb) |
| PRF-006 | performance | Session tabs open and reuse N projects × 3 mock conversations in Chromium (opt-in) | `tests/e2e/perf-session-tabs.spec.ts` — “session tabs: time to open N projects × 3 mock conversation tabs” | loopTabsOpen counts (opened 3N, then reused 3N); open mock tabs in the browser context; empty mock server log | Tab not opened or duplicated, or a message sent while opening | e2e | executed (02f0d2a, BENCH_E2E=1 npm run bench:tabs) |
| PRV-006 | providers | Authorized live provider smoke (ChatGPT, Perplexity, Gemini) | — (gap; #5, #42, #55) | Owner-reviewed observed vs expected outcome per capability | Selector drift or provider restriction | live | proposed |
| DRV-006 | drive | Real OAuth scopes and Drive content verification | — (gap; #5, #37) | Drive API read-back by the owner | Scope or content mismatch on the real API | live | proposed |

## Gaps (proposed work)

Rollover successor capture (ROL-003) and the expanded roster (PRF-003) depend on #31 and #28/#35. The MV3 suspension and concurrent-write scenarios (REC-005/006) need new harnesses; PRF-004 simulates the restart in Node over fake-indexeddb, which does not replace REC-005 in real Chromium. Live provider and Drive scenarios (PRV-006, DRV-006) require owner authorization under [real-service certification](REAL-SERVICE-CERTIFICATION.md) and stay proposed until that evidence is recorded.
