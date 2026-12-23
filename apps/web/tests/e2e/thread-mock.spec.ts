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
 */
const SLUG = 'fleet-e2e';
const suffix = Date.now().toString().slice(-6);
const threadModel = `e2e-mock-${suffix}`;
const MOCK_TITLE = 'Checkout';
const HTML_V1 = '<!doctype html><html><body><h1 data-mock-id="heading">First draft</h1></body></html>';
/** Version 3 tries to take its own frame to an outside address, and says so first. */
const LEAVING = 'mock-leaving';
const LEAVE_SCRIPT = `<script>console.info('${LEAVING}'); location.href = 'http://leak.test/x'</script>`;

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

/** The document inside the viewer's iframe. */
async function mockFrame(page: Page): Promise<Frame> {
  const element = await page.getByTestId('mock-frame').locator('iframe').elementHandle();
  const frame = await element?.contentFrame();
  if (!frame) throw new Error('The mock viewer has no frame');
  return frame;
}

test('thread mock: publish, edit, a card per version, every version in a locked frame', async ({ page }) => {
  test.setTimeout(180_000);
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

  /** One mock tool call as the agent makes it, with its two stream lines (the input already without the content). */
  const useTool = async (name: string, callId: string, input: unknown, streamed: Record<string, unknown>): Promise<string> => {
    // An ACP backend's transcript carries its own call id, not the one the tool route stored.
    const streamId = `agent-${callId}`;
    await append({ type: 'tool_call', turnId: 't1', callId: streamId, name, input: streamed });
    const result = await runner.callTool(lease, name, callId, input);
    expect(result.isError, result.content).toBe(false);
    await append({ type: 'tool_result', turnId: 't1', callId: streamId, isError: false, preview: result.content.split('\n')[0] });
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
  await append({
    type: 'turn_end', turnId: 't1', status: 'completed', output: 'Here is the mock',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0,
  });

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
  const frame = await mockFrame(page);
  expect(await frame.evaluate(() => origin)).toBe('null');
  // The same address answers the app's page, so the rejection below comes from the frame.
  expect(await page.evaluate(() => fetch('/api/auth/me').then(() => 'answered', () => 'rejected'))).toBe('answered');
  expect(await frame.evaluate(() => fetch('/api/auth/me').then(() => 'answered', () => 'rejected'))).toBe('rejected');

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
});
