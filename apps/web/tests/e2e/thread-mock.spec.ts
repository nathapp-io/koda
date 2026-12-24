import { test, expect, type Frame, type Page } from '@playwright/test';
import { login, E2E_ADMIN } from './fixtures/api-client';
import { call, repoIdOf } from './fixtures/fleet-budgets-api';
import { waitForHydration, webLogin } from './fixtures/page-helpers';
import { ScriptedRunner, type Lease } from './fixtures/scripted-runner';

/**
 * mocks-core: the thread mock journey against a protocol-v4 ScriptedRunner. The scripted agent stores a mock through
 * the runner tool route (publish, then edit), the thread shows a card per version, and the viewer shows each version
 * in a locked frame. The frame's escape cases live in tests/browser/mock-frame-lockdown.spec.ts; here only the real
 * page's wiring is checked.
 *
 * mock comments: on version 2 a person picks an element in the frame and comments on it, the pin is drawn on it, the
 * send puts the comment into the thread, and the scripted agent replies and resolves through the same tool route.
 *
 * mock approval and management: the person (a project admin, so holding `mock.approve` and `mock.manage`) approves a
 * version, finds it on the project Mocks page, renames the mock and archives it. Where focus lands after those two
 * changes, and the narrow-screen layout, are checked here because only a real browser can tell.
 *
 * live edit: on a second, tall mock the person turns live edit on, and each comment reaches the agent as it is saved,
 * or when its turn ends; the viewer follows new versions and keeps where the frame was scrolled.
 */
const SLUG = 'fleet-e2e';
const suffix = Date.now().toString().slice(-6);
const threadModel = `e2e-mock-${suffix}`;
const MOCK_TITLE = 'Checkout';
const COMMENT = 'Make the heading say what is being bought';
const REPLY = 'The next version names the items';
/** Long and unbroken, so a narrow screen shows whether a title can push a page sideways. */
const NEW_TITLE = `Checkout-${'renamed'.repeat(12)}`;
const HTML_V1 = '<!doctype html><html><body><h1 data-mock-id="heading">First draft</h1></body></html>';
/** Version 3 tries to take its own frame to an outside address, and says so first. */
const LEAVING = 'mock-leaving';
const LEAVE_SCRIPT = `<script>console.info('${LEAVING}'); location.href = 'http://leak.test/x'</script>`;
const LIVE_TITLE = 'Receipt';
/** Each is sent, or not, on its own: none contains another. */
const LIVE_FIRST = 'Show the total at the top';
const LIVE_HELD = 'Name the shop under the total';
const LIVE_OFF_COMMENT = 'Leave room for a signature';
const tallMock = (heading: string): string =>
  `<!doctype html><html><body><h1>${heading}</h1><div style="height:4000px"></div></body></html>`;
const SCROLLED_TO = 900;

/** Creates a REPO thread on the seeded repo through /threads/new, the page left on the thread. */
async function createThread(page: Page, repoId: string): Promise<string> {
  await page.goto(`/${SLUG}/threads/new`);
  await waitForHydration(page);
  await page.getByTestId('thread-kind-REPO').click();
  await page.getByTestId('thread-settings').click();
  await page.getByTestId('thread-new-repo').selectOption(repoId);
  await page.getByTestId('thread-new-feature').fill(`e2e-mock-${suffix}`);
  await page.getByTestId('thread-new-title').fill(`Mock journey ${suffix}`);
  await page.getByTestId('thread-new-cap').fill('5');
  await page.getByTestId('thread-new-picker').click();
  await page.getByTestId('thread-new-search').fill(threadModel);
  await page.locator(`[data-model="${threadModel}"]`).click();
  await page.getByTestId('thread-new-apply').click();
  await page.locator('form[data-testid="thread-create-form"] button[type="submit"]').click();
  await page.waitForURL(new RegExp(`/${SLUG}/threads/(?!new$)[A-Za-z0-9_-]+$`), { timeout: 20_000 });
  await waitForHydration(page);
  return page.url().split('/').pop() ?? '';
}

