import { test, expect, type Page } from '@playwright/test';
import { createUser, login, E2E_ADMIN } from './fixtures/api-client';
import { call } from './fixtures/fleet-budgets-api';
import { waitForHydration, webLogin } from './fixtures/page-helpers';
import { E2E_RUNNER_CAPABILITIES, ScriptedRunner } from './fixtures/scripted-runner';

/**
 * mock-workspace-threads: a mock of a private WORKSPACE thread, end to end. The scripted agent publishes it through the
 * runner tool route, its creator views, comments, sends, renames and archives it on the workspace pages, and nobody and
 * nothing else reaches it: not a second person who holds the workspace mock keys, and not the home project's Mocks
 * page. What a locked frame, pins and live edit do is in thread-mock.spec.ts; the viewer is the same component.
 */
const HOME = 'fleet-e2e';
const suffix = Date.now().toString().slice(-6);
const threadModel = `e2e-ws-mock-${suffix}`;
const MOCK_TITLE = `Invoice ${suffix}`;
const NEW_TITLE = `Invoice ${suffix} renamed`;
const COMMENT = 'Put the due date beside the heading';
const HTML = '<!doctype html><html><body><h1 data-mock-id="heading">Draft invoice</h1></body></html>';
const OTHER = { email: `ws-mock-${suffix}@koda-e2e.test`, name: 'Mei', password: 'E2ePassword1!' };

/** Polls until the send has created a live job and persisted the person's message. */
async function waitForTurn(token: string, threadId: string, text: string): Promise<{ jobId: string; messageId: string }> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const { activeJob } = await call<{ activeJob: { id: string } | null }>('GET', `/threads/${threadId}`, token);
    const user = (await userMessages(token, threadId)).find((message) => message.content === text);
    if (activeJob && user) return { jobId: activeJob.id, messageId: user.id };
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`No live job / user message for thread ${threadId} within 20 s`);
}

/** The messages people (or the page for them) put into the thread. */
async function userMessages(token: string, threadId: string): Promise<Array<{ id: string; content: string }>> {
  const { items } = await call<{ items: Array<{ id: string; role: string; content: string }> }>(
    'GET', `/threads/${threadId}/messages?afterSeq=0&limit=200`, token,
  );
  return items.filter((message) => message.role === 'user');
}

