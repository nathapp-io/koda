import { test, expect, type Page } from '@playwright/test';
import { login, E2E_ADMIN } from './fixtures/api-client';
import { call } from './fixtures/fleet-budgets-api';
import { waitForHydration, webLogin } from './fixtures/page-helpers';
import { E2E_RUNNER_CAPABILITIES, ScriptedRunner, type Lease } from './fixtures/scripted-runner';

/**
 * thread-responsive-layout US-003: the thread page fills the viewport and scrolls only in the transcript.
 *
 * A PROJECT thread with no open review and no flows is created through /threads/new, then a scripted v4
 * runner answers two turns of 150 lines each (the `ScriptedRunner` session flow fleet-threads.e2e.spec.ts
 * uses) so the transcript is far taller than the 1440x900 viewport. The layout's `fillHeight` opt-in hands
 * the page the whole viewport height, so the document itself never scrolls (`scrollHeight <=
 * clientHeight`), the `thread-timeline` viewport is the one scroll area, the composer still sits inside the
 * viewport, and the document's `color-scheme` follows the theme the transcript's scrollbar is themed for.
 *
 * `threadModel` is unique per run so no other scripted runner of the suite matches the THREAD job, and the
 * runner advertises `projectThreads` — the capability placement's `project_threads` rule demands of a PROJECT
 * thread's host.
 */
const SLUG = 'fleet-e2e';
const suffix = Date.now().toString().slice(-6);
const threadModel = `e2e-layout-${suffix}`;

test.use({ viewport: { width: 1440, height: 900 } });

interface ThreadDetail { id: string; activeJob: { id: string } | null }
interface ThreadMessage { id: string; role: string; content: string; status: string }

const threadDetail = (token: string, threadId: string): Promise<ThreadDetail> =>
  call<ThreadDetail>('GET', `/projects/${SLUG}/threads/${threadId}`, token);

const threadMessages = (token: string, threadId: string): Promise<{ items: ThreadMessage[] }> =>
  call<{ items: ThreadMessage[] }>('GET', `/projects/${SLUG}/threads/${threadId}/messages?afterSeq=0&limit=200`, token);

/** One JSON line of the thread log stream, newline included. */
const threadLine = (obj: Record<string, unknown>): string => `${JSON.stringify(obj)}\n`;

/** A turn's whole reply: 150 numbered lines, so two of them outgrow the 900px viewport on their own. */
const replyOf = (turn: number): string =>
  Array.from({ length: 150 }, (_, index) => `Turn ${turn} line ${index + 1}`).join('\n');

const TURN_USAGE = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** Polls until the send has created a live THREAD job and persisted the user message. */
async function waitForTurn(token: string, threadId: string): Promise<{ jobId: string; messageId: string }> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const detail = await threadDetail(token, threadId);
    if (detail.activeJob) {
      const { items } = await threadMessages(token, threadId);
      const user = items.find((m) => m.role === 'user' && m.content === 'hello');
      if (user) return { jobId: detail.activeJob.id, messageId: user.id };
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`No live THREAD job / user message for thread ${threadId} within 20 s`);
}

/** Appends JSON lines to the THREAD job's log stream, tracking the offset the server holds. */
class ThreadLog {
  private offset = 0;
  constructor(private readonly runner: ScriptedRunner, private readonly lease: Lease) {}

  async append(...lines: Array<Record<string, unknown>>): Promise<void> {
    const text = lines.map(threadLine).join('');
    await this.runner.putLog(this.lease, 'thread', this.offset, text);
    this.offset += Buffer.byteLength(text);
  }
}

/** Picks the journey's unique native model in the backend picker. */
async function pickModel(page: Page): Promise<void> {
  await page.getByTestId('thread-new-picker').click();
  await page.getByTestId('thread-new-search').fill(threadModel);
  await page.locator(`[data-model="${threadModel}"]`).click();
  await page.getByTestId('thread-new-apply').click();
}