/** Polls until the send has created a live THREAD job and persisted the user message. */
async function waitForTurn(token: string, threadId: string, text: string): Promise<{ jobId: string; messageId: string }> {
  const base = `/projects/${SLUG}/threads/${threadId}`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const { activeJob } = await call<{ activeJob: { id: string } | null }>('GET', base, token);
    if (activeJob) {
      const { items } = await call<{ items: Array<{ id: string; role: string; content: string }> }>(
        'GET', `${base}/messages?afterSeq=0&limit=200`, token,
      );
      const user = items.find((m) => m.role === 'user' && m.content === text);
      if (user) return { jobId: activeJob.id, messageId: user.id };
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`No live THREAD job / user message for thread ${threadId} within 20 s`);
}

/**
 * The frame cannot reach the app: its origin is opaque, and the address that answers the app's own page is refused
 * from inside it.
 */
async function expectLockedFrame(page: Page): Promise<void> {
  const frame = await mockFrame(page);
  expect(await frame.evaluate(() => origin)).toBe('null');
  // The same address answers the app's page, so the rejection below comes from the frame.
  expect(await page.evaluate(() => fetch('/api/auth/me').then(() => 'answered', () => 'rejected'))).toBe('answered');
  expect(await frame.evaluate(() => fetch('/api/auth/me').then(() => 'answered', () => 'rejected'))).toBe('rejected');
}

/** The document inside the viewer's iframe. */
async function mockFrame(page: Page): Promise<Frame> {
  const element = await page.getByTestId('mock-frame').locator('iframe').elementHandle();
  const frame = await element?.contentFrame();
  if (!frame) throw new Error('The mock viewer has no frame');
  return frame;
}

/** The focused element is a control the person can see; focus lost to `body` reads as `BODY`. */
async function expectFocusOnVisibleControl(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const focused = document.activeElement;
    if (!focused?.matches('button, a[href], input, select, textarea')) return focused?.tagName ?? 'nothing';
    return focused.checkVisibility({ visibilityProperty: true }) ? 'a visible control' : 'a hidden control';
  }), { timeout: 5_000 }).toBe('a visible control');
}

/**
 * Picks an approval filter and waits for that answer to be on screen. The page shows a loading state, with no rows at
 * all, while it reads: an absent row means something only once the table or the empty state is back.
 */
async function filterByApproval(page: Page, value: 'yes' | 'no', approved: 'true' | 'false'): Promise<void> {
  const answered = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname.endsWith(`/projects/${SLUG}/mocks`) && url.searchParams.get('approved') === approved;
  });
  await page.getByTestId('mock-list-approved').selectOption(value);
  expect((await answered).ok()).toBe(true);
  await expect(page.getByRole('table').or(page.getByText('No mocks match these filters.'))).toBeVisible();
}

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  await expect.poll(
    () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    { timeout: 5_000 },
  ).toBeLessThanOrEqual(0);
}

/** The content of each message people (or the page for them) put into the thread. */
async function userMessages(token: string, threadId: string): Promise<string[]> {
  const { items } = await call<{ items: Array<{ role: string; content: string }> }>(
    'GET', `/projects/${SLUG}/threads/${threadId}/messages?afterSeq=0&limit=200`, token,
  );
  return items.filter((message) => message.role === 'user').map((message) => message.content);
}

/** Posts a comment on the whole mock. */
async function commentOnMock(page: Page, body: string): Promise<void> {
  await page.getByTestId('mock-comment-whole').click();
  const composer = page.getByTestId('mock-composer');
  await composer.getByRole('textbox').fill(body);
  await composer.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(composer).toHaveCount(0);
}

