import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ThreadOpenWorktreeResponse, ThreadWorktreeAssign } from '@nathapp/fleet-protocol';
import type { Git, GitOptions, GitResult } from '../../src/executor/git';
import { createGit } from '../../src/executor/git';
import { Journal } from '../../src/journal/journal';
import { CredentialBroker } from '../../src/credentials/broker';
import { TokenCache } from '../../src/credentials/token-cache';
import { createMemoryLogger } from '../../src/logger';
import { repoDirFor } from '../../src/paths/safe-segment';
import { ServerClient } from '../../src/sync/http';
import { RepoMutex } from '../../src/supervisor/repo-mutex';
import { buildProjectCodeTools, type ProjectCodePin } from '../../src/thread/project-code/code-tools';
import { prepareProjectWorktrees, ProjectWorktreeSet, type ProjectWorktreeEntry } from '../../src/thread/project-worktrees';
import { threadMetaPath, threadProjectDir, threadProjectWorktreeDir } from '../../src/thread/thread-paths';
import { writeThreadMeta, type PrepareThreadWorktreeInput, type ThreadMetaWorktree, type ThreadWorktreeResult } from '../../src/thread/thread-worktree';
import { buildProjectThreadTools } from '../../src/thread/tools';
import { openWorktreeTool, type OpenThreadWorktreeFn, type OpenWorktreeToolContext } from '../../src/thread/tools/open-worktree';
import type { ThreadToolContext } from '../../src/thread/tools/types';
import { writeDocTool } from '../../src/thread/tools/write-doc';
import { assignFor } from '../helpers/assign';
import { git, isolateGit, makeOrigin } from '../helpers/git-fixture';
import { waitFor } from '../helpers/wait';

/**
 * US-012: `koda_open_worktree` opens one worktree of a PROJECT thread through the runner's open route, prepares it
 * with US-011's preparation and hands it to the session's code and doc tools. Real git over a temporary origin, and a
 * loopback HTTP stub answering the route — the client is the production `ServerClient`.
 */
beforeAll(isolateGit);
const contexts: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of contexts.splice(0)) await cleanup(); });

const threadId = 't1';
const jobId = 'j-open';
const leaseEpoch = 3;
const APP = { repoId: 'r-app', owner: 'acme', name: 'app' } as const;
const openedWorktree: ThreadWorktreeAssign = {
  repoId: APP.repoId, owner: APP.owner, name: APP.name, defaultBranch: 'main',
  cloneUrl: 'https://github.com/acme/app.git', feature: 'f', baseRef: 'main',
};

interface SetupOptions {
  /** The route's answer for one call; the default is a newly created worktree of acme/app on the asked feature. */
  readonly answer?: (call: { repo: string; feature?: string; baseRef?: string }) => ThreadOpenWorktreeResponse;
  /** `created` of the default answer; a mutable box so a test can flip it between two calls. */
  readonly created?: { value: boolean };
  /** Worktrees the session already holds before the open. */
  readonly worktrees?: readonly ProjectWorktreeEntry[];
  /** The one-worktree step, when a test replaces it. */
  readonly prepareWorktree?: (input: PrepareThreadWorktreeInput) => Promise<ThreadWorktreeResult>;
  /** US-006: a git that blocks a clone or a fetch, instead of the real one. */
  readonly git?: Git;
  /** US-006: the route itself, when a test observes its arguments or keeps it pending instead of the loopback stub. */
  readonly openThreadWorktree?: OpenThreadWorktreeFn;
  /** US-006: the session's own signal, aborted when the session closes or halts. */
  readonly sessionSignal?: AbortSignal;
  /** Tests whether an absent policy keeps the production-local-clone default. */
  readonly omitAllowLocalCloneUrls?: boolean;
}