async function statusOf(token: string, path: string): Promise<number> {
  const apiUrl = process.env['E2E_API_URL'] ?? 'http://localhost:3102';
  const response = await fetch(`${apiUrl}/api${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return response.status;
}

/** The project Mocks page with every status, once its list has been answered and is on screen. */
async function openProjectMocks(page: Page): Promise<void> {
  const answered = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith(`/projects/${HOME}/mocks`));
  await page.goto(`/${HOME}/mocks`);
  await waitForHydration(page);
  expect((await answered).ok()).toBe(true);
  const all = page.waitForResponse((response) => new URL(response.url()).searchParams.get('status') === 'all');
  await page.getByTestId('mock-list-status').selectOption('all');
  expect((await all).ok()).toBe(true);
  await expect(page.getByRole('table').or(page.getByText('No mocks match these filters.'))).toBeVisible();
}

test('workspace thread mock: publish, comment, send, manage, and nobody else reaches it', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const { token } = await login(E2E_ADMIN.email, E2E_ADMIN.password);
  const runner = await ScriptedRunner.enroll(token, `e2e-ws-mock-runner-${suffix}`, {
    threads: true, threadModel, capabilities: { ...E2E_RUNNER_CAPABILITIES, workspaceThreads: true },
  });
  await call<void>('PATCH', `/fleet/runners/${runner.id}`, token, { threadCapacity: 1 });
  const { id: threadId } = await call<{ id: string }>('POST', '/threads', token, {
    title: `Workspace mock ${suffix}`, maxCostUsd: 5, homeProject: HOME,
    backend: { kind: 'native', model: threadModel },
  });

  await webLogin(page);
  await page.goto(`/threads/${threadId}`);
  await waitForHydration(page);
  const ask = 'show me the invoice';
  await page.getByTestId('thread-composer-input').fill(ask);
  await page.getByTestId('thread-composer-input').press('Enter');

  const { jobId, messageId } = await waitForTurn(token, threadId, ask);
  const lease = await runner.acceptAssign(jobId);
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
  await append({
    type: 'tool_call', turnId: 't1', callId: 'agent-publish', name: 'koda_publish_mock',
    input: { title: MOCK_TITLE, htmlBytes: Buffer.byteLength(HTML) },
  });
  const published = await runner.callTool(lease, 'koda_publish_mock', `publish-${suffix}`, { title: MOCK_TITLE, html: HTML });
  expect(published.isError, published.content).toBe(false);
  const mockId = /^mock (\S+) v1:/.exec(published.content)?.[1] ?? '';
  expect(mockId, published.content).not.toBe('');
  await append(
    { type: 'tool_result', turnId: 't1', callId: 'agent-publish', isError: false, preview: published.content.split('\n')[0] },
    {
      type: 'turn_end', turnId: 't1', status: 'completed', output: 'Here is the mock',
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0,
    },
  );

  // The card appears without a reload, and the thread lists its mock.
  await expect(page.getByTestId('thread-mock-card')).toHaveCount(1, { timeout: 20_000 });
  await expect(page.getByTestId('thread-mocks-toggle')).toBeVisible();
  await page.getByRole('link', { name: `Mock: ${MOCK_TITLE}, v1` }).click();
  await page.waitForURL(new RegExp(`/threads/${threadId}/mocks/${mockId}\\?v=1$`));

  // Loaded as a document too: the server renders the nested route, under the app's frame rule.
  const viewer = await page.reload();
  expect(viewer?.headers()['content-security-policy']).toContain("frame-src 'none'");
  await waitForHydration(page);
  const frame = page.getByTestId('mock-frame').locator('iframe');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  const heading = page.getByTestId('mock-frame').frameLocator('iframe').getByRole('heading');
  await expect(heading).toHaveText('Draft invoice', { timeout: 20_000 });
  // The person's global keys show the controls; a workspace mock has nothing to approve.
  await expect(page.getByTestId('mock-manage-menu')).toBeVisible();
  await expect(page.getByTestId('mock-approve')).toHaveCount(0);

  // Comment on an element.
  const commentMode = page.getByRole('button', { name: 'Add comment', exact: true });
  await commentMode.click();
  await expect(commentMode).toHaveAttribute('aria-pressed', 'true');
  await heading.click();
  const composer = page.getByTestId('mock-composer');
  await composer.getByLabel('Comment on "heading: Draft invoice" in the mock').fill(COMMENT);
  await composer.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(composer).toHaveCount(0);
  await expect(page.getByRole('complementary', { name: 'Comments' }).getByRole('listitem')).toContainText(COMMENT);

  // Send it: one message in the workspace thread, which reaches the agent.
  const sending = page.waitForResponse((response) =>
    response.url().endsWith(`/threads/${threadId}/mocks/${mockId}/comments/send`) && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Send to agent (1)' }).click();
  const sent = ((await (await sending).json()) as { data: { sent: number; messageId: string } }).data;
  expect(sent.sent).toBe(1);
  const command = await runner.takeCommand('THREAD_INPUT', jobId, { result: 'ok' });
  expect(command.payload).toMatchObject({ messageId: sent.messageId });
  expect(command.payload.text).toContain(COMMENT);
  expect((await userMessages(token, threadId)).filter((message) => message.content.includes(COMMENT))).toHaveLength(1);
  await page.getByRole('link', { name: 'Back to the thread' }).click();
  await page.waitForURL(new RegExp(`/threads/${threadId}$`));
  await expect(page.getByTestId('thread-message').getByText(/^1 comment from people on the mock/)).toContainText(COMMENT);

  // Rename and archive from the menu.
  await page.getByRole('link', { name: `Mock: ${MOCK_TITLE}, v1` }).click();
  await page.waitForURL(new RegExp(`/threads/${threadId}/mocks/${mockId}\\?v=1$`));
  const menu = page.getByTestId('mock-manage-menu');
  await menu.click();
  await page.getByTestId('mock-rename').click();
  await page.getByTestId('mock-rename-input').fill(NEW_TITLE);
  await page.getByTestId('mock-rename-save').click();
  await expect(page.getByRole('heading', { level: 1, name: NEW_TITLE })).toBeVisible();
  await menu.click();
  await page.getByTestId('mock-archive').click();
  await expect(page.getByTestId('mock-archived')).toBeVisible();

  // A second person holds the workspace mock keys, so what answers them "not found" is that the thread is not theirs.
  await createUser(token, OTHER);
  const other = await login(OTHER.email, OTHER.password);
  const { keys } = await call<{ keys: string[] }>('GET', '/me/permissions', other.token);
  expect(keys).toEqual(expect.arrayContaining(['mock.workspace.read', 'mock.workspace.comment', 'mock.workspace.manage']));
  const base = `/threads/${threadId}/mocks/${mockId}`;
  for (const path of [base, `${base}/versions/1/content`, `${base}/comments`]) {
    expect(await statusOf(token, path), `creator ${path}`).toBe(200);
    expect(await statusOf(other.token, path), `second person ${path}`).toBe(404);
  }
  const otherContext = await browser.newContext();
  const otherPage = await otherContext.newPage();
  await webLogin(otherPage, OTHER.email, OTHER.password);
  await otherPage.goto(`/threads/${threadId}/mocks/${mockId}`);
  await waitForHydration(otherPage);
  await expect(otherPage.getByTestId('mock-not-found')).toBeVisible();
  await expect(otherPage.getByTestId('mock-manage-menu')).toHaveCount(0);
  await expect(otherPage.getByTestId('mock-frame')).toHaveCount(0);
  await otherContext.close();

  // The home project does not list it, for its creator either, in any status; its mock route has no such mock.
  await openProjectMocks(page);
  await expect(page.locator(`a[href*="${mockId}"]`)).toHaveCount(0);
  await expect(page.getByText(NEW_TITLE)).toHaveCount(0);
  const listed = await call<{ items: Array<{ id: string }> }>('GET', `/projects/${HOME}/mocks?status=all&limit=50`, token);
  expect(listed.items.map((mock) => mock.id)).not.toContain(mockId);
  expect(await statusOf(token, `/projects/${HOME}/mocks/${mockId}`)).toBe(404);
});
