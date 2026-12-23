import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ThreadAssign, ThreadMockSet } from '@nathapp/fleet-protocol';
import { createGit } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { parseAssign } from '../../src/supervisor/assign-parser';
import { RepoMutex } from '../../src/supervisor/repo-mutex';
import { ServerClient } from '../../src/sync/http';
import { ThreadJobRun, type ThreadHostDeps } from '../../src/thread/thread-job-run';
import { threadWorktreeDir } from '../../src/thread/thread-paths';
import { assignFor } from '../helpers/assign';
import { git, isolateGit, makeOrigin } from '../helpers/git-fixture';
import { isNaxSandboxed } from '../helpers/test-environment';
import { makeTempDirs } from '../helpers/tmp';

/**
 * mock-publish: a PUBLISH job over real git and the real `ServerClient`, against a fake of the runner mock route.
 * Skipped in the nax sandbox, which has no listening sockets.
 */
beforeAll(isolateGit);
const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

const BODIES: Record<string, string> = { mock_1: '<!doctype html><p>inbox</p>', mock_2: '<!doctype html><p>row</p>' };
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const ref = (id: string, slug: string) => ({ id, slug, version: 1, sha256: sha(BODIES[id] ?? ''), bytes: Buffer.byteLength(BODIES[id] ?? '') });
const TWO: ThreadMockSet = { sha256: '1'.repeat(64), mocks: [ref('mock_1', 'inbox'), ref('mock_2', 'inbox-row')] };
const EMPTY: ThreadMockSet = { sha256: '2'.repeat(64), mocks: [] };
const MOCKS = '.nax/features/divide/mocks';

describe.skipIf(isNaxSandboxed())('publishing a thread with mocks', () => {
  test('commits both mocks with the stored bytes, then commits their removal for an empty set', async () => {
    const requests: string[] = [];
    const api = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(request) {
        const url = new URL(request.url);
        const match = /^\/api\/fleet\/runner\/jobs\/([^/]+)\/thread-mocks\/([^/]+)\/versions\/1$/.exec(url.pathname);
        requests.push(`${url.pathname}${url.search}`);
        const body = match === null ? undefined : BODIES[match[2] ?? ''];
        return body === undefined ? new Response('not found', { status: 404 }) : new Response(body, { headers: { 'content-type': 'application/octet-stream' } });
      },
    });
    const root = await tmp.make('thread-mock-publish');
    try {
      const client = new ServerClient({ serverUrl: `http://127.0.0.1:${api.port}`, apiKey: 'kr_test' });
      const homeDir = join(root, 'home');
      const workspaceRoot = join(root, 'workspace');
      const origin = await makeOrigin(root, 'origin', { files: { 'README.md': 'main\n' } });
      const clone = join(workspaceRoot, 'acme', 'app');
      await mkdir(join(homeDir, 'threads', 't1'), { recursive: true });
      await git(root, 'clone', '-q', origin.url, clone);
      const worktree = threadWorktreeDir(homeDir, 't1');
      await git(clone, 'worktree', 'add', '-q', '--detach', worktree, 'HEAD');

      const publish = async (jobId: string, mocks: ThreadMockSet) => {
        const thread: ThreadAssign = {
          threadId: 't1', action: 'PUBLISH', feature: 'divide', title: 'Mocks', resume: false, instructions: '',
          backend: { kind: 'native' }, skills: [], initialMessage: null, mocks,
        };
        const parsed = parseAssign({ commandId: 'c1', type: 'ASSIGN', jobId, leaseEpoch: 1, payload: assignFor('THREAD', { jobId, thread }) as never });
        if (!parsed.ok) throw new Error(parsed.detail);
        const journal = Journal.open(':memory:');
        const jobDir = join(workspaceRoot, '.jobs', jobId);
        await mkdir(jobDir, { recursive: true });
        journal.insertJob({ assign: parsed.assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir });
        const host: ThreadHostDeps = {
          sessions: { async open() { throw new Error('an action job opens no session'); } },
          credentials: { async acquire() { return { ok: true as const, credentials: { helper: null, binDir: null } }; }, async release() {} },
          git: createGit(), homeDir, workspaceRoot,
          async ensureSkills() { throw new Error('an action job fetches no skills'); },
          threadMocks: { fetch: (args) => client.getThreadMock(args) },
        };
        const run = new ThreadJobRun({
          journal, host, mutex: new RepoMutex(), log: createMemoryLogger(), now: () => new Date('2026-01-01T00:00:00.000Z'),
          sleep: async () => undefined, logs: { register() {}, wake() {}, async drain() { return 'drained' as const; }, stopJob() {} },
          tuning: {
            threadIdleMs: 60_000, threadHeartbeatMs: 30_000, threadWakeGapMs: 0, threadSearchTimeoutMs: 1_000, threadSkillFetchTimeoutMs: 1_000,
            logDrainTimeoutMs: 1_000, threadCloseTimeoutMs: 10_000, threadRunningAckPollMs: 250, threadRunningAckWaitMs: 0,
          },
        }, jobId, 1);
        try {
          await run.start('prepare');
          const text = await readFile(join(jobDir, 'thread-events.jsonl'), 'utf8');
          return text.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>).find((line) => line['type'] === 'published');
        } finally {
          journal.close();
        }
      };

      const first = await publish('j1', TWO);
      expect(first).toMatchObject({ paths: [`${MOCKS}/inbox-row.html`, `${MOCKS}/inbox.html`], mockSetSha256: TWO.sha256 });
      expect(first).not.toHaveProperty('mockSkip');
      expect(await git(clone, 'show', `refs/heads/feat/divide:${MOCKS}/inbox.html`)).toBe(BODIES['mock_1']);
      expect(await git(clone, 'show', `refs/heads/feat/divide:${MOCKS}/inbox-row.html`)).toBe(BODIES['mock_2']);
      expect(requests).toEqual([
        '/api/fleet/runner/jobs/j1/thread-mocks/mock_1/versions/1?leaseEpoch=1',
        '/api/fleet/runner/jobs/j1/thread-mocks/mock_2/versions/1?leaseEpoch=1',
      ]);

      const second = await publish('j2', EMPTY);
      expect(second).toMatchObject({ paths: [`${MOCKS}/inbox-row.html`, `${MOCKS}/inbox.html`], mockSetSha256: EMPTY.sha256 });
      expect(second).not.toHaveProperty('mockSkip');
      expect(await git(clone, 'ls-tree', '-r', '--name-only', 'refs/heads/feat/divide')).toBe('README.md');
    } finally {
      api.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });
});