async function setup(options: SetupOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'open-worktree-'));
  const homeDir = join(root, 'home');
  const workspaceRoot = join(root, 'workspace');
  const origin = await makeOrigin(root, 'app-origin', { files: { 'README.md': 'app main\n' } });
  const worktreeOf = (feature: string): ThreadWorktreeAssign => ({
    repoId: APP.repoId, owner: APP.owner, name: APP.name, defaultBranch: 'main',
    cloneUrl: origin.url, feature, baseRef: 'main',
  });

  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = await request.json().catch(() => null) as { repo: string; feature?: string; baseRef?: string } | null;
      requests.push({ method: request.method, path: `${url.pathname}${url.search}`, body });
      const call = body ?? { repo: '' };
      const answer = options.answer?.(call)
        ?? { ok: true as const, created: options.created?.value ?? true, worktree: worktreeOf(call.feature ?? 'f') };
      return new Response(JSON.stringify({ ret: 0, data: answer }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    },
  });
  const client = new ServerClient({ serverUrl: `http://127.0.0.1:${server.port}`, apiKey: 'kr_test' });

  const jobDir = join(workspaceRoot, '.jobs', jobId);
  await mkdir(jobDir, { recursive: true });
  const journal = Journal.open(':memory:');
  journal.insertJob({ assign: assignFor('THREAD', { jobId }), leaseEpoch, repoKey: 'acme/app', jobDir });
  const row = journal.getJob(jobId, leaseEpoch);
  if (row === null) throw new Error('job row missing');

  const calls: string[] = [];
  const credentials = {
    async acquireRepo(_row: unknown, repo: { repoId: string; cloneUrl: string }) {
      calls.push(`acquire:${repo.repoId}`);
      return { ok: true as const, credentials: { helper: null, binDir: null } };
    },
    async releaseRepo(_row: unknown, repoId: string) { calls.push(`release:${repoId}`); },
    async dropRepo(_row: unknown, repoId: string) { calls.push(`drop:${repoId}`); },
  };
  const worktrees = new ProjectWorktreeSet(options.worktrees ?? []);
  const mutex = new RepoMutex();
  const context: OpenWorktreeToolContext = {
    git: options.git ?? createGit(), mutex, credentials, row, homeDir, workspaceRoot, threadId,
    identity: { owner: APP.owner, repo: APP.name },
    worktrees,
    openThreadWorktree: options.openThreadWorktree ?? ((args) => client.openThreadWorktree(args)),
    ...(options.omitAllowLocalCloneUrls === true ? {} : { allowLocalCloneUrls: true }),
    log: createMemoryLogger(),
    ...(options.prepareWorktree === undefined ? {} : { prepareWorktree: options.prepareWorktree }),
    ...(options.sessionSignal === undefined ? {} : { sessionSignal: options.sessionSignal }),
  };
  contexts.push(async () => {
    server.stop(true);
    journal.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root, homeDir, workspaceRoot, origin, requests, calls, worktrees, context, client, row, mutex,
    dir: threadProjectWorktreeDir(homeDir, threadId, APP.owner, APP.name),
    cloneDir: repoDirFor(workspaceRoot, APP.owner, APP.name),
    worktreeOf,
    /** A call with a turn, as the session makes it: `signal` aborts when the turn is cancelled or times out. */
    run: (input: unknown, signal: AbortSignal = new AbortController().signal) => openWorktreeTool(context).run(input, {
      sessionId: 's1', toolCallId: 'call1', signal,
    }),
    /** US-006: a call with no tool context at all, as a caller that supplies no abort signals makes it. */
    runWithoutContext: (input: unknown) => openWorktreeTool(context).run(input),
    seedMeta: (entries: readonly ThreadMetaWorktree[]) => writeThreadMeta(homeDir, threadId, { worktrees: entries }),
    async meta(): Promise<Record<string, unknown> | null> {
      const text = await readFile(threadMetaPath(homeDir, threadId), 'utf8').catch(() => null);
      return text === null ? null : JSON.parse(text) as Record<string, unknown>;
    },
  };
}

