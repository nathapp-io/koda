import { afterAll, describe, expect, test } from 'bun:test';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentSession, SessionEvent } from '@nathapp/nax-agent';
import { createWebExposure, WEB_READ_CAP, type WebRead } from '@nathapp/nax-agent/web';
import { redactSecrets } from '@nathapp/nax-agent/redact';
import { THREAD_STREAM_LIMITS, type ThreadAssign } from '@nathapp/fleet-protocol';
import type { Git } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { ThreadJobRun, THREAD_EVENTS_FILE } from '../../src/thread/thread-job-run';
import { buildWebReview, WebReviewBindings, WEB_REVIEW_BINDING_CAP, enrichApproval } from '../../src/thread/web/web-review';
import { assignFor } from '../helpers/assign';
import { manualClock } from '../helpers/manual-clock';
import { startThreadRun } from '../helpers/thread-running';
import { waitFor } from '../helpers/wait';

const jobId = 'thread-web-review-1';
const leaseEpoch = 1;
const threadId = 'thread-wr1';
const roots: string[] = [];
const tuning = {
  threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0,
  threadSearchTimeoutMs: 1_000, threadSkillFetchTimeoutMs: 1_000,
  logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 10_000, threadRunningAckPollMs: 250, threadRunningAckWaitMs: 0,
};
const completed = { type: 'turn_end', sessionId: threadId, turnId: 'turn-1', at: new Date(0).toISOString(), status: 'completed' } as never;

const read = (seq: number, title: string, url: string): WebRead => ({ seq, tool: 'web__search', title, url, at: '2026-01-01T00:00:00.000Z' });
const exposureOf = (reads: WebRead[], readCount: number, trustedThrough: number | null) =>
  createWebExposure({ exposedAt: '2026-01-01T00:00:00.000Z', seenUrls: [], searches: 0, reads, readCount, trustedThrough, sandboxEscapeAllowed: false });
const ask = (extra: Record<string, unknown> = {}, id = 'req-1') => ({
  type: 'approval_requested', requestId: id, tool: 'web__fetch', summary: 's', reason: 'r',
  expiresAt: '2099-01-01T00:00:00.000Z', webExposure: true, ...extra,
});
const bytesOf = (e: unknown) => Buffer.byteLength(`${JSON.stringify(e)}\n`, 'utf8');

type Step = SessionEvent | (() => Promise<void>);

function setup(exposure: ReturnType<typeof createWebExposure> | null, steps: () => Step[], backendKind: 'native' | 'acp' = 'native') {
  const root = join(import.meta.dir, `.thread-web-review-${crypto.randomUUID()}`);
  roots.push(root);
  const jobDir = join(root, 'workspace', '.jobs', jobId);
  const clock = manualClock(Date.parse('2026-01-01T00:00:00.000Z'));
  const journal = Journal.open(':memory:');
  const thread: ThreadAssign = {
    threadId, action: 'SESSION', kind: 'REPO', feature: `thread-${threadId}`, resume: false, instructions: 'x',
    backend: backendKind === 'native' ? { kind: 'native', model: 'minimax/MiniMax-M3' } : ({ kind: 'acp', agent: 'codex' } as never),
    skills: [], initialMessage: null, web: {},
  };
  journal.insertJob({ assign: assignFor('THREAD', { jobId, thread }), leaseEpoch, repoKey: 'acme/app', jobDir });
  const session: AgentSession = {
    id: threadId, backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
    async *send() {
      for (const step of steps()) {
        if (typeof step === 'function') await step();
        else yield step;
      }
      yield completed as SessionEvent;
    },
    answer: () => 'accepted', cancel: () => undefined, close: async () => undefined,
  };
  const host = {
    sessions: { async open() { return { ok: true as const, session, resumed: false, ...(exposure === null ? {} : { web: { exposure, search: 'on' as const } }) }; } },
    credentials: { async acquire() { return { ok: true as const, credentials: { helper: '/h', binDir: null } }; }, async release() {} },
    git: { async run() { return { code: 0, stdout: '', stderr: '' }; }, async ok() { return ''; } } as Git,
    homeDir: join(root, 'home'), workspaceRoot: join(root, 'workspace'),
    async prepareWorktree() { return { ok: true as const, worktree: join(root, 'wt'), tipSha: 'b'.repeat(40) }; },
    async ensureSkills() { return { ok: true as const }; }, skillOrigin: 'file:///x',
  };
  const logs = { register() {}, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} };
  const run = new ThreadJobRun({
    journal, log: createMemoryLogger(), now: () => new Date(clock.nowMs()), sleep: clock.sleep,
    mutex: { acquire: async () => () => undefined }, logs, host, tuning,
  }, jobId, leaseEpoch);
  return { journal, jobDir, run };
}