/** Creates a PROJECT thread through /<project>/threads/new and returns its id, leaving the page on the thread. */
async function createProjectThread(page: Page): Promise<string> {
  await webLogin(page);
  await page.goto(`/${SLUG}/threads/new`);
  await waitForHydration(page);
  // A PROJECT thread needs no repository, base ref or feature: the title and the model are the form.
  await page.getByTestId('thread-kind-PROJECT').click();
  await page.getByTestId('thread-settings').click();
  await page.getByTestId('thread-new-title').fill(`Layout journey ${suffix}`);
  await pickModel(page);
  await page.locator('form[data-testid="thread-create-form"] button[type="submit"]').click();
  await page.waitForURL(new RegExp(`/${SLUG}/threads/(?!new$)[A-Za-z0-9_-]+$`), { timeout: 20_000 });
  await waitForHydration(page);
  return page.url().split('/').pop() ?? '';
}

test.describe('thread-responsive-layout US-003: the thread page fills the viewport', () => {
  let token = '';
  let runner: ScriptedRunner;

  test.beforeAll(async () => {
    const session = await login(E2E_ADMIN.email, E2E_ADMIN.password);
    token = session.token;
    runner = await ScriptedRunner.enroll(token, `e2e-thread-layout-${suffix}`, {
      threads: true,
      threadModel,
      capabilities: { ...E2E_RUNNER_CAPABILITIES, projectThreads: true },
    });
    // threadCapacity is admin-set: placement needs it > 0 before it will offer the runner a THREAD job.
    await call<void>('PATCH', `/fleet/runners/${runner.id}`, token, { threadCapacity: 1 });
  });

  test('the transcript is the only scroll area, the composer stays in view and dark colors the document', async ({ page }) => {
    test.setTimeout(180_000);

    const threadId = await createProjectThread(page);

    // Send "hello": the API queues the THREAD job and a pending user message.
    await page.getByTestId('thread-composer-input').fill('hello');
    await page.getByTestId('thread-composer-input').press('Enter');
    const { jobId, messageId } = await waitForTurn(token, threadId);

    // The runner takes the job, reports RUNNING and streams a session with two turns, 150 lines each.
    const lease: Lease = await runner.acceptAssign(jobId);
    await runner.report(lease, [{ type: 'state', payload: { to: 'RUNNING' } }]);
    const log = new ThreadLog(runner, lease);
    await log.append({ type: 'session_started', resumed: false });
    await log.append({ type: 'input_consumed', messageId });
    for (const turn of [1, 2]) {
      const text = replyOf(turn);
      await log.append(
        { type: 'turn_start', turnId: `t${turn}` },
        { type: 'text_delta', turnId: `t${turn}`, round: 0, text },
        { type: 'turn_end', turnId: `t${turn}`, status: 'completed', output: text, usage: TURN_USAGE, costUsd: 0 },
      );
    }

    // The second reply's last line is the observable end of the stream: the transcript is longer than the page.
    await expect(page.getByTestId('thread-message').filter({ hasText: 'Turn 2 line 150' })).toBeVisible({ timeout: 20_000 });

    const geometry = await page.evaluate(() => {
      const root = document.documentElement;
      const timeline = document.querySelector('[data-testid="thread-timeline"]') as HTMLElement | null;
      const composer = document.querySelector('[data-testid="thread-composer"]');
      const composerBox = composer === null ? null : composer.getBoundingClientRect();
      return {
        documentScrollHeight: root.scrollHeight,
        documentClientHeight: root.clientHeight,
        timelineScrollHeight: timeline?.scrollHeight ?? 0,
        timelineClientHeight: timeline?.clientHeight ?? 0,
        composerTop: composerBox?.top ?? Number.NaN,
        composerBottom: composerBox?.bottom ?? Number.NaN,
        viewportHeight: window.innerHeight,
      };
    });

    // The document never scrolls: the layout gave the page the whole viewport height (`fillHeight`).
    expect(geometry.documentScrollHeight).toBeLessThanOrEqual(geometry.documentClientHeight);
    // The transcript is therefore the one scroll area, and it does overflow.
    expect(geometry.timelineScrollHeight).toBeGreaterThan(geometry.timelineClientHeight);
    // The composer is still on screen inside that viewport.
    expect(geometry.composerTop).toBeGreaterThanOrEqual(0);
    expect(geometry.composerBottom).toBeLessThanOrEqual(geometry.viewportHeight);

    // The document's color-scheme follows the theme, so the transcript's thin scrollbar does too.
    await page.evaluate(() => {
      document.documentElement.classList.remove('light');
      document.documentElement.classList.add('dark');
    });
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
      .toBe('dark');
  });
});