describe('koda_open_worktree (US-012)', () => {
  test('AC-1: opens through ServerClient.openThreadWorktree, leaves the worktree and answers Opened', async () => {
    const c = await setup();
    const result = await c.run({ repo: 'acme/app', feature: 'f' });

    expect(result).toEqual({ content: 'Opened acme/app on feat/f at worktrees/acme/app. Its spec, if one is wanted, is .nax/features/f/spec.md (write_doc with repo acme/app).' });
    expect(c.requests).toEqual([{
      method: 'POST',
      path: `/api/fleet/runner/jobs/${jobId}/thread-worktrees?leaseEpoch=${leaseEpoch}`,
      body: { repo: 'acme/app', feature: 'f' },
    }]);
    expect(existsSync(c.dir)).toBe(true);
    expect(await git(c.dir, 'rev-parse', 'HEAD')).toBe(await git(c.origin.dir, 'rev-parse', 'main'));
    expect(await git(c.cloneDir, 'worktree', 'list')).toContain(c.dir);
  });

  test('AC-2: a refusal from the route answers an error naming the reason and creates no directory', async () => {
    const c = await setup({ answer: () => ({ ok: false, reason: 'feature_taken' }) });

    const result = await c.run({ repo: 'acme/app', feature: 'f' });

    expect(result.isError).toBe(true);
    expect(result.content).toContain('feature_taken');
    expect(existsSync(c.dir)).toBe(false);
  });

  test('AC-3: a failed preparation answers an error with the reason and calls the route once', async () => {
    const c = await setup({ prepareWorktree: async () => ({ ok: false, reason: 'worktree_conflict' }) });

    const result = await c.run({ repo: 'acme/app', feature: 'f' });

    expect(result.isError).toBe(true);
    expect(result.content).toContain('worktree_conflict');
    expect(c.requests).toHaveLength(1);
    expect(c.worktrees.find('acme/app')).toBeUndefined();
  });

  test('AC-4: thread.json lists the new worktree beside the ones already recorded', async () => {
    const c = await setup();
    const other: ThreadMetaWorktree = {
      repoId: 'r-lib', repoDir: repoDirFor(c.workspaceRoot, 'acme', 'lib'),
      dir: threadProjectWorktreeDir(c.homeDir, threadId, 'acme', 'lib'),
    };
    await c.seedMeta([other]);

    await c.run({ repo: 'acme/app', feature: 'f' });

    const meta = await c.meta() as { worktrees: (ThreadMetaWorktree & { lastUsedAt?: number })[] };
    expect(meta.worktrees).toHaveLength(2);
    expect(meta.worktrees[0]).toEqual(other);
    expect(meta.worktrees[1]).toMatchObject({ repoId: APP.repoId, repoDir: c.cloneDir, dir: c.dir });
    expect(typeof meta.worktrees[1]?.lastUsedAt).toBe('number');
  });

  test('AC-5: created: false for a worktree the session already has answers Opened without a second worktree', async () => {
    const created = { value: true };
    const c = await setup({ created });
    expect(await c.run({ repo: 'acme/app', feature: 'f' })).toEqual({ content: 'Opened acme/app on feat/f at worktrees/acme/app. Its spec, if one is wanted, is .nax/features/f/spec.md (write_doc with repo acme/app).' });

    created.value = false;
    const second = await c.run({ repo: 'acme/app', feature: 'f' });

    expect(second).toEqual({ content: 'Opened acme/app on feat/f at worktrees/acme/app. Its spec, if one is wanted, is .nax/features/f/spec.md (write_doc with repo acme/app).' });
    expect(c.requests).toHaveLength(2);
    const listed = (await git(c.cloneDir, 'worktree', 'list')).split('\n').filter((line) => line.includes(c.dir));
    expect(listed).toHaveLength(1);
    expect(c.calls.filter((call) => call === 'acquire:r-app')).toHaveLength(1);
  });

  test('AC-14: dropRepo is called for the repository before acquireRepo', async () => {
    const c = await setup();

    await c.run({ repo: 'acme/app', feature: 'f' });

    expect(c.calls).toContain('drop:r-app');
    expect(c.calls.indexOf('drop:r-app')).toBeLessThan(c.calls.indexOf('acquire:r-app'));
  });

  test('AC-14: CredentialBroker.dropRepo forgets the repository token the next acquire must not reuse', async () => {
    const c = await setup();
    const now = Date.parse('2026-12-16T00:00:00.000Z');
    const tokens = new TokenCache({ refreshMarginMs: 100, cooldownMs: 10 });
    const broker = new CredentialBroker({
      tokens, socketDir: '/tmp/koda-runner-unused', runnerId: 'run', selfCommand: ['runner'],
      nowMs: () => now, sleep: async () => undefined, timing: { waitMs: 10, serveWaitMs: 10, pollMs: 1 },
    });
    tokens.want(c.row.jobId, leaseEpoch, APP.repoId);
    tokens.apply([{ jobId: c.row.jobId, leaseEpoch, repoId: APP.repoId }], [{
      jobId: c.row.jobId, repoId: APP.repoId, username: 'x-access-token', token: 'read-only',
      expiresAt: new Date(now + 60_000).toISOString(),
    }], [], now);
    expect(tokens.state(c.row.jobId, leaseEpoch, now, APP.repoId)).toMatchObject({ kind: 'token' });

    await broker.dropRepo(c.row, APP.repoId);

    // Neither the cached token nor the wanted entry survives, so the acquire that follows asks the server again.
    expect(tokens.state(c.row.jobId, leaseEpoch, now, APP.repoId)).toEqual({ kind: 'pending' });
    expect(tokens.wanted(c.row.jobId, leaseEpoch, APP.repoId)).toBe(false);
    tokens.want(c.row.jobId, leaseEpoch, APP.repoId);
    expect(tokens.requests(now)).toEqual([{ jobId: c.row.jobId, leaseEpoch, repoId: APP.repoId }]);
  });

  test('a baseRef the agent names is sent in the route body', async () => {
    const c = await setup();

    await c.run({ repo: 'acme/app', feature: 'f', baseRef: 'release/1.0' });

    expect(c.requests[0]?.body).toEqual({ repo: 'acme/app', feature: 'f', baseRef: 'release/1.0' });
  });

  test('US-007 AC-8/9: refuses a malformed opened worktree without preparation', async () => {
    const prepared: PrepareThreadWorktreeInput[] = [];
    const c = await setup({
      answer: () => ({ ok: true, created: true, worktree: { ...openedWorktree, host: 'x'.repeat(256) } }),
      prepareWorktree: async (input) => { prepared.push(input); return { ok: false, reason: 'unexpected' }; },
    });
    const result = await c.run({ repo: 'acme/app', feature: 'f' });
    expect(result).toEqual({ content: 'open worktree refused: invalid worktree', isError: true });
    expect(prepared).toEqual([]);
  });

  test('US-007 AC-10/14: refuses an answer for a different repository without preparation', async () => {
    const prepared: PrepareThreadWorktreeInput[] = [];
    const c = await setup({
      answer: () => ({ ok: true, created: true, worktree: { ...openedWorktree, owner: 'acme', name: 'other' } }),
      prepareWorktree: async (input) => { prepared.push(input); return { ok: false, reason: 'unexpected' }; },
    });
    const result = await c.run({ repo: 'acme/app', feature: 'f' });
    expect(result).toEqual({ content: 'open worktree refused: invalid worktree', isError: true });
    expect(prepared).toEqual([]);
  });

  test('US-007 AC-11: refuses a local clone URL when the context policy is unset', async () => {
    const prepared: PrepareThreadWorktreeInput[] = [];
    const c = await setup({
      omitAllowLocalCloneUrls: true,
      answer: () => ({ ok: true, created: true, worktree: { ...openedWorktree, cloneUrl: 'file:///tmp/r.git' } }),
      prepareWorktree: async (input) => { prepared.push(input); return { ok: false, reason: 'unexpected' }; },
    });
    const result = await c.run({ repo: 'acme/app', feature: 'f' });
    expect(result).toEqual({ content: 'open worktree refused: invalid worktree', isError: true });
    expect(prepared).toEqual([]);
  });

  test('US-007 AC-15: surfaces the route worktree_limit refusal', async () => {
    const c = await setup({ answer: () => ({ ok: false, reason: 'worktree_limit' }) });
    expect(await c.run({ repo: 'acme/app', feature: 'f' })).toEqual({ content: 'open worktree refused: worktree_limit', isError: true });
  });
});

