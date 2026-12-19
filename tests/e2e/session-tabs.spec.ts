import { expect, FIXTURE, test } from './fixtures';

// Session tabs (#66) through the real extension: "Open sessions" opens the
// three local mock chat conversations in tabs and sends nothing to them.
// Only the local mock pages from tests/e2e/mockChat.mjs are used.

const URLS = {
  coordinator: `${FIXTURE}/mock-chat/chatgpt/c/coord-tabs-0001`,
  perplexity: `${FIXTURE}/mock-chat/perplexity/c/pplx-tabs-0001`,
  gemini: `${FIXTURE}/mock-chat/gemini/c/gem-tabs-0001`,
};

const reset = () => fetch(`${FIXTURE}/mock-chat-ctl/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
const mockLog = async () => ((await (await fetch(`${FIXTURE}/mock-chat-ctl/state`)).json()) as { log: unknown[] }).log;

test('Open sessions opens each configured conversation in its own tab without sending anything', async ({ panel, context }) => {
  test.setTimeout(90_000);
  await reset();
  await panel.getByRole('tab', { name: 'Loop' }).click();
  await panel.getByRole('button', { name: 'New loop' }).click();
  await panel.getByLabel('Project name').fill('E2E Session Tabs');
  await panel.getByLabel('Coordinator URL').fill(URLS.coordinator);
  await panel.getByLabel('Perplexity URL').fill(URLS.perplexity);
  await panel.getByLabel('Gemini URL').fill(URLS.gemini);
  await panel.getByRole('button', { name: 'Create' }).click();

  const tabsCard = panel.getByTestId('loop-session-tabs');
  await expect(tabsCard).toBeVisible();
  await expect(panel.getByTestId('loop-tab-coordinator')).toContainText('Coordinator');
  await expect(panel.getByTestId('loop-tab-perplexity')).toContainText('Researcher');
  await expect(panel.getByTestId('loop-tab-gemini')).toContainText('Gemini');
  await expect(panel.getByTestId('loop-tab-coordinator')).toContainText('No tab');

  await tabsCard.getByRole('button', { name: 'Open sessions', exact: true }).click();
  await expect(panel.getByTestId('loop-tabs-result')).toContainText('Opened 3, reused 0', { timeout: 30_000 });
  for (const key of ['coordinator', 'perplexity', 'gemini']) await expect(panel.getByTestId(`loop-tab-${key}`)).toContainText('Tab open');

  const open = () => context.pages().map((p) => p.url()).filter((u) => u.includes('/mock-chat/'));
  expect(open().sort()).toEqual(Object.values(URLS).sort());

  // Opening again reuses the same tabs.
  await tabsCard.getByRole('button', { name: 'Open sessions', exact: true }).click();
  await expect(panel.getByTestId('loop-tabs-result')).toContainText('Opened 0, reused 3', { timeout: 30_000 });
  expect(open()).toHaveLength(3);

  // Nothing was typed or sent, and the loop did not start.
  expect(await mockLog()).toEqual([]);
  await expect(panel.getByTestId('loop-dashboard')).toContainText('Initialize project');

  // Closing removes only the tabs the extension opened.
  const unrelated = await context.newPage();
  await unrelated.goto(`${FIXTURE}/index.html`);
  await tabsCard.getByRole('button', { name: 'Close tabs opened by the extension' }).click();
  await expect.poll(() => open().length, { timeout: 15_000 }).toBe(0);
  expect(unrelated.isClosed()).toBe(false);
});

// The same through a loop linked to a researcher pool (#66 with #28/#31): the
// tab list comes from the registry (active coordinator generation, every
// researcher by stable ID, two per provider here). Set-up goes through the
// extension's own messages; opening goes through the dashboard.
test('a loop linked to a researcher pool opens the active coordinator and every researcher by stable ID', async ({ panel, context, send }) => {
  test.setTimeout(90_000);
  await reset();
  const pool = {
    coordinator: `${FIXTURE}/mock-chat/chatgpt/c/coord-pool-0001`,
    researchers: [
      ['perplexity', `${FIXTURE}/mock-chat/perplexity/c/pplx-pool-0001`],
      ['perplexity', `${FIXTURE}/mock-chat/perplexity/c/pplx-pool-0002`],
      ['gemini', `${FIXTURE}/mock-chat/gemini/c/gem-pool-0001`],
      ['gemini', `${FIXTURE}/mock-chat/gemini/c/gem-pool-0002`],
    ] as const,
  };
  const ok = <T,>(r: { ok: boolean; data?: T; error?: { message: string } }): T => {
    if (!r.ok) throw new Error(r.error?.message);
    return r.data as T;
  };
  const rp = ok(
    await send<{ id: string; researchers: { id: string; label: string }[] }>({
      type: 'orchSave',
      draft: {
        baseRevision: null,
        name: 'E2E synthetic pool',
        description: '',
        coordinatorUrl: pool.coordinator,
        driveFolder: 'fixtureFolder0001',
        registerSpreadsheetId: 'fixtureSheet00001',
        registerRange: 'Register!A1:H',
        rows: pool.researchers.map(([provider, conversationUrl], i) => ({ provider, label: `Synthetic ${provider} ${i}`, conversationUrl, role: '', priority: 50, enabled: true, required: true })),
      },
    }),
  );
  const loop = ok(await send<{ id: string }>({ type: 'loopCreate', input: { projectName: 'E2E Pool Tabs', coordinatorUrl: pool.coordinator, autoContinue: false } }));
  ok(await send({ type: 'loopLinkRegistry', id: loop.id, registryProjectId: rp.id }));

  await panel.reload();
  await panel.getByRole('tab', { name: 'Loop' }).click();
  const tabsCard = panel.getByTestId('loop-session-tabs');
  await expect(tabsCard).toBeVisible();
  await expect(panel.getByTestId('loop-tab-coordinator')).toContainText('generation 1');
  expect(rp.researchers).toHaveLength(4);
  for (const r of rp.researchers) await expect(panel.getByTestId(`loop-tab-${r.id}`)).toContainText(r.id);

  await tabsCard.getByRole('button', { name: 'Open sessions', exact: true }).click();
  await expect(panel.getByTestId('loop-tabs-result')).toContainText('Opened 5, reused 0', { timeout: 30_000 });
  const open = () => context.pages().map((p) => p.url()).filter((u) => u.includes('/mock-chat/'));
  expect(open().sort()).toEqual([pool.coordinator, ...pool.researchers.map(([, u]) => u)].sort());
  for (const r of rp.researchers) await expect(panel.getByTestId(`loop-tab-${r.id}`)).toContainText('Tab open');

  // Nothing typed or sent; the loop did not start.
  expect(await mockLog()).toEqual([]);
  await tabsCard.getByRole('button', { name: 'Close tabs opened by the extension' }).click();
  await expect.poll(() => open().length, { timeout: 15_000 }).toBe(0);
  // Coordinator rollover (#31) from the pool card: start, then roll back. Nothing is typed anywhere.
  const rollover = panel.getByTestId('loop-rollover');
  await expect(rollover).toBeVisible();
  panel.once('dialog', (d) => void d.accept());
  await rollover.getByRole('button', { name: 'Start coordinator rollover' }).click();
  await expect(rollover).toContainText('Waiting for the new conversation');
  await expect(rollover.getByRole('button', { name: 'Capture conversation' })).toBeDisabled();
  panel.once('dialog', (d) => void d.accept());
  await rollover.getByRole('button', { name: 'Roll back' }).click();
  await expect(rollover).toContainText('Last rollover');
  await expect(rollover).toContainText('Rolled back');
  expect(await mockLog()).toEqual([]);
});