async function emitted(steps: () => Step[], exposure: ReturnType<typeof createWebExposure> | null, backend: 'native' | 'acp' = 'native') {
  const context = setup(exposure, steps, backend);
  const { started } = await startThreadRun(context, jobId, leaseEpoch);
  try {
    context.run.command('THREAD_INPUT', { messageId: 'm1', text: 'go' });
    const path = join(context.jobDir, THREAD_EVENTS_FILE);
    await waitFor(async () => (await readFile(path, 'utf8').catch(() => '')).includes('"turn_end"'), { message: 'turn never ended' });
    const lines = (await readFile(path, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    return lines.filter((l) => l.type === 'approval_requested');
  } finally {
    context.run.halt(); await started; context.journal.close();
  }
}

afterAll(async () => { await Promise.all(roots.map((p) => rm(p, { recursive: true, force: true }))); });

describe('thread web review (US-002)', () => {
  test('B1: untrusted reads missing before the first or after the last entry are incomplete', () => {
    const leading = exposureOf([read(2, 't', 'https://a.example/x')], 2, null);
    expect(buildWebReview(ask(), leading)?.incomplete).toBe(true);
    const trailing = exposureOf([read(1, 't', 'https://a.example/x')], 2, null);
    expect(buildWebReview(ask(), trailing)?.incomplete).toBe(true);
    const whole = exposureOf([read(1, 't', 'https://a.example/x')], 1, null);
    expect(buildWebReview(ask(), whole)?.incomplete).toBe(false);
  });

  test('B4: an unexposed exposure yields no review even with reads', () => {
    const unexposed = createWebExposure({ exposedAt: null, seenUrls: [], searches: 0, reads: [read(1, 't', 'https://a.example/x')], readCount: 1, trustedThrough: null, sandboxEscapeAllowed: false } as never);
    if (!unexposed.isExposed()) expect(buildWebReview(ask(), unexposed)).toBeNull();
  });

  test('AC-1: lists the unvouched reads of a human ask with count and completeness', async () => {
    const exposure = exposureOf([read(4, 'Old', 'https://e.org/old'), read(5, 'Guide', 'https://example.org/guide'), read(5, 'FAQ', 'https://example.org/faq')], 5, 4);
    const [line] = await emitted(() => [ask() as never], exposure);
    expect(line?.webReview).toEqual({
      readCount: 5, incomplete: false,
      reads: [{ seq: 5, title: 'Guide', url: 'https://example.org/guide' }, { seq: 5, title: 'FAQ', url: 'https://example.org/faq' }],
    });
  });

  test('AC-2: no review for answerable false, no webExposure, no exposure, acp, zero reads, unsafe counts, decreasing seq, trusted equals count', async () => {
    const one = [read(1, 'A', 'https://e.org/a')];
    const good = () => exposureOf(one, 1, null);
    const cases: Array<[string, Record<string, unknown>, ReturnType<typeof createWebExposure> | null]> = [
      ['answerable false', ask({ answerable: false }), good()],
      ['no webExposure', ask({ webExposure: undefined }), good()],
      ['no exposure', ask(), null],
      ['unexposed', ask(), createWebExposure()],
      ['zero reads', ask(), exposureOf([], 0, null)],
      ['unsafe count', ask(), exposureOf(one, Number.MAX_SAFE_INTEGER + 2, null)],
      ['decreasing seq', ask(), exposureOf([read(3, 'A', 'https://e.org/a'), read(2, 'B', 'https://e.org/b')], 3, null)],
      ['trusted equals count', ask(), exposureOf(one, 1, 1)],
    ];
    for (const [name, event, exposure] of cases) {
      const [line] = await emitted(() => [event as never], exposure);
      expect(line, name).toBeDefined();
      expect('webReview' in (line ?? {}), name).toBe(false);
    }
    const [acp] = await emitted(() => [ask() as never], good(), 'acp');
    expect('webReview' in (acp ?? {})).toBe(false);
  });

  test('AC-3: a full retained history is incomplete even when seqs agree', () => {
    const reads = Array.from({ length: WEB_READ_CAP }, (_, i) => read(60, `T${i}`, `https://e.org/${i}`));
    const review = buildWebReview(ask(), exposureOf(reads, 60, 59));
    expect(review?.incomplete).toBe(true);
    expect(review?.reads).toHaveLength(WEB_READ_CAP);
  });

  test('AC-4: no visible unvouched entries with a positive untrusted count is incomplete', () => {
    const review = buildWebReview(ask(), exposureOf([], 1_000_000_000, 5));
    expect(review).toEqual({ readCount: 1_000_000_000, incomplete: true, reads: [] });
  });

  test('AC-5: 50 large multibyte results fit the line limit, dropping the oldest', () => {
    const reads = Array.from({ length: 50 }, (_, i) => read(i + 1, `${'語'.repeat(190)}${i}`, `https://e.org/${'é'.repeat(200)}/${i}`));
    const exposure = exposureOf(reads.slice(0, 49), 60, 0);
    const big = exposureOf(reads, 60, 0);
    void exposure;
    const review = buildWebReview(ask(), big);
    expect(review).not.toBeNull();
    expect(review?.reads.length).toBeGreaterThan(0);
    expect(bytesOf({ ...ask(), webReview: review })).toBeLessThanOrEqual(THREAD_STREAM_LIMITS.lineMaxBytes);
    expect(review?.reads.length ?? 99).toBeLessThan(50);
    expect(review?.reads.at(-1)?.seq).toBe(50);
    expect(review?.reads[0]?.seq).toBeGreaterThan(1);
  });

  test('AC-6: a byte-trimmed review is incomplete even when part of a sequence was dropped', () => {
    const reads = Array.from({ length: 40 }, (_, i) => read(7, `${'語'.repeat(190)}${i}`, `https://e.org/${'é'.repeat(200)}/${i}`));
    const review = buildWebReview(ask(), exposureOf(reads, 7, 6));
    expect(review?.reads.length ?? 99).toBeLessThan(40);
    expect(new Set(review?.reads.map((r) => r.seq))).toEqual(new Set([7]));
    expect(review?.incomplete).toBe(true);
  });

  test('AC-7: an event that fits only without any review is emitted unchanged', () => {
    const exposure = exposureOf([read(1, 'A', 'https://e.org/a')], 1, null);
    const bare = ask({ summary: 'x'.repeat(THREAD_STREAM_LIMITS.lineMaxBytes - bytesOf(ask()) - 10) });
    expect(bytesOf(bare)).toBeLessThanOrEqual(THREAD_STREAM_LIMITS.lineMaxBytes);
    expect(buildWebReview(bare, exposure)).toBeNull();
    const bindings = new WebReviewBindings();
    expect(enrichApproval(bare, exposure, bindings, 0)).toBe(bare);
    expect(bindings.size).toBe(0);
  });

  test('AC-8: credentials, query and fragment are stripped from the URL', () => {
    const review = buildWebReview(ask(), exposureOf([read(1, 'Docs', 'https://user:pass@example.org/docs?token=private#fragment')], 1, null));
    expect(review?.reads[0]?.url).toBe('https://example.org/docs');
  });

  test('AC-9: an invalid, non-HTTP or oversized single result yields an empty incomplete review', () => {
    const cases = ['not a url', 'ftp://e.org/a', `https://e.org/${'a'.repeat(2001)}`];
    for (const url of cases) {
      expect(buildWebReview(ask(), exposureOf([read(1, 'T', url)], 1, null))).toEqual({ readCount: 1, reads: [], incomplete: true });
    }
    expect(buildWebReview(ask(), exposureOf([read(1, 'T'.repeat(201), 'https://e.org/a')], 1, null))).toEqual({ readCount: 1, reads: [], incomplete: true });
  });

  test('AC-10: a title with a secret shows its redacted value', () => {
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF';
    const title = `key ${secret}`;
    expect(redactSecrets(title)).not.toBe(title);
    const review = buildWebReview(ask(), exposureOf([read(1, title, 'https://e.org/a')], 1, null));
    expect(review?.reads[0]?.title).toBe(redactSecrets(title));
    expect(review?.reads[0]?.title).not.toContain(secret);
  });

  test('AC-11: approval_resolved releases the matching binding', async () => {
    const exposure = exposureOf([read(1, 'A', 'https://e.org/a')], 1, null);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const context = setup(exposure, () => [
      ask() as never,
      () => gate,
      { type: 'approval_resolved', requestId: 'req-1', decision: 'allow', decidedBy: 'person' } as never,
      () => new Promise<void>((r) => setTimeout(r, 200)),
    ]);
    const { started } = await startThreadRun(context, jobId, leaseEpoch);
    try {
      context.run.command('THREAD_INPUT', { messageId: 'm1', text: 'go' });
      await waitFor(() => context.run.webReviewBindingCount === 1, { message: 'binding never held' });
      release();
      await waitFor(() => context.run.webReviewBindingCount === 0, { message: 'binding never released' });
    } finally {
      release(); context.run.halt(); await started; context.journal.close();
    }
  });

  test('AC-12: session teardown leaves a following run with zero bindings', async () => {
    const exposure = exposureOf([read(1, 'A', 'https://e.org/a')], 1, null);
    const context = setup(exposure, () => [ask() as never, () => new Promise<void>((r) => setTimeout(r, 300))]);
    const { started } = await startThreadRun(context, jobId, leaseEpoch);
    context.run.command('THREAD_INPUT', { messageId: 'm1', text: 'go' });
    await waitFor(() => context.run.webReviewBindingCount === 1, { message: 'binding never held' });
    context.run.halt(); await started;
    expect(context.run.webReviewBindingCount).toBe(0);
    context.journal.close();
    const next = setup(exposure, () => []);
    expect(next.run.webReviewBindingCount).toBe(0);
    next.journal.close();
  });

  test('AC-13: with 20 live bindings the 21st request emits no review', () => {
    const exposure = exposureOf([read(1, 'A', 'https://e.org/a')], 1, null);
    const bindings = new WebReviewBindings();
    for (let i = 0; i < WEB_REVIEW_BINDING_CAP; i += 1) {
      expect((enrichApproval(ask({}, `r${i}`), exposure, bindings, 0) as Record<string, unknown>).webReview).toBeDefined();
    }
    const next = enrichApproval(ask({}, 'r20'), exposure, bindings, 0) as Record<string, unknown>;
    expect(next.webReview).toBeUndefined();
    expect(bindings.size).toBe(20);
  });

  test('AC-14: an expired binding frees capacity before the next request', () => {
    const exposure = exposureOf([read(1, 'A', 'https://e.org/a')], 1, null);
    const bindings = new WebReviewBindings();
    const soon = (id: string) => ask({ expiresAt: new Date(1_000).toISOString() }, id);
    for (let i = 0; i < WEB_REVIEW_BINDING_CAP; i += 1) enrichApproval(soon(`r${i}`), exposure, bindings, 0);
    expect(bindings.size).toBe(20);
    const next = enrichApproval(ask({}, 'late'), exposure, bindings, 2_000) as Record<string, unknown>;
    expect(next.webReview).toBeDefined();
    expect(bindings.size).toBe(1);
    expect(bindings.get('late')).toMatchObject({ readCount: 1, incomplete: false });
  });

  test('AC-15: a sequence gap sets incomplete even when another sequence has duplicates', () => {
    const reads = [read(2, 'A', 'https://e.org/a'), read(2, 'B', 'https://e.org/b'), read(5, 'C', 'https://e.org/c')];
    const review = buildWebReview(ask(), exposureOf(reads, 5, 1));
    expect(review?.incomplete).toBe(true);
    expect(review?.reads).toHaveLength(3);
  });
});
