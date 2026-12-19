import { expect, FIXTURE, test } from './fixtures';

// Coordinator rollover control (#31) through the real extension: the owner
// starts a rollover on a linked loop, pastes the link of a conversation they
// created, copies the handoff, pastes the coordinator's confirmation, and the
// new generation becomes active. The extension types nothing into any
// conversation. Only local mock pages (tests/e2e/mockChat.mjs) and synthetic IDs.

const reset = () => fetch(`${FIXTURE}/mock-chat-ctl/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
const mockLog = async () => ((await (await fetch(`${FIXTURE}/mock-chat-ctl/state`)).json()) as { log: unknown[] }).log;

test('owner rollover: start, paste link, confirm; generation 2 is active and nothing is typed', async ({ panel, send }) => {
  test.setTimeout(90_000);
  await reset();
  panel.on('dialog', (d) => void d.accept());
  const coordinator = `${FIXTURE}/mock-chat/chatgpt/c/coord-roll-0001`;
  const successor = `${FIXTURE}/mock-chat/chatgpt/c/coord-roll-0002`;
  const ok = <T,>(r: { ok: boolean; data?: T; error?: { message: string } }): T => {
    if (!r.ok) throw new Error(r.error?.message);
    return r.data as T;
  };
  const rp = ok(
    await send<{ id: string }>({
      type: 'orchSave',
      draft: {
        baseRevision: null,
        name: 'E2E rollover pool',
        description: '',
        coordinatorUrl: coordinator,
        driveFolder: 'fixtureFolder0001',
        registerSpreadsheetId: 'fixtureSheet00001',
        registerRange: 'Register!A1:H',
        rows: [
          { provider: 'perplexity', label: 'Synthetic perplexity', conversationUrl: `${FIXTURE}/mock-chat/perplexity/c/pplx-roll-0001`, role: '', priority: 50, enabled: true, required: true },
          { provider: 'gemini', label: 'Synthetic gemini', conversationUrl: `${FIXTURE}/mock-chat/gemini/c/gem-roll-0001`, role: '', priority: 50, enabled: true, required: true },
        ],
      },
    }),
  );
  const loop = ok(await send<{ id: string }>({ type: 'loopCreate', input: { projectName: 'E2E Rollover', coordinatorUrl: coordinator, autoContinue: false } }));
  ok(await send({ type: 'loopLinkRegistry', id: loop.id, registryProjectId: rp.id }));

  await panel.reload();
  await panel.getByRole('tab', { name: 'Loop' }).click();
  const card = panel.getByTestId('loop-rollover');
  await expect(card).toBeVisible();
  await expect(panel.getByTestId('loop-rollover-generation')).toContainText('generation 1');

  await card.getByRole('button', { name: 'Start coordinator rollover' }).click();
  await expect(panel.getByTestId('loop-rollover-state')).toContainText('waiting for the new conversation link');

  // An invalid link is refused; the rollover stays where it was.
  await card.getByLabel('New coordinator conversation link').fill('https://chatgpt.com/');
  await card.getByRole('button', { name: 'Use this conversation' }).click();
  await expect(panel.getByText(/existing ChatGPT conversation/)).toBeVisible();
  await expect(panel.getByTestId('loop-rollover-state')).toContainText('waiting for the new conversation link');

  await card.getByLabel('New coordinator conversation link').fill(successor);
  await card.getByRole('button', { name: 'Use this conversation' }).click();
  const handoff = panel.getByTestId('loop-rollover-handoff');
  await expect(handoff).toBeVisible();
  const text = await handoff.inputValue();
  expect(text).toContain(rp.id);
  expect(text).not.toContain('/mock-chat/');
  const nonce = text.match(/"nonce":"(n-[a-z0-9-]+)"/)![1]!;

  await card.getByLabel('New coordinator reply').fill('```json\n' + JSON.stringify({ type: 'coordinator_ready', protocol: 'bia.assignments/v2', project_id: rp.id, nonce }) + '\n```');
  await card.getByRole('button', { name: 'Confirm new coordinator' }).click();
  await expect(panel.getByTestId('loop-rollover-generation')).toContainText('generation 2', { timeout: 15_000 });
  await expect(panel.getByTestId('loop-rollover-last')).toContainText('activated');

  const registry = ok(await send<{ id: string; coordinator: { active: { generation: number; conversationUrl: string }; archived: { conversationUrl: string }[] } }[]>({ type: 'orchList' }));
  const saved = registry.find((p) => p.id === rp.id)!;
  expect(saved.coordinator.active).toMatchObject({ generation: 2, conversationUrl: successor });
  expect(saved.coordinator.archived.map((g) => g.conversationUrl)).toEqual([coordinator]);
  // The extension never typed into any conversation.
  expect(await mockLog()).toEqual([]);
});
