import { afterAll, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentSession, SessionEvent } from '@nathapp/nax-agent';
import { createWebExposure, createWebExposureGuard, type WebExposure, type WebRead } from '@nathapp/nax-agent/web';
import type { ThreadAssign } from '@nathapp/fleet-protocol';
import type { Git } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { ThreadJobRun } from '../../src/thread/thread-job-run';
import { createThreadExposureStore, type ThreadExposureStore } from '../../src/thread/web/exposure-store';
import { refuseGrant } from '../../src/thread/web/web-review';
import { assignFor } from '../helpers/assign';
import { manualClock } from '../helpers/manual-clock';
import { startThreadRun } from '../helpers/thread-running';
import { waitFor } from '../helpers/wait';

const jobId = 'thread-web-grant-1';
const leaseEpoch = 1;
const threadId = 'thread-wg1';
const roots: string[] = [];
const tuning = {
  threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0,
  threadSearchTimeoutMs: 1_000, threadSkillFetchTimeoutMs: 1_000,
  logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 10_000, threadRunningAckPollMs: 250, threadRunningAckWaitMs: 0,
};
const T0 = Date.parse('2026-01-01T00:00:00.000Z');

const read = (seq: number, title: string, url: string): WebRead => ({ seq, tool: 'web__search', title, url, at: '2026-01-01T00:00:00.000Z' });
const exposureOf = (reads: WebRead[], readCount: number, trustedThrough: number | null) =>
  createWebExposure({ exposedAt: '2026-01-01T00:00:00.000Z', seenUrls: ['https://example.org/guide'], searches: 0, reads, readCount, trustedThrough, sandboxEscapeAllowed: false });
const atFive = () => exposureOf([read(4, 'Old', 'https://e.org/old'), read(5, 'Guide', 'https://example.org/guide')], 5, 4);
const ask = (extra: Record<string, unknown> = {}, id = 'req-1') => ({
  type: 'approval_requested', requestId: id, tool: 'Bash', summary: 's', reason: 'r',
  expiresAt: '2099-01-01T00:00:00.000Z', webExposure: true, ...extra,
});
const grantOf = (extra: Record<string, unknown> = {}) => ({ grant: 'until-next-read', throughReadCount: 5, ...extra });
const allowWith = (webTrust: unknown, id = 'req-1') => ({ requestId: id, decision: 'allow', webTrust });

const push = { tool: 'Bash', input: { command: 'git push origin main' }, root: '/repo', resolvedPaths: [], sandboxed: true };
const guardOf = (exposure: WebExposure) => createWebExposureGuard({ exposure, exposedAllowedDomains: [], configuredAllowedDomains: undefined });

type Answer = AgentSession['answer'];

interface Harness {
  run: ThreadJobRun;
  clock: ReturnType<typeof manualClock>;
  order: string[];
  grants: Array<[string, number | undefined]>;
  answers: string[];
  exposure: WebExposure;
  end: () => Promise<void>;
}

