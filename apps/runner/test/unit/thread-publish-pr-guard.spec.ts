import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CredentialProvider } from '../../src/credentials/broker';
import type { ProcResult } from '../../src/executor/config-job/types';
import { createGit, type Git, type GitResult } from '../../src/executor/git';
import type { JobRow } from '../../src/journal/types';
import type { Logger } from '../../src/logger';
import { ThreadEventWriter } from '../../src/thread/thread-event-writer';
import { publishThreadPullRequest, type ThreadPullRequestInput } from '../../src/thread/thread-publish-pr';
import { git, isolateGit, makeOrigin, type Origin } from '../helpers/git-fixture';

/**
 * US-007: the PR step pushes through US-006's guard with the job's own clone URL, so a worktree whose local config
 * a `full`-mode agent edited cannot send the repo write token anywhere. The ACs drive the guard through
 * `publishThreadPullRequest` — the production PR step — over a real worktree, and the `published` line they leave
 * behind is the one the server reads.
 */
const feature = 'divide';
const branch = `feat/${feature}`;
const prUrl = 'https://github.com/o/r/pull/12';

let root: string;
let origin: Origin;
let worktree: string;

const setLocal = (key: string, value: string): Promise<string> => git(worktree, 'config', '--local', key, value);
const originBranches = (): Promise<string> => git(origin.dir, 'branch', '--list', branch);

/** The job row the runner hands the PR step; `cloneUrl` is the only repo field the guard reads. */
function makeRow(cloneUrl: string): JobRow {
  return {
    jobId: 'job-1', leaseEpoch: 1, jobDir: join(root, 'job'),
    assign: { ref: 'main', repo: { provider: 'github', owner: 'o', name: 'r', defaultBranch: 'main', cloneUrl } },
  } as unknown as JobRow;
}

const silentLog: Logger = { debug() {}, info() {}, error() {}, warn() {} };

/** The one recording `runTool` a publish run gets: it stands for every gh/glab call the PR step would make. */
function publishWith(gitClient: Git, row: JobRow) {
  const toolCalls: string[][] = [];
  const released: JobRow[] = [];
  const credentials: CredentialProvider = {
    async acquire() { return { ok: true, credentials: { helper: '/tmp/koda-runner-git-cred', binDir: null } }; },
    async release(job) { released.push(job); },
  };
  const input: ThreadPullRequestInput = {
    git: gitClient, credentials, row, worktree, feature, title: 'A title', prBody: 'A body',
    runTool: async (argv): Promise<ProcResult> => {
      toolCalls.push([...argv]);
      return { code: 0, stdout: prUrl, stderr: '', timedOut: false, stopped: false };
    },
    baseEnv: { PATH: '/usr/bin' }, isCancelled: () => false, sleep: async () => {},
    timeoutMs: () => 20_000, log: silentLog,
  };
  return { input, toolCalls, released };
}

beforeEach(async () => {
  isolateGit();
  root = await mkdtemp(join(tmpdir(), 'thread-publish-pr-guard-'));
  origin = await makeOrigin(root, 'origin', { files: { 'README.md': 'seed\n' } });
  worktree = join(root, 'worktree');
  await git(root, 'clone', '-q', origin.url, worktree);
  await git(worktree, 'checkout', '-q', '-b', branch);
});

afterEach(async () => rm(root, { recursive: true, force: true }));

test('AC-1: answers push_failed with the offending key when the publish runs on a worktree whose local config sets http.proxy', async () => {
  await setLocal('http.proxy', 'http://proxy.example.invalid:8080');
  const t = publishWith(createGit(), makeRow(origin.url));
  expect(await publishThreadPullRequest(t.input))
    .toEqual({ error: 'push_failed', detail: 'unsafe git config: http.proxy' });
});

test('AC-2: never calls runTool when the publish runs on a worktree whose local config sets http.proxy', async () => {
  await setLocal('http.proxy', 'http://proxy.example.invalid:8080');
  const t = publishWith(createGit(), makeRow(origin.url));
  await publishThreadPullRequest(t.input);
  expect(t.toolCalls).toEqual([]);
  // "No push runs" taken literally: the refusal left the remote without the feature branch.
  expect(await originBranches()).toBe('');
});

/**
 * US-007's failure table: each refusal class reaches the `published` line as `pr: { error, detail }`, through the
 * same writer the commit publishes with (the B3 pattern above in `thread-publish-pr.spec.ts`).
 */
async function publishedLineFor(pr: Awaited<ReturnType<typeof publishThreadPullRequest>>): Promise<Record<string, unknown>> {
  const path = join(root, `thread-events-${Math.random().toString(36).slice(2)}.jsonl`);
  const writer = new ThreadEventWriter({
    path, jobId: 'job-1', leaseEpoch: 1, logs: { wake() {} },
    now: () => new Date('2026-12-04T00:00:00.000Z'),
  });
  expect(writer.published({ sha: 'a'.repeat(40), paths: ['docs/spec.md'], ignored: [], specPresent: true, pr })).toBe('published');
  const lines = (await readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(lines).toHaveLength(1);
  return lines[0] ?? {};
}

/**
 * An injected `Git` whose config read fails the way git reports an unreadable file (exit 128, not the exit 1 that
 * means "pattern matched nothing"); any other call throws, so a push attempt cannot pass silently.
 */
function unreadableConfigGit(): Git {
  return {
    async run(args): Promise<GitResult> {
      if (args[0] === 'config') return { code: 128, stdout: '', stderr: 'fatal: unable to read config file' };
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    },
    async ok(): Promise<string> { throw new Error('unexpected git.ok'); },
  };
}

describe('the published line carries the guard refusal', () => {
  test('a local http.proxy, refused through publishThreadPullRequest, lands on the line as push_failed', async () => {
    await setLocal('http.proxy', 'http://proxy.example.invalid:8080');
    const t = publishWith(createGit(), makeRow(origin.url));
    const line = await publishedLineFor(await publishThreadPullRequest(t.input));
    expect(line).toMatchObject({ type: 'published', sha: 'a'.repeat(40) });
    expect(line['pr']).toEqual({ error: 'push_failed', detail: 'unsafe git config: http.proxy' });
    expect(t.toolCalls).toEqual([]);
  });

  test('an origin URL that is not the clone URL lands on the line as push_failed', async () => {
    const t = publishWith(createGit(), makeRow('https://example.invalid/o/r.git'));
    const line = await publishedLineFor(await publishThreadPullRequest(t.input));
    expect(line['pr']).toEqual({ error: 'push_failed', detail: 'unsafe git config: remote.origin.url' });
    expect(t.toolCalls).toEqual([]);
    expect(await originBranches()).toBe('');
  });

  test('an unreadable config lands on the line as push_failed', async () => {
    const t = publishWith(unreadableConfigGit(), makeRow(origin.url));
    const line = await publishedLineFor(await publishThreadPullRequest(t.input));
    expect(line['pr']).toEqual({ error: 'push_failed', detail: 'unsafe git config: unreadable' });
    expect(t.toolCalls).toEqual([]);
  });

  test('the refusal leaves the acquired credentials released, as every other PR-step outcome does', async () => {
    await setLocal('http.proxy', 'http://proxy.example.invalid:8080');
    const t = publishWith(createGit(), makeRow(origin.url));
    await publishThreadPullRequest(t.input);
    expect(t.released).toHaveLength(1);
  });
});