/**
 * US-006 (R-L4): the open follows the turn's abort signal — the route call, the clone and the fetch stop with it, and
 * nothing is left locked. The route double behaves as the HTTP client does: pending until its signal aborts.
 */
describe('koda_open_worktree abort signal (US-006)', () => {
  type OpenArgs = Parameters<OpenThreadWorktreeFn>[0];

  /** The open's answer, or null when it has not settled in time — an open that was never told the turn was cancelled. */
  async function settledWithin<T>(running: Promise<T>, ms = 2_000): Promise<T | null> {
    return Promise.race([running, Bun.sleep(ms).then(() => null)]);
  }

  /**
   * The route, as `ServerClient.openThreadWorktree` behaves: it stays pending, and rejects when the signal it was given
   * aborts. Given no signal it never learns of the abort, so it stays pending for good.
   */
  function pendingOpen(seen: OpenArgs[]): OpenThreadWorktreeFn {
    return (args) => {
      seen.push(args);
      return new Promise<never>((_resolve, reject) => {
        const signal = args.signal;
        if (signal === undefined) return;
        if (signal.aborted) { reject(new Error('turn aborted')); return; }
        signal.addEventListener('abort', () => reject(new Error('turn aborted')), { once: true });
      });
    };
  }

  /**
   * A git that blocks one command until the signal it was given aborts and then fails, as `createGit` kills the child
   * and the call fails. A blocked call given no signal fails at once and says so, so a missing signal is not mistaken
   * for a cancelled one.
   */
  function abortBlockedGit(blocked: 'clone' | 'fetch') {
    const calls: { args: readonly string[]; options: GitOptions }[] = [];
    const started = Promise.withResolvers<void>();
    const block = (command: string, signal: AbortSignal | undefined): Promise<never> => new Promise<never>((_resolve, reject) => {
      if (signal === undefined) { reject(new Error(`${command} call had no signal`)); return; }
      const stopped = () => reject(new Error(`${command} stopped by its signal`));
      if (signal.aborted) { stopped(); return; }
      signal.addEventListener('abort', stopped, { once: true });
    });
    const answer = async (args: readonly string[], options: GitOptions): Promise<GitResult> => {
      calls.push({ args, options });
      if (args[0] === blocked) {
        started.resolve();
        return await block(args[0], options.signal);
      }
      // A clone that succeeds leaves the `.git` the next `isClone` check looks for, as the real one does.
      if (args[0] === 'clone') await mkdir(join(String(args.at(-1)), '.git'), { recursive: true });
      return { code: 0, stdout: '', stderr: '' };
    };
    const git: Git = {
      run: (args, options) => answer(args, options),
      async ok(args, options) {
        const result = await answer(args, options);
        if (result.code !== 0) throw new Error(result.stderr);
        return result.stdout;
      },
    };
    return {
      git, calls, started: started.promise,
      /** The signal the blocked command was given, when the command ran at all. */
      signalFor: (command: string) => calls.find(({ args }) => args[0] === command)?.options.signal,
    };
  }

  test('US-006 AC-1: a run whose turn signal is already aborted answers open cancelled', async () => {
    const c = await setup();

    const result = await c.run({ repo: 'acme/app', feature: 'f' }, AbortSignal.abort());

    expect(result).toEqual({ content: 'open cancelled', isError: true });
    expect(c.calls).toEqual([]);
    expect(existsSync(c.dir)).toBe(false);
  });

  test('US-006 AC-2: a cancelled run never calls openThreadWorktree', async () => {
    const seen: OpenArgs[] = [];
    const c = await setup({ openThreadWorktree: pendingOpen(seen) });

    const result = await settledWithin(c.run({ repo: 'acme/app', feature: 'f' }, AbortSignal.abort()));

    expect(result).toEqual({ content: 'open cancelled', isError: true });
    expect(seen).toEqual([]);
    expect(c.requests).toEqual([]);
  });

  test('US-006 AC-3: the signal openThreadWorktree gets aborts when the turn signal is aborted', async () => {
    const seen: OpenArgs[] = [];
    const c = await setup({ openThreadWorktree: pendingOpen(seen) });
    const turn = new AbortController();

    const running = c.run({ repo: 'acme/app', feature: 'f' }, turn.signal);
    await waitFor(() => seen.length === 1);
    expect(seen[0]).toEqual({ jobId, leaseEpoch, repo: 'acme/app', feature: 'f', signal: expect.any(AbortSignal) });
    expect(seen[0]?.signal?.aborted).toBe(false);

    turn.abort();
    await running;

    expect(seen[0]?.signal?.aborted).toBe(true);
  });

  test('US-006 AC-4: the signal openThreadWorktree gets aborts when the session signal is aborted', async () => {
    const seen: OpenArgs[] = [];
    const session = new AbortController();
    const c = await setup({ openThreadWorktree: pendingOpen(seen), sessionSignal: session.signal });

    const running = c.run({ repo: 'acme/app', feature: 'f' });
    await waitFor(() => seen.length === 1);
    expect(seen[0]?.signal?.aborted).toBe(false);

    session.abort();
    await running;

    expect(seen[0]?.signal?.aborted).toBe(true);
  });

  test('US-006 AC-5: an open aborted while the route is pending answers an error and prepares nothing', async () => {
    const seen: OpenArgs[] = [];
    const prepared: PrepareThreadWorktreeInput[] = [];
    const c = await setup({
      openThreadWorktree: pendingOpen(seen),
      prepareWorktree: async (input) => { prepared.push(input); return { ok: false, reason: 'must not run' }; },
    });
    const turn = new AbortController();

    const running = c.run({ repo: 'acme/app', feature: 'f' }, turn.signal);
    await waitFor(() => seen.length === 1);
    turn.abort();
    const result = await settledWithin(running);

    expect(result?.isError).toBe(true);
    expect(prepared).toEqual([]);
  });

  test('US-006 AC-9: an open aborted during the clone of the real preparation fails', async () => {
    const turn = new AbortController();
    const blocked = abortBlockedGit('clone');
    const c = await setup({ git: blocked.git });

    const running = c.run({ repo: 'acme/app', feature: 'f' }, turn.signal);
    await blocked.started;
    turn.abort();
    const result = await running;

    expect(result).toEqual({ content: 'open worktree failed: workspace: clone stopped by its signal', isError: true });
    expect(c.worktrees.find('acme/app')).toBeUndefined();
  });

  test('US-006 AC-10: the repository mutex is released after an open aborted during the clone', async () => {
    const turn = new AbortController();
    const blocked = abortBlockedGit('clone');
    const c = await setup({ git: blocked.git });

    const running = c.run({ repo: 'acme/app', feature: 'f' }, turn.signal);
    await blocked.started;
    // The clone runs under the repository's key, so a cancelled open that kept it would block every later one.
    expect(c.mutex.isLocked('acme/app')).toBe(true);

    turn.abort();
    const result = await running;

    expect(result.isError).toBe(true);
    expect(blocked.signalFor('clone')?.aborted).toBe(true);
    expect(c.mutex.isLocked('acme/app')).toBe(false);
  });

  test('US-006 AC-11: an open whose route rejects with turn aborted answers the sanitized failure', async () => {
    const seen: OpenArgs[] = [];
    const c = await setup({ openThreadWorktree: pendingOpen(seen) });
    const turn = new AbortController();

    const running = c.run({ repo: 'acme/app', feature: 'f' }, turn.signal);
    await waitFor(() => seen.length === 1);
    turn.abort();
    const result = await settledWithin(running);

    expect(result).toEqual({ content: 'open worktree failed: turn aborted', isError: true });
  });

  test('US-006 AC-12: an open aborted during the fetch of the real preparation fails', async () => {
    const turn = new AbortController();
    const blocked = abortBlockedGit('fetch');
    const c = await setup({ git: blocked.git });

    const running = c.run({ repo: 'acme/app', feature: 'f' }, turn.signal);
    await blocked.started;
    turn.abort();
    const result = await running;

    expect(result).toEqual({ content: 'open worktree failed: workspace: fetch stopped by its signal', isError: true });
    expect(blocked.signalFor('fetch')?.aborted).toBe(true);
  });

  test('US-006 AC-13: the repository mutex is released after an open aborted during the fetch', async () => {
    const turn = new AbortController();
    const blocked = abortBlockedGit('fetch');
    const c = await setup({ git: blocked.git });

    const running = c.run({ repo: 'acme/app', feature: 'f' }, turn.signal);
    await blocked.started;
    turn.abort();
    const result = await running;

    expect(result.isError).toBe(true);
    expect(blocked.signalFor('fetch')?.aborted).toBe(true);
    expect(c.mutex.isLocked('acme/app')).toBe(false);
  });

  test('US-006 AC-14: a call with no tool context and no session signal still opens the worktree', async () => {
    const c = await setup();

    const result = await c.runWithoutContext({ repo: 'acme/app', feature: 'f' });

    expect(result).toEqual({ content: 'Opened acme/app on feat/f at worktrees/acme/app. Its spec, if one is wanted, is .nax/features/f/spec.md (write_doc with repo acme/app).' });
    expect(existsSync(c.dir)).toBe(true);
    expect(c.requests).toHaveLength(1);
  });
});