test('thread mock: publish, comments in a locked frame, approval, management and live edit', async ({ page }) => {
  test.setTimeout(240_000);
  const { token } = await login(E2E_ADMIN.email, E2E_ADMIN.password);
  const runner = await ScriptedRunner.enroll(token, `e2e-mock-runner-${suffix}`, { threads: true, threadModel });
  await call<void>('PATCH', `/fleet/runners/${runner.id}`, token, { threadCapacity: 1 });
  const repoId = await repoIdOf(token, SLUG, 'acme/e2e-app');

  await webLogin(page);
  const threadId = await createThread(page, repoId);
  const ask = 'show me the checkout';
  await page.getByTestId('thread-composer-input').fill(ask);
  await page.getByTestId('thread-composer-input').press('Enter');

  const { jobId, messageId } = await waitForTurn(token, threadId, ask);
  const lease: Lease = await runner.acceptAssign(jobId);
  await runner.report(lease, [{ type: 'state', payload: { to: 'RUNNING' } }]);
  let offset = 0;
  const append = async (...lines: Array<Record<string, unknown>>): Promise<void> => {
    const text = lines.map((line) => `${JSON.stringify(line)}\n`).join('');
    await runner.putLog(lease, 'thread', offset, text);
    offset += Buffer.byteLength(text);
  };
  await append(
    { type: 'session_started', resumed: false },
    { type: 'input_consumed', messageId },
    { type: 'turn_start', turnId: 't1' },
  );

  const endTurn = (turnId: string, output: string): Promise<void> => append({
    type: 'turn_end', turnId, status: 'completed', output,
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0,
  });

  /** One mock tool call as the agent makes it, with its two stream lines (the input already without the content). */
  const useTool = async (
    name: string, callId: string, input: unknown, streamed: Record<string, unknown>, turnId = 't1',
  ): Promise<string> => {
    // An ACP backend's transcript carries its own call id, not the one the tool route stored.
    const streamId = `agent-${callId}`;
    await append({ type: 'tool_call', turnId, callId: streamId, name, input: streamed });
    const result = await runner.callTool(lease, name, callId, input);
    expect(result.isError, result.content).toBe(false);
    await append({ type: 'tool_result', turnId, callId: streamId, isError: false, preview: result.content.split('\n')[0] });
    return result.content;
  };

  const published = await useTool(
    'koda_publish_mock', `publish-${suffix}`,
    { title: MOCK_TITLE, html: HTML_V1 },
    { title: MOCK_TITLE, htmlBytes: Buffer.byteLength(HTML_V1) },
  );
  const mockId = /^mock (\S+) v1:/.exec(published)?.[1] ?? '';
  expect(mockId, published).not.toBe('');
  const edits = [{ oldText: 'First draft', newText: 'Second draft' }];
  const edited = await useTool(
    'koda_edit_mock', `edit-${suffix}`,
    { mockId, edits, note: 'new heading' },
    { mockId, note: 'new heading', edits: edits.length },
  );
  expect(edited).toContain(`mock ${mockId} v2:`);
  const leaving = [{ oldText: 'Second draft</h1>', newText: `Third draft</h1>${LEAVE_SCRIPT}` }];
  await useTool(
    'koda_edit_mock', `leave-${suffix}`,
    { mockId, edits: leaving },
    { mockId, edits: leaving.length },
  );
  await endTurn('t1', 'Here is the mock');

  // The thread shows one card per stored version, without a reload.
  await expect(page.getByTestId('thread-mock-card')).toHaveCount(3, { timeout: 20_000 });
  await page.getByRole('link', { name: `Mock: ${MOCK_TITLE}, v2` }).click();
  await page.waitForURL(new RegExp(`/${SLUG}/mocks/${mockId}\\?v=2$`));

  // The click above was a client-side navigation: load the viewer page as a document to read its own header.
  const viewer = await page.reload();
  expect(viewer?.headers()['content-security-policy']).toContain("frame-src 'none'");
  await waitForHydration(page);

  const heading = page.getByTestId('mock-frame').frameLocator('iframe').getByRole('heading');
  await expect(heading).toHaveText('Second draft', { timeout: 20_000 });
  await page.getByTestId('mock-version-select').selectOption('1');
  await expect(heading).toHaveText('First draft', { timeout: 20_000 });

  // The page wires the frame locked: an opaque origin, and the app's own API is out of reach from inside.
  await expectLockedFrame(page);

  // Comment on an element of version 2: pick it in the frame, then post what was typed.
  await page.getByTestId('mock-version-select').selectOption('2');
  await expect(heading).toHaveText('Second draft', { timeout: 20_000 });
  const commentMode = page.getByRole('button', { name: 'Add comment', exact: true });
  await commentMode.click();
  await expect(commentMode).toHaveAttribute('aria-pressed', 'true');
  await heading.click();
  const composer = page.getByTestId('mock-composer');
  await composer.getByLabel('Comment on "heading: Second draft" in the mock').fill(COMMENT);
  await composer.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(composer).toHaveCount(0);

  const column = page.getByRole('complementary', { name: 'Comments' });
  const item = column.getByRole('list', { name: 'Comments' }).getByRole('listitem');
  await expect(column.getByRole('button', { name: 'Open (1)' })).toHaveAttribute('aria-pressed', 'true');
  await expect(item).toHaveCount(1);
  await expect(item).toContainText(COMMENT);
  await expect(item.getByTestId('mock-comment-number')).toHaveText('1');

  // The pin is drawn inside the frame, on the element that was picked.
  const pin = page.getByTestId('mock-frame').frameLocator('iframe').getByRole('button', { name: '1', exact: true });
  await expect(pin).toBeVisible();
  await expect(async () => {
    const [on, at] = await Promise.all([heading.boundingBox(), pin.boundingBox()]);
    if (!on || !at) throw new Error('The heading or its pin has no box');
    const centre = { x: at.x + at.width / 2, y: at.y + at.height / 2 };
    expect(centre.x).toBeGreaterThanOrEqual(on.x);
    expect(centre.x).toBeLessThanOrEqual(on.x + on.width);
    expect(centre.y).toBeGreaterThanOrEqual(on.y);
    expect(centre.y).toBeLessThanOrEqual(on.y + on.height);
  }).toPass({ timeout: 5_000 });
  // Still locked with comment mode used and a pin drawn by koda's script.
  await expectLockedFrame(page);

  const stored = await call<Array<{ id: string; body: string; anchor: { mockElementId?: string } | null }>>(
    'GET', `/projects/${SLUG}/mocks/${mockId}/comments`, token,
  );
  expect(stored.map((entry) => ({ body: entry.body, on: entry.anchor?.mockElementId })))
    .toEqual([{ body: COMMENT, on: 'heading' }]);
  const commentId = stored[0]?.id ?? '';

  // Send it: the thread gets one message that carries the comment.
  const sending = page.waitForResponse((response) =>
    response.url().endsWith(`/mocks/${mockId}/comments/send`) && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Send to agent (1)' }).click();
  const sent = ((await (await sending).json()) as { data: { sent: number; messageId: string } }).data;
  expect(sent.sent).toBe(1);
  await page.getByRole('link', { name: 'Back to the thread' }).click();
  await page.waitForURL(new RegExp(`/${SLUG}/threads/${threadId}$`));
  const message = page.getByTestId('thread-message').getByText(/^1 comment from people on the mock/);
  await expect(message).toContainText(COMMENT);

  // Back on the mock the comment reads as sent, its turn still open, and nothing is left to send.
  await page.getByRole('link', { name: `Mock: ${MOCK_TITLE}, v2` }).click();
  await page.waitForURL(new RegExp(`/${SLUG}/mocks/${mockId}\\?v=2$`));
  await expect(item.getByText('Agent is working on this')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send to agent (0)' })).toBeDisabled();
  await expect(pin).toBeVisible();

  // The agent takes the message, answers the comment and resolves it through the tool route.
  const command = await runner.takeCommand('THREAD_INPUT', jobId, { result: 'ok' });
  expect(command.payload).toMatchObject({ messageId: sent.messageId });
  expect(command.payload.text).toContain(COMMENT);
  await append(
    { type: 'input_consumed', messageId: sent.messageId },
    { type: 'turn_start', turnId: 't2' },
  );
  await useTool(
    'koda_reply_mock_comment', `reply-${suffix}`,
    { commentId, body: REPLY, resolve: true },
    { commentId, resolve: true },
    't2',
  );
  await endTurn('t2', 'Answered the comment');

  // The open viewer follows without a reload: the comment leaves Open and its pin leaves the frame.
  await expect(column.getByRole('button', { name: 'Resolved (1)' })).toBeVisible({ timeout: 20_000 });
  await expect(column.getByRole('button', { name: 'Open (0)' })).toBeVisible();
  await expect(pin).toHaveCount(0);
  await column.getByRole('button', { name: 'Resolved (1)' }).click();
  await expect(item).toHaveCount(1);
  await expect(item).toContainText(COMMENT);
  await expect(item).toContainText(REPLY);

  // The app page's frame rule stops the mock from taking its frame anywhere else.
  const leaks: string[] = [];
  await page.context().route('http://leak.test/**', (route) => {
    leaks.push(route.request().url());
    return route.fulfill({ contentType: 'text/html', body: '<title>LEAKED</title>' });
  });
  const ran = page.waitForEvent('console', (message) => message.text() === LEAVING);
  await page.getByTestId('mock-version-select').selectOption('3');
  await ran;
  await page.waitForTimeout(1_000);
  expect(leaks).toEqual([]);

  // Approve the version on screen, through the confirm.
  await page.getByTestId('mock-version-select').selectOption('2');
  await expect(heading).toHaveText('Second draft', { timeout: 20_000 });
  await page.getByRole('button', { name: 'Approve v2' }).click();
  const confirm = page.getByTestId('confirm-dialog');
  await expect(confirm).toContainText('v2 becomes the approved version.');
  await confirm.getByTestId('confirm-dialog-confirm').click();
  await expect(page.getByTestId('mock-approval-state')).toHaveText(/^Approved: v2 by \S/);
  await expect(page.getByTestId('mock-approve')).toHaveCount(0);
  await expect(page.getByTestId('mock-withdraw')).toBeEnabled();
  await expectFocusOnVisibleControl(page);

  // The project Mocks page, reached from the sidebar, shows the mock with its approved version.
  await page.locator('#primary-nav').getByRole('link', { name: 'Mocks', exact: true }).click();
  await page.waitForURL(new RegExp(`/${SLUG}/mocks$`));
  const listed = page.getByTestId('mock-list-row').filter({ has: page.locator(`a[href^="/${SLUG}/mocks/${mockId}?"]`) });
  await expect(listed.getByRole('cell').nth(0)).toContainText(MOCK_TITLE);
  await expect(listed.getByRole('cell').nth(3)).toHaveText('v3');
  await expect(listed.getByRole('cell').nth(4)).toHaveText('v2');
  await filterByApproval(page, 'no', 'false');
  await expect(listed).toHaveCount(0);
  await filterByApproval(page, 'yes', 'true');
  await expect(listed).toHaveCount(1);
  await page.getByTestId('mock-list-approved').selectOption('any');
  await listed.getByRole('link', { name: MOCK_TITLE, exact: true }).click();
  await page.waitForURL(new RegExp(`/${SLUG}/mocks/${mockId}\\?v=3$`));

  // Rename it.
  const menu = page.getByTestId('mock-manage-menu');
  await menu.click();
  await page.getByTestId('mock-rename').click();
  await page.getByTestId('mock-rename-input').fill(NEW_TITLE);
  await page.getByTestId('mock-rename-save').click();
  await expect(page.getByTestId('mock-rename-form')).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1, name: NEW_TITLE })).toBeVisible();
  await expect(menu).toBeFocused();

  // Archive it: read-only, so the version on screen, which is not the approved one, can no longer be approved.
  await expect(page.getByRole('button', { name: 'Approve v3' })).toBeVisible();
  await menu.click();
  await page.getByTestId('mock-archive').click();
  await expect(page.getByTestId('mock-archived')).toBeVisible();
  await expect(page.getByTestId('mock-approve')).toHaveCount(0);
  await expect(page.getByTestId('mock-approval-state')).toContainText('Approved: v2');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(menu).toBeEnabled();
  await expect(menu).toBeFocused();

  // A dialog opened from the menu stays open until the person answers it.
  await menu.click();
  await page.getByTestId('mock-delete').click();
  await expect(confirm).toContainText(NEW_TITLE);
  await expect(page.getByRole('menu')).toHaveCount(0);
  await confirm.getByTestId('confirm-dialog-cancel').click();
  await expect(confirm).toHaveCount(0);
  await expect(menu).toBeFocused();

  // On a phone neither page scrolls sideways, and the list shows cards instead of the table.
  await page.setViewportSize({ width: 375, height: 812 });
  await expectNoSidewaysScroll(page);
  await page.goto(`/${SLUG}/mocks?status=archived`);
  await waitForHydration(page);
  await expect(page.getByTestId('mock-list-card').filter({ hasText: NEW_TITLE })).toBeVisible();
  await expect(page.getByTestId('mock-list-row').first()).toBeHidden();
  await expectNoSidewaysScroll(page);

  // Live edit, on a second mock: the first is archived.
  await page.setViewportSize({ width: 1280, height: 720 });
  const second = await runner.callTool(
    lease, 'koda_publish_mock', `publish-live-${suffix}`, { title: LIVE_TITLE, html: tallMock('Receipt one') },
  );
  expect(second.isError, second.content).toBe(false);
  const liveMockId = /^mock (\S+) v1:/.exec(second.content)?.[1] ?? '';
  expect(liveMockId, second.content).not.toBe('');
  const sends: unknown[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith(`/mocks/${liveMockId}/comments/send`)) {
      sends.push(request.postDataJSON());
    }
  });
  const mentioning = async (text: string): Promise<number> =>
    (await userMessages(token, threadId)).filter((content) => content.includes(text)).length;

  await page.goto(`/${SLUG}/mocks/${liveMockId}`);
  await waitForHydration(page);
  const liveHeading = page.getByTestId('mock-frame').frameLocator('iframe').getByRole('heading');
  await expect(liveHeading).toHaveText('Receipt one', { timeout: 20_000 });
  const liveSwitch = page.getByRole('switch', { name: 'Live edit: send each comment as I save it' });
  const followSwitch = page.getByRole('switch', { name: 'Follow latest version' });
  await expect(liveSwitch).not.toBeChecked();
  await expect(followSwitch).toHaveCount(0);
  await liveSwitch.click();
  await expect(liveSwitch).toBeChecked();
  await expect(followSwitch).toBeChecked();
  await expect(page.getByTestId('mock-live-cost')).toHaveText('$0 of $5');

  // The switch is remembered across a reload, and turning it on sent nothing.
  await page.reload();
  await waitForHydration(page);
  await expect(liveSwitch).toBeChecked();
  await expect(followSwitch).toBeChecked();
  await expect(liveHeading).toHaveText('Receipt one', { timeout: 20_000 });
  expect(sends).toEqual([]);

  // A saved comment goes to the agent at once, as one message.
  await commentOnMock(page, LIVE_FIRST);
  const first = await runner.takeCommand('THREAD_INPUT', jobId, { result: 'ok' });
  expect(first.payload.text).toContain(LIVE_FIRST);
  expect(await mentioning(LIVE_FIRST)).toBe(1);
  expect(sends).toEqual([{ mine: true }]);
  await expect(item.filter({ hasText: LIVE_FIRST }).getByText('Agent is working on this')).toBeVisible();
  await append(
    { type: 'input_consumed', messageId: first.payload.messageId },
    { type: 'turn_start', turnId: 't3' },
  );

  // A comment saved while that turn is open is held.
  await commentOnMock(page, LIVE_HELD);
  await expect(page.getByTestId('mock-live-status'))
    .toHaveText('The agent is working. Your comments will be sent when it finishes.');
  expect(sends).toHaveLength(1);

  // The agent edits the mock: with no draft open, the new version is shown without a click.
  const version = page.getByTestId('mock-version-select');
  await useTool(
    'koda_edit_mock', `live-2-${suffix}`,
    { mockId: liveMockId, edits: [{ oldText: 'Receipt one', newText: 'Receipt two' }] },
    { mockId: liveMockId, edits: 1 }, 't3',
  );
  await expect(version).toHaveValue('2', { timeout: 20_000 });
  await expect(liveHeading).toHaveText('Receipt two', { timeout: 20_000 });

  // Scrolled down, the next version is shown at about the same place. The page hears of the scroll from the frame.
  const scrollY = async (): Promise<number> => (await mockFrame(page)).evaluate(() => window.scrollY);
  await (await mockFrame(page)).evaluate((y) => window.scrollTo(0, y), SCROLLED_TO);
  await expect.poll(scrollY, { timeout: 5_000 }).toBe(SCROLLED_TO);
  // Lets the frame's scroll message reach the page, which keeps the position in memory only: nothing shows it arrived.
  await page.waitForTimeout(500);
  await useTool(
    'koda_edit_mock', `live-3-${suffix}`,
    { mockId: liveMockId, edits: [{ oldText: 'Receipt two', newText: 'Receipt three' }] },
    { mockId: liveMockId, edits: 1 }, 't3',
  );
  await expect(version).toHaveValue('3', { timeout: 20_000 });
  await expect(liveHeading).toHaveText('Receipt three', { timeout: 20_000 });
  await expect.poll(async () => Math.abs(await scrollY() - SCROLLED_TO), { timeout: 10_000 }).toBeLessThanOrEqual(2);

  // The turn ends: what was held goes as one message of its own.
  await endTurn('t3', 'Edited the receipt');
  const held = await runner.takeCommand('THREAD_INPUT', jobId, { result: 'ok' });
  expect(held.payload.text).toContain(LIVE_HELD);
  expect(held.payload.text).not.toContain(LIVE_FIRST);
  expect(await mentioning(LIVE_HELD)).toBe(1);
  expect(sends).toHaveLength(2);
  await expect(item.filter({ hasText: LIVE_HELD }).getByText('Agent is working on this')).toBeVisible();
  await append(
    { type: 'input_consumed', messageId: held.payload.messageId },
    { type: 'turn_start', turnId: 't4' },
  );
  await endTurn('t4', 'Done');
  await expect(item.filter({ hasText: LIVE_HELD }).getByText('sent', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(item.filter({ hasText: LIVE_FIRST }).getByText('sent', { exact: true })).toBeVisible();

  // With the switch off, a comment stays for the batch button.
  await liveSwitch.click();
  await expect(liveSwitch).not.toBeChecked();
  await expect(followSwitch).toHaveCount(0);
  await commentOnMock(page, LIVE_OFF_COMMENT);
  await expect(page.getByRole('button', { name: 'Send to agent (1)' })).toBeEnabled();
  // Gives a wrongly made send time to go out: it is the absence of a request that is checked, which nothing shows.
  await page.waitForTimeout(1_500);
  expect(sends).toHaveLength(2);
  expect(await mentioning(LIVE_OFF_COMMENT)).toBe(0);
  expect(leaks).toEqual([]);
});
