# Operations: install, configure and recover

Operator runbook. Build details are in [development](DEVELOPMENT.md); research loop behaviour is in [research loop](RESEARCH-LOOP.md). Every value below is fictional. Never copy real URLs, keys, folder IDs or prompts into GitHub, logs or screenshots ([privacy](../PRIVACY.md)).

## 1. Local install (fresh setup)

1. Prerequisites: Node.js 22+, npm 10+, Chrome/Chromium 116+.
2. `npm ci` (lockfile-reproducible), then `npm run build`. Output is `dist/`.
3. `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select `dist/`.
4. Pin the extension and click its icon to open the side panel.
5. Smoke check with synthetic data: open `https://example.com` and grant access for that site only (section 2). With a model provider configured (section 3) and page-text consent on, ask the agent to read the page heading and check the task card shows the extraction with its verification status.

After rebuilding, click the reload icon on the extension card. Use a dedicated Chrome profile for testing so real sessions and test data stay separate.

## 2. Permissions and consent

Install grants only `sidePanel`, `storage`, `scripting`, `activeTab`, `tabs` and `alarms` (see `extension/manifest.json`). Everything else is requested at use time from a click in the panel:

| Request | When | How to withdraw |
|---|---|---|
| Site access (one origin, or all sites) | "Access needed for <site>" → **Allow on <site>** | `chrome://extensions` → Details → Site access |
| `identity` + Google API hosts | **Connect Google** | **Disconnect** in the panel (revokes the token), then remove the extension's access in your Google account settings |
| Provider host | **Save** on the model provider | Remove the provider or its site access |
| Page text to model | Agent consent toggle | Turn it off; checked before every task |
| Screenshots to model | Separate toggle, off by default | Turn it off |

Sensitive actions require approval in every mode. See [security](SECURITY.md) for the full list.

## 3. Fictional configuration example

| Setting | Example value (fictional) |
|---|---|
| Model provider base URL | `https://llm.example.com/v1` |
| Model | `example-model-small` |
| API key | `sk-example-not-a-real-key` (stored in `chrome.storage.local`, never in `sync`) |
| Google OAuth client ID | `000000000000-example.apps.googleusercontent.com` |
| Research loop coordinator | `https://chatgpt.com/c/00000000-0000-0000-0000-000000000000` |
| Perplexity researcher | `https://www.perplexity.ai/search/example-slug` |
| Drive folder | `example-folder-id` |

Conversation URLs must point to conversations that already exist in your own signed-in session; the loop never creates conversations or public links. Real values stay in local extension storage only.

## 4. Backup and restore

What exists today (verified in `src/background/dataRoutes.ts`, `src/workflows/WorkflowRunner.ts` and the research report panel):

| Data | Export | Import / restore |
|---|---|---|
| Local tables | CSV per table (`tableExport`, formula-guarded) | CSV import (`tableImport`) creates a new table |
| Workflow runs | JSON per run (`wfRunExport`, format `browser-agent-workflow-run` v1) | None; export is for review |
| Workflow definitions | — | Publish a definition JSON (`wfPublish`) |
| Research (M6) reports | **Download .md** or publish to Drive | None |
| Settings, provider config, API keys | None | Re-enter manually |
| Research loop projects, rounds, turns, events | None | None |
| Audit log, tasks | None | None |

There is **no full backup/restore** of extension state. Proposed requirements for owner-controlled export/import with warnings are in [privacy](../PRIVACY.md) and #44; do not treat them as implemented. Until then:

* Keep the loop configuration (URLs, folder) in a local note outside the repository so it can be re-entered.
* Exports may contain research or table content: store them locally, never in issues or CI.
* Removing the extension deletes its storage. Chrome profile backups are outside this project's control.
* After any restore by re-entry, run **Initialize** only if the coordinator needs the setup message, and check every conversation with the session check before **Start**.

## 5. Coordinator rollover