describe('PROJECT session tool set (US-012)', () => {
  test('AC-13: buildProjectThreadTools offers koda_open_worktree and write_doc only with a worktree set', async () => {
    const c = await setup();
    const base = {
      worktree: join(c.homeDir, 'threads', threadId, 'project'), skillsRoot: join(c.homeDir, 'skills'), skills: [],
      git: { run: async () => ({ code: 0, stdout: '', stderr: '' }), ok: async () => '' } as Git,
      searchTimeoutMs: 1_000, nowMs: () => 0,
    };

    expect(buildProjectThreadTools(base).map((tool) => tool.name)).toEqual(['load_skill', 'read_skill_file']);
    expect(buildProjectThreadTools({ ...base, worktrees: new ProjectWorktreeSet([]), openWorktree: c.context })
      .map((tool) => tool.name)).toEqual(['load_skill', 'read_skill_file', 'koda_open_worktree', 'write_doc', 'delete_doc']);
  });
});

/**
 * A PROJECT session's repositories: two pinned mirrors, and a real worktree of acme/app prepared through US-011's
 * preparation. `acme/lib` has no worktree, so it is the mirror fallback.
 */
async function projectFixture() {
  const root = await mkdtemp(join(tmpdir(), 'open-worktree-code-'));
  const homeDir = join(root, 'home');
  const workspaceRoot = join(root, 'workspace');
  const appOrigin = await makeOrigin(root, 'app-origin', { files: { 'README.md': 'mirror readme\n' } });
  const libOrigin = await makeOrigin(root, 'lib-origin', { files: { 'lib.txt': 'lib only\n' } });
  const pinOf = async (dir: string, repo: string): Promise<ProjectCodePin> => ({
    repo, sha: await git(dir, 'rev-parse', 'main'), gitDir: dir,
  });
  const pins = [await pinOf(appOrigin.dir, 'acme/app'), await pinOf(libOrigin.dir, 'acme/lib')];

  const jobDir = join(workspaceRoot, '.jobs', jobId);
  await mkdir(jobDir, { recursive: true });
  const journal = Journal.open(':memory:');
  journal.insertJob({ assign: assignFor('THREAD', { jobId }), leaseEpoch, repoKey: 'acme/app', jobDir });
  const row = journal.getJob(jobId, leaseEpoch);
  if (row === null) throw new Error('job row missing');
  const credentials = {
    async acquireRepo() { return { ok: true as const, credentials: { helper: null, binDir: null } }; },
    async releaseRepo() {},
    async dropRepo() {},
  };
  const prepared = await prepareProjectWorktrees({
    git: createGit(), mutex: new RepoMutex(), credentials, row, homeDir, workspaceRoot, threadId,
    identity: { owner: APP.owner, repo: APP.name },
    worktrees: [{
      repoId: APP.repoId, owner: APP.owner, name: APP.name, defaultBranch: 'main',
      cloneUrl: appOrigin.url, feature: 'f', baseRef: 'main',
    }],
    allowLocalCloneUrls: true,
  });
  contexts.push(async () => { journal.close(); await rm(root, { recursive: true, force: true }); });
  const worktrees = new ProjectWorktreeSet(prepared.worktrees);
  const dir = threadProjectWorktreeDir(homeDir, threadId, APP.owner, APP.name);
  const codeTools = (set?: ProjectWorktreeSet) => buildProjectCodeTools({
    pins, unavailable: [], git: createGit(), searchTimeoutMs: 30_000, nowMs: () => Date.now(),
    ...(set === undefined ? {} : { worktrees: set }),
  });
  const written: Array<{ path: string; bytes: number; repoId?: string }> = [];
  const docContext: ThreadToolContext = {
    worktree: threadProjectDir(homeDir, threadId), skillsRoot: join(homeDir, 'skills'), skills: [],
    git: createGit(), searchTimeoutMs: 30_000, nowMs: () => Date.now(),
    feature: `thread-${threadId}`, worktrees,
    onDocWritten: (path, bytes, repoId) => written.push({ path, bytes, ...(repoId === undefined ? {} : { repoId }) }),
  };
  return {
    root, homeDir, workspaceRoot, pins, dir, worktrees, written, docContext, codeTools,
    /** Runs one code tool against the session's worktree set. */
    async code(name: string, input: unknown) {
      const tool = codeTools(worktrees).find((candidate) => candidate.name === name);
      if (tool === undefined) throw new Error(`missing tool ${name}`);
      return tool.run(input, { sessionId: 's1', toolCallId: 'call1', signal: new AbortController().signal });
    },
    /** The same call with no worktree set: every repository is read from its pinned mirror. */
    async mirror(name: string, input: unknown) {
      const tool = codeTools().find((candidate) => candidate.name === name);
      if (tool === undefined) throw new Error(`missing tool ${name}`);
      return tool.run(input, { sessionId: 's1', toolCallId: 'call1', signal: new AbortController().signal });
    },
    async doc(input: unknown) {
      return writeDocTool(docContext).run(input, { sessionId: 's1', toolCallId: 'call1', signal: new AbortController().signal });
    },
  };
}