/** A native run whose turn emits `events`, then holds open until the test ends. `grant` on the exposure is spied. */
async function harness(opts: {
  exposure: WebExposure;
  events?: unknown[];
  answer?: Answer;
  store?: ThreadExposureStore;
  root?: string;
}): Promise<Harness> {
  const root = opts.root ?? join(import.meta.dir, `.thread-web-grant-${crypto.randomUUID()}`);
  roots.push(root);
  const jobDir = join(root, 'workspace', '.jobs', jobId);
  const clock = manualClock(T0);
  const journal = Journal.open(':memory:');
  const thread: ThreadAssign = {
    threadId, action: 'SESSION', kind: 'REPO', feature: `thread-${threadId}`, resume: false, instructions: 'x',
    backend: { kind: 'native', model: 'minimax/MiniMax-M3' }, skills: [], initialMessage: null, web: {},
  };
  journal.insertJob({ assign: assignFor('THREAD', { jobId, thread }), leaseEpoch, repoKey: 'acme/app', jobDir });
  const order: string[] = [];
  const grants: Array<[string, number | undefined]> = [];
  const answers: string[] = [];
  const exposure = opts.exposure;
  const realGrant = exposure.grant.bind(exposure);
  exposure.grant = (grant, through) => { order.push('grant'); grants.push([grant, through]); realGrant(grant, through); };
  let releaseTurn!: () => void;
  const hold = new Promise<void>((r) => { releaseTurn = r; });
  const session: AgentSession = {
    id: threadId, backend: { kind: 'native', capabilities: {} }, lastTurn: undefined,
    async *send() {
      for (const event of opts.events ?? [ask()]) yield event as SessionEvent;
      await hold;
      yield { type: 'turn_end', sessionId: threadId, turnId: 'turn-1', at: new Date(0).toISOString(), status: 'completed' } as never;
    },
    answer: (requestId, reply) => {
      answers.push(JSON.stringify(reply));
      const status = (opts.answer ?? (() => 'accepted'))(requestId, reply);
      order.push('answer');
      // The resumed tool continuation runs after the answer returns, on the next microtask at the earliest.
      queueMicrotask(() => order.push('continuation'));
      return status;
    },
    cancel: () => undefined, close: async () => undefined,
  };
  const host = {
    sessions: { async open() { return { ok: true as const, session, resumed: false, web: { exposure, search: 'on' as const } }; } },
    credentials: { async acquire() { return { ok: true as const, credentials: { helper: '/h', binDir: null } }; }, async release() {} },
    git: { async run() { return { code: 0, stdout: '', stderr: '' }; }, async ok() { return ''; } } as Git,
    homeDir: join(root, 'home'), workspaceRoot: join(root, 'workspace'),
    async prepareWorktree() { return { ok: true as const, worktree: join(root, 'wt'), tipSha: 'b'.repeat(40) }; },
    async ensureSkills() { return { ok: true as const }; }, skillOrigin: 'file:///x',
    ...(opts.store === undefined ? {} : { exposureStore: () => opts.store as ThreadExposureStore }),
  };
  const logs = { register() {}, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} };
  const run = new ThreadJobRun({
    journal, log: createMemoryLogger(), now: () => new Date(clock.nowMs()), sleep: clock.sleep,
    mutex: { acquire: async () => () => undefined }, logs, host, tuning,
  }, jobId, leaseEpoch);
  const { started } = await startThreadRun({ run, journal, jobDir }, jobId, leaseEpoch);
  run.command('THREAD_INPUT', { messageId: 'm1', text: 'go' });
  let ended = false;
  const end = async () => {
    if (ended) return;
    ended = true;
    releaseTurn(); run.halt(); await started; journal.close();
  };
  return { run, clock, order, grants, answers, exposure, end };
}

async function bound(h: Harness, count = 1): Promise<void> {
  await waitFor(() => h.run.webReviewBindingCount === count, { message: 'binding never held' });
}

afterAll(async () => { await Promise.all(roots.map((p) => rm(p, { recursive: true, force: true }))); });