**Loops linked to a researcher pool (#31):** use the dashboard's **Coordinator rollover** card.

1. **Start coordinator rollover.** Refused while a coordinator message is in flight or unconfirmed. Nothing new is typed for the loop until the rollover ends; pending work, wave IDs and the old URL are kept.
2. Create a new private ChatGPT conversation yourself and paste its link (an existing `/c/` conversation that no project uses).
3. Paste the shown handoff into that conversation and send it yourself, then paste the coordinator's whole reply. It must echo the project ID and the nonce.
4. On success the new generation is active and the old one archived. **Resume** the loop: a held "Next" or receipts message goes to the new coordinator once. A message already sent to the old conversation is marked failed; use **Ask coordinator again** if it should go to the new one.
5. **Cancel rollover** at any point keeps the old coordinator. A reply naming another project, three bad replies or a concurrent registry change also roll back.

When the ChatGPT page reports a full conversation, a linked loop waits for you and the card shows the proposal; it never starts a rollover by itself. The operations panel still shows generation 1; the rollover card shows the active generation.

**Unlinked loops** use the manual procedure with existing controls:

1. **Pause** the loop. Configuration cannot change while it is running.
2. Resolve every outstanding coordinator message (submitting, submitted or uncertain). `updateConfig` refuses to swap a conversation that still has a message in flight.
3. In your own browser, open a new private conversation with the provider and paste your master prompt plus a short recovery summary (current round, pending assignments). Keep the old URL in your local note.
4. Update the coordinator URL in the loop configuration. The dashboard logs a warning that the new conversation is not initialised.
5. Use **Initialize again** (requires confirmation) only if the new conversation needs the setup message, then run the session check and **Resume**.

Researcher conversations and round history are unchanged. Turns prepared for the old conversation are refused by the dispatch ledger rather than typed into the new one (`intentProblem` in `src/research/loop/dispatch.ts`).

## 6. Recovery decision tree for uncertain submissions

Aligned with `src/research/loop/dispatch.ts` and [research loop reliability](RESEARCH-LOOP.md#reliability-never-send-twice-by-accident). The extension never resends blindly; a person decides.

```text
Turn not settled after crash / restart / unclear click
│
├─ Has an acknowledgment (send_verified, page_confirmed, found_in_history, user_confirmed)?
│     └─ yes → treated as sent. Do nothing; wait for the reply.
│
├─ Marked prompt: was the bia-… marker found in the conversation on recovery?
│     └─ yes → counts as sent (found_in_history).
│
├─ Otherwise the turn is UNCERTAIN. Open the conversation yourself and look:
│     ├─ The message is there            → choose "It was sent".
│     ├─ The message is definitely absent → choose "It was not sent — send it".
│     │                                     (Nothing is typed before this decision.)
│     └─ You cannot tell (page not loading, signed out, quota/CAPTCHA page)
│                                          → leave it uncertain. Fix sign-in or wait;
│                                            do not choose either option yet.
│
└─ Turn refused (blocked) because the text or conversation changed since it was recorded
      → check configuration, then prepare/retry it explicitly. It was not sent anywhere.
```

Retrying a prompt that the agent already received requires confirmation and uses a new marker. Never edit IndexedDB records by hand to force a state.

## 7. Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| "Access needed for <site>" | No host grant | Allow on that site from the panel |
| Test connection fails | Wrong base URL, key, or the provider rejects the extension origin | Check settings; for local servers allow `chrome-extension://*` origins |
| Agent refuses a target as ambiguous | Two elements match | Make the goal more specific; this is intended |
| Task shows paused after browser restart | Worker restarted mid-task | Inspect the page, then Resume |
| Loop: "message box not found" | Site markup changed or not signed in | Sign in; if markup changed, stop and report (selectors are not live-certified) |
| Loop paused with "!" badge | Login, CAPTCHA or rate limit | Resolve it yourself in the tab; the extension will not bypass it |
| Document not verified | Missing, wrong folder or name, or Drive access lapsed | **Verify Drive**, **Connect Google Drive**, or ask the agent to publish |
| Stale flag on operations panel | Nothing recorded for 10 minutes | Check conversations; Pause/Resume or Emergency stop |
| Loop stops when Chrome closes | Expected: runs only while Chrome is open | Reopen Chrome; recovery runs at startup |

For suspected leaks or compromise follow [incident response](INCIDENT-RESPONSE.md).