describe('worktree-aware PROJECT code tools (US-012)', () => {
  test('AC-6: list_files lists a file that exists only in the worktree, not in the pinned mirror', async () => {
    const f = await projectFixture();
    await mkdir(join(f.dir, 'docs'), { recursive: true });
    await writeFile(join(f.dir, 'docs', 'worktree-only.md'), 'only here\n');

    const fromWorktree = await f.code('list_files', { repo: 'acme/app' });
    expect(fromWorktree.isError).toBeUndefined();
    expect(fromWorktree.content.split('\n')).toContain('docs/worktree-only.md');

    const fromMirror = await f.mirror('list_files', { repo: 'acme/app' });
    expect(fromMirror.content.split('\n')).not.toContain('docs/worktree-only.md');
    expect(fromMirror.content.split('\n')).toContain('README.md');
  });

  test('AC-7: read_file answers the worktree\'s edited content', async () => {
    const f = await projectFixture();
    await writeFile(join(f.dir, 'README.md'), 'worktree readme\nsecond line\n');

    const result = await f.code('read_file', { repo: 'acme/app', path: 'README.md' });

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('worktree readme');
    expect(result.content).not.toContain('mirror readme');
  });

  test('AC-8: search_repo finds text present only in the worktree', async () => {
    const f = await projectFixture();
    await mkdir(join(f.dir, 'src'), { recursive: true });
    await writeFile(join(f.dir, 'src', 'wt.txt'), 'worktree-only needle\n');

    const result = await f.code('search_repo', { repo: 'acme/app', pattern: 'worktree-only needle' });

    expect(result.isError).toBeUndefined();
    expect(result.content).toBe('acme/app:src/wt.txt:1:worktree-only needle');
  });

  test('AC-8: search_repo with no repo searches a worktree-holding repository once, in its worktree', async () => {
    const f = await projectFixture();
    await writeFile(join(f.dir, 'README.md'), 'worktree readme\n');

    const result = await f.code('search_repo', { pattern: 'readme' });

    expect(result.content.split('\n')).toEqual(['acme/app:README.md:1:worktree readme']);
  });

  test('AC-7: read_file refuses a path through a symlink, which would leave the worktree', async () => {
    const f = await projectFixture();
    const outside = join(f.root, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'secret.txt'), 'outside secret\n');
    await symlink(outside, join(f.dir, 'linked'));
    await symlink(join(outside, 'secret.txt'), join(f.dir, 'link.txt'));

    for (const path of ['linked/secret.txt', 'link.txt']) {
      const result = await f.code('read_file', { repo: 'acme/app', path });
      expect({ path, ...result }).toEqual({ path, content: 'not a file', isError: true });
    }
  });

  test('AC-9: list_files for a repository without a worktree reads its pinned mirror', async () => {
    const f = await projectFixture();

    const result = await f.code('list_files', { repo: 'acme/lib' });

    expect(result.isError).toBeUndefined();
    expect(result.content).toBe('lib.txt');
  });

  test('list_repos names the worktree the session holds beside the pinned repositories', async () => {
    const f = await projectFixture();

    const result = await f.code('list_repos', {});

    expect(result.content.split('\n')).toContain('acme/app: worktree on feat/f');
  });
});