describe('thread web grant (US-003)', () => {
  test('AC-1: an accepted allow with webTrust grants the bound count synchronously, before the continuation', async () => {
    const h = await harness({ exposure: atFive() });
    try {
      await bound(h);
      const outcome = await h.run.command('THREAD_ANSWER', allowWith(grantOf()));
      expect(outcome).toEqual({ result: 'ok' });
      expect(h.answers).toEqual([JSON.stringify({ decision: 'allow' })]);
      expect(h.grants).toEqual([['until-next-read', 5]]);
      expect(h.order.slice(0, 3)).toEqual(['answer', 'grant', 'continuation']);
      expect(h.exposure.snapshot().trustedThrough).toBe(5);
    } finally { await h.end(); }
  });

  test('AC-2: replaying the accepted answer makes no second grant', async () => {
    const h = await harness({ exposure: atFive() });
    try {
      await bound(h);
      expect(await h.run.command('THREAD_ANSWER', allowWith(grantOf()))).toEqual({ result: 'ok' });
      const replay = await h.run.command('THREAD_ANSWER', allowWith(grantOf()));
      expect(replay.result).toBe('rejected');
      expect(h.grants).toHaveLength(1);
      expect(h.answers).toHaveLength(1);
    } finally { await h.end(); }
  });

  test('AC-3: an invalid webTrust is rejected before session.answer', async () => {
    const h = await harness({ exposure: atFive() });
    try {
      await bound(h);
      const invalid: unknown[] = [
        allowWith(null),
        allowWith([]),
        allowWith(grantOf({ confirmOmitted: false })),
        allowWith(grantOf({ confirmOmitted: 'true' })),
        allowWith(grantOf({ confirmOmitted: null })),
        allowWith(grantOf({ extra: 1 })),
        allowWith(grantOf({ grant: 'forever' })),
        allowWith(grantOf({ throughReadCount: 0 })),
        allowWith(grantOf({ throughReadCount: -5 })),
        allowWith(grantOf({ throughReadCount: 5.5 })),
        allowWith(grantOf({ throughReadCount: Number.MAX_SAFE_INTEGER + 2 })),
        allowWith(grantOf({ throughReadCount: '5' })),
        allowWith(grantOf({ throughReadCount: 4 })),
        allowWith(grantOf({ throughReadCount: 6 })),
        { requestId: 'req-1', decision: 'deny', webTrust: grantOf() },
        { requestId: 'req-1', text: 'yes', webTrust: grantOf() },
        { requestId: 'req-1', decision: 'allow', text: 'yes', webTrust: grantOf() },
      ];
      for (const payload of invalid) {
        const outcome = await h.run.command('THREAD_ANSWER', payload);
        expect(outcome.result, JSON.stringify(payload)).toBe('rejected');
      }
      expect(h.answers).toEqual([]);
      expect(h.grants).toEqual([]);
      expect(h.run.webReviewBindingCount).toBe(1);
    } finally { await h.end(); }
  });

  test('AC-4: an incomplete review without confirmOmitted true is rejected before session.answer', async () => {
    // A sequence gap (seq 2 then seq 5) makes the review incomplete.
    const exposure = exposureOf([read(2, 'A', 'https://e.org/a'), read(5, 'B', 'https://e.org/b')], 5, 1);
    const h = await harness({ exposure });
    try {
      await bound(h);
      expect((await h.run.command('THREAD_ANSWER', allowWith(grantOf()))).result).toBe('rejected');
      expect(h.answers).toEqual([]);
      expect(h.grants).toEqual([]);
    } finally { await h.end(); }
  });

  test('AC-5: an incomplete review with confirmOmitted true grants exactly its captured count', async () => {
    const exposure = exposureOf([read(2, 'A', 'https://e.org/a'), read(5, 'B', 'https://e.org/b')], 5, 1);
    const h = await harness({ exposure });
    try {
      await bound(h);
      expect(await h.run.command('THREAD_ANSWER', allowWith(grantOf({ confirmOmitted: true })))).toEqual({ result: 'ok' });
      expect(h.grants).toEqual([['until-next-read', 5]]);
      expect(h.exposure.snapshot().trustedThrough).toBe(5);
    } finally { await h.end(); }
  });

  test('AC-6: missing, byte-budget fallback, expired, resolved and ordinary bindings are rejected via the run', async () => {
    const missing = await harness({ exposure: atFive() });
    try {
      await bound(missing);
      expect((await missing.run.command('THREAD_ANSWER', allowWith(grantOf(), 'req-other'))).result).toBe('rejected');
      expect(missing.answers).toEqual([]);
    } finally { await missing.end(); }

    // byte-budget fallback: req-1 is emitted without a review, so it has no binding (req-2 proves binding works)
    const huge = await harness({ exposure: atFive(), events: [ask({ summary: 'x'.repeat(250_000) }), ask({}, 'req-2')] });
    try {
      await bound(huge);
      expect((await huge.run.command('THREAD_ANSWER', allowWith(grantOf()))).result).toBe('rejected');
      expect(huge.answers).toEqual([]);
    } finally { await huge.end(); }

    const ordinary = await harness({ exposure: atFive(), events: [ask({ webExposure: undefined }), ask({}, 'req-2')] });
    try {
      await bound(ordinary);
      expect((await ordinary.run.command('THREAD_ANSWER', allowWith(grantOf()))).result).toBe('rejected');
      expect(ordinary.answers).toEqual([]);
    } finally { await ordinary.end(); }

    const expired = await harness({ exposure: atFive(), events: [ask({ expiresAt: new Date(T0 + 10_000).toISOString() })] });
    try {
      await bound(expired);
      expired.clock.advance(20_000);
      expect((await expired.run.command('THREAD_ANSWER', allowWith(grantOf()))).result).toBe('rejected');
      expect(expired.answers).toEqual([]);
    } finally { await expired.end(); }

    const resolved = await harness({ exposure: atFive(), events: [ask(), { type: 'approval_resolved', requestId: 'req-1', decision: 'deny', decidedBy: 'policy' }, ask({}, 'req-2')] });
    try {
      await bound(resolved);
      expect((await resolved.run.command('THREAD_ANSWER', allowWith(grantOf()))).result).toBe('rejected');
      expect(resolved.answers).toEqual([]);
      expect(resolved.grants).toEqual([]);
    } finally { await resolved.end(); }
  });

  test('AC-6: foreign-session, unexposed and zero-read bindings are refused', () => {
    const trust = { throughReadCount: 5, confirmOmitted: false };
    const live = atFive();
    const binding = { readCount: 5, incomplete: false, expiresAtMs: T0 + 60_000, exposure: live };
    expect(refuseGrant(trust, binding, live, T0)).toBeNull();
    expect(refuseGrant(trust, undefined, live, T0)).not.toBeNull();
    expect(refuseGrant(trust, binding, atFive(), T0)).not.toBeNull(); // another session's exposure
    expect(refuseGrant(trust, binding, null, T0)).not.toBeNull(); // session torn down
    const unexposed = createWebExposure();
    expect(refuseGrant(trust, { ...binding, exposure: unexposed }, unexposed, T0)).not.toBeNull();
    expect(refuseGrant({ ...trust, throughReadCount: 0 }, { ...binding, readCount: 0 }, live, T0)).not.toBeNull();
    expect(refuseGrant(trust, { ...binding, expiresAtMs: T0 }, live, T0)).not.toBeNull();
  });

  test('AC-7: a stale grant is rejected when trustedThrough exceeds the bound count or readCount fell below it', async () => {
    const h = await harness({ exposure: atFive() });
    try {
      await bound(h);
      h.exposure.recordRead('web__fetch', [{ title: 'N', url: 'https://e.org/n' }], new Date(T0));
      h.exposure.grant('until-next-read', 6);
      h.grants.length = 0;
      expect((await h.run.command('THREAD_ANSWER', allowWith(grantOf()))).result).toBe('rejected');
      expect(h.answers).toEqual([]);
      expect(h.grants).toEqual([]);
      expect(h.exposure.snapshot().trustedThrough).toBe(6);
    } finally { await h.end(); }
    const shrunk = exposureOf([read(3, 'A', 'https://e.org/a')], 3, null);
    expect(refuseGrant({ throughReadCount: 5, confirmOmitted: false }, { readCount: 5, incomplete: false, expiresAtMs: T0 + 1, exposure: shrunk }, shrunk, T0)).not.toBeNull();
  });

  test('AC-8: expired, cancelled, unknown or thrown session.answer makes no grant', async () => {
    const outcomes: Answer[] = [() => 'expired', () => 'cancelled', () => 'unknown', () => { throw new Error('boom'); }];
    for (const answer of outcomes) {
      const h = await harness({ exposure: atFive(), answer });
      try {
        await bound(h);
        expect((await h.run.command('THREAD_ANSWER', allowWith(grantOf()))).result).toBe('rejected');
        expect(h.answers).toHaveLength(1);
        expect(h.grants).toEqual([]);
        expect(h.exposure.snapshot().trustedThrough).toBe(4);
      } finally { await h.end(); }
    }
  });

  test('AC-9: ordinary allow and deny, sync or promise-returning, leave trustedThrough unchanged', async () => {
    const answers: Answer[] = [() => 'accepted', (() => Promise.resolve('accepted')) as unknown as Answer];
    for (const answer of answers) {
      for (const decision of ['allow', 'deny']) {
        const h = await harness({ exposure: atFive(), answer });
        try {
          await bound(h);
          expect(await h.run.command('THREAD_ANSWER', { requestId: 'req-1', decision })).toEqual({ result: 'ok' });
          expect(h.grants).toEqual([]);
          expect(h.exposure.snapshot().trustedThrough).toBe(4);
        } finally { await h.end(); }
      }
    }
    const legacy = await harness({ exposure: atFive(), answer: (() => Promise.resolve('accepted')) as unknown as Answer });
    try {
      await bound(legacy);
      expect(await legacy.run.command('THREAD_ANSWER', allowWith(grantOf()))).toEqual({ result: 'ok' });
      expect(legacy.grants).toEqual([]);
      expect(legacy.exposure.snapshot().trustedThrough).toBe(4);
    } finally { await legacy.end(); }
  });

  test('AC-10: a sixth read before acceptance leaves trustedThrough at 5', async () => {
    const h = await harness({ exposure: atFive() });
    try {
      await bound(h);
      h.exposure.recordRead('web__fetch', [{ title: 'Six', url: 'https://e.org/six' }], new Date(T0));
      expect(await h.run.command('THREAD_ANSWER', allowWith(grantOf()))).toEqual({ result: 'ok' });
      expect(h.exposure.snapshot()).toMatchObject({ readCount: 6, trustedThrough: 5 });
      expect(guardOf(h.exposure).assess(push)?.row).toBe('git-push');
    } finally { await h.end(); }
  });

  test('AC-11: after a grant through the live count, a synthetic push draws no web-exposure ask', () => {
    const exposure = atFive();
    expect(guardOf(exposure).assess(push)?.row).toBe('git-push');
    exposure.grant('until-next-read', 5);
    expect(guardOf(exposure).assess(push)).toBeUndefined();
  });

  test('AC-12: trust through the current count still asks for an unseen HTTPS fetch', () => {
    const exposure = atFive();
    exposure.grant('until-next-read', 5);
    const decision = guardOf(exposure).assess({ tool: 'web__fetch', input: { url: 'https://unseen.example.net/x' }, root: '/repo', resolvedPaths: [], sandboxed: true });
    expect(decision?.row).toBe('unseen-url');
  });

  test('AC-13: one more read after trust restores the push ask', () => {
    const exposure = atFive();
    exposure.grant('until-next-read', 5);
    expect(guardOf(exposure).assess(push)).toBeUndefined();
    exposure.recordRead('web__search', [{ title: 'More', url: 'https://e.org/more' }], new Date(T0));
    expect(guardOf(exposure).assess(push)?.row).toBe('git-push');
  });

  test('AC-14 / AC-15: a granted thread restores its trust from the store; another thread does not share it', async () => {
    const root = join(import.meta.dir, `.thread-web-grant-${crypto.randomUUID()}`);
    const store = createThreadExposureStore(join(root, 'home'), () => new Date(T0), () => undefined);
    const h = await harness({ exposure: atFive(), store, root });
    try {
      await bound(h);
      expect(await h.run.command('THREAD_ANSWER', allowWith(grantOf()))).toEqual({ result: 'ok' });
    } finally { await h.end(); }
    // `end` awaited the run, whose cleanup awaits the tracked exposure's stop (and so its flush).
    const restored = await store.load(threadId);
    expect(restored).toBeDefined();
    const reopened = createWebExposure(restored);
    expect(reopened.snapshot()).toMatchObject({ readCount: 5, trustedThrough: 5 });
    expect(guardOf(reopened).assess(push)).toBeUndefined();

    // AC-15: another thread in the same store has its own exposure, untouched by the first thread's grant.
    expect(await store.load('thread-other')).toBeUndefined();
    const other = createWebExposure({ exposedAt: '2026-01-01T00:00:00.000Z', seenUrls: [], searches: 0, reads: [read(1, 'A', 'https://e.org/a')], readCount: 1, trustedThrough: null, sandboxEscapeAllowed: false });
    other.onChange(() => undefined);
    const persistence = store.persist('thread-other', other);
    other.recordUrls(['https://e.org/b']);
    await persistence.stop();
    const otherRestored = createWebExposure(await store.load('thread-other'));
    expect(otherRestored.snapshot().trustedThrough).toBeNull();
    expect(guardOf(otherRestored).assess(push)?.row).toBe('git-push');
    expect(guardOf(createWebExposure(await store.load(threadId))).assess(push)).toBeUndefined();
  });
});