describe('write_doc of a PROJECT session (US-012)', () => {
  test('AC-10: writes into the named repository\'s worktree and reports its repoId', async () => {
    const f = await projectFixture();

    const result = await f.doc({ repo: 'acme/app', path: '.nax/features/f/spec.md', content: '# spec\n' });

    expect(result.isError).toBeUndefined();
    expect(result.content).toMatch(/^wrote \.nax\/features\/f\/spec\.md \(\d+ bytes\)$/);
    expect(await readFile(join(f.dir, '.nax', 'features', 'f', 'spec.md'), 'utf8')).toBe('# spec\n');
    expect(f.written).toEqual([{ path: '.nax/features/f/spec.md', bytes: 7, repoId: APP.repoId }]);
  });

  test('AC-11: a repository with no worktree answers no worktree for that repository', async () => {
    const f = await projectFixture();

    const result = await f.doc({ repo: 'acme/other', path: 'docs/a.md', content: '# a\n' });

    expect(result.isError).toBe(true);
    expect(result.content).toBe('no worktree for acme/other');
    expect(f.written).toEqual([]);
  });

  test('AC-12: a path the selected worktree\'s feature does not allow is refused as before', async () => {
    const f = await projectFixture();
    // `.nax/features/thread-t1/` is the thread's own feature, not the worktree's (feat/f): the worktree bounds the write.
    const cases = [
      ['.nax/features/g/spec.md', 'path not allowed: .nax/features/g/spec.md'],
      ['.nax/features/thread-t1/spec.md', 'path not allowed: .nax/features/thread-t1/spec.md'],
    ] as const;

    for (const [path, expected] of cases) {
      const result = await f.doc({ repo: 'acme/app', path, content: '# spec\n' });
      expect({ path, ...result }).toEqual({ path, content: expected, isError: true });
    }
    expect(f.written).toEqual([]);
  });
});
