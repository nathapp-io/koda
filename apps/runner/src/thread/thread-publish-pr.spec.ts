import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CredentialProvider } from '../credentials/broker';
import type { JobRow } from '../journal/types';
import { DeadlineError, StoppedError } from '../executor/config-job/types';
import type { Git } from '../executor/git';
import type { Logger } from '../logger';
import { ThreadEventWriter } from './thread-event-writer';
import { publishedLineFits } from './thread-published-line';
import { publishThreadPullRequest, type ThreadPullRequestInput } from './thread-publish-pr';

const row = {
  jobId: 'job-1', leaseEpoch: 1, jobDir: '/job',
  assign: { ref: 'main', repo: { provider: 'github', owner: 'o', name: 'r', defaultBranch: 'main', cloneUrl: 'https://github.com/o/r' } },
} as unknown as JobRow;
/** US-006: the push argv, with the guard's two tightening settings in front of it. */
const PUSH_ARGV = '-c http.sslVerify=true -c push.followTags=false push origin refs/heads/feat/feature-1:refs/heads/feat/feature-1';
const isGuardRead = (args: readonly string[]): boolean => args[0] === 'config';
function setup(options: {
  acquire?: { ok: true; credentials: { helper: string | null; binDir: string | null } } | { ok: false; reason: string };
  acquireError?: Error;
  pr?: { ok: true; url: string; created: boolean } | { ok: false; output: string };
  runError?: Error;
  releaseError?: Error;
  pushResult?: { code: number; stdout: string; stderr: string };
  /** The run's own cancel, as the publisher reads it before each push attempt. */
  cancelled?: () => boolean;
} = {}) {
  const calls: string[] = [];
  const events: string[] = [];
  const gitCalls: string[] = [];
  const gitOptions: Array<Parameters<Git['run']>[1]> = [];
  const toolCalls: Array<{ argv: readonly string[]; env: Readonly<Record<string, string | undefined>> }> = [];
  const warnings: string[] = [];
  const credentials: CredentialProvider = {
    async acquire(job, opts) { calls.push('acquire'); events.push('acquire'); expect(job).toBe(row); expect(opts).toMatchObject({ wait: true }); if (options.acquireError) throw options.acquireError; return options.acquire ?? { ok: true, credentials: { helper: '/helper', binDir: '/shim-bin' } }; },
    async release(job) { calls.push('release'); events.push('release'); expect(job).toBe(row); if (options.releaseError) throw options.releaseError; },
  };
  const git: Git = { async run(args, opts) { events.push('git'); gitCalls.push(args.join(' ')); gitOptions.push(opts); if (isGuardRead(args)) return args.includes('--get-all') ? { code: 0, stdout: `${row.assign.repo.cloneUrl}\n`, stderr: '' } : { code: 1, stdout: '', stderr: '' }; return options.pushResult ?? { code: 0, stdout: '', stderr: '' }; }, async ok() { return ''; } };
  const log: Logger = { info() {}, error() {}, warn(message) { warnings.push(message); } };
  const input: ThreadPullRequestInput = {
    git, credentials, row, worktree: '/work/tree', feature: 'feature-1', title: 'A title', prBody: 'A body',
    runTool: async (argv, env) => { events.push('tool'); toolCalls.push({ argv, env }); if (options.runError) throw options.runError; if (options.pr && !options.pr.ok) return { code: 1, stdout: '', stderr: options.pr.output, timedOut: false, stopped: false }; if (options.pr?.ok && !options.pr.created && argv.includes('view')) return { code: 0, stdout: options.pr.url, stderr: '', timedOut: false, stopped: false }; if (options.pr?.ok && !options.pr.created) return { code: 1, stdout: '', stderr: 'already exists', timedOut: false, stopped: false }; return { code: 0, stdout: options.pr?.ok ? options.pr.url : 'https://github.com/o/r/pull/12', stderr: '', timedOut: false, stopped: false }; },
    baseEnv: { PATH: '/usr/bin', TOKEN: 'do-not-pass' }, isCancelled: options.cancelled ?? (() => false), sleep: async () => {}, timeoutMs: () => 1000, log,
  };
  return { input, calls, events, gitCalls, gitOptions, toolCalls, warnings, credentials, git };
}

describe('publishThreadPullRequest', () => {
  test('acquires credentials before any git command and releases after the PR step', async () => {
    const t = setup();
    await publishThreadPullRequest(t.input);
    expect(t.calls).toEqual(['acquire', 'release']);
    expect(t.gitCalls.length).toBeGreaterThan(0);
    expect(t.toolCalls).toHaveLength(1);
    expect(t.events.indexOf('acquire')).toBeLessThan(t.events.indexOf('git'));
    expect(t.events.indexOf('release')).toBeGreaterThan(t.events.indexOf('tool'));
  });
  test('releases credentials exactly once after the existing-PR lookup when creation fails', async () => {
    const url = 'https://github.com/o/r/pull/12';
    const t = setup({ pr: { ok: true, url, created: false } });
    expect(await publishThreadPullRequest(t.input)).toEqual({ url, number: 12, created: false });
    expect(t.toolCalls).toHaveLength(2);
    expect(t.toolCalls[0]?.argv).toContain('create');
    expect(t.toolCalls[1]?.argv).toContain('view');
    expect(t.calls).toEqual(['acquire', 'release']);
    expect(t.events.indexOf('release')).toBeGreaterThan(t.events.lastIndexOf('tool'));
  });
  test('passes acquired helper to push and opens a draft PR with all requested fields', async () => {
    const t = setup();
    await publishThreadPullRequest(t.input);
    const pushIndex = t.gitCalls.indexOf(PUSH_ARGV);
    expect(pushIndex).toBeGreaterThan(-1);
    expect(t.gitOptions[pushIndex]).toMatchObject({ credentialHelper: '/helper', cwd: '/work/tree' });
    // The guard's own reads run in the worktree without the helper, before the push.
    expect(t.gitCalls.slice(0, pushIndex).every((call) => call.startsWith('config '))).toBe(true);
    expect(t.gitCalls.slice(0, pushIndex).map((call) => call.split(' ')[0])).toEqual(['config', 'config']);
    expect(t.toolCalls[0]?.argv).toEqual(expect.arrayContaining(['--repo', 'o/r', '--base', 'main', '--head', 'feat/feature-1', '--title', 'A title', '--body', 'A body', '--draft']));
    expect(t.toolCalls[0]?.env.PATH?.split(':')[0]).toBe('/shim-bin');
  });
  test.each([
    ['https://github.com/o/r/pull/12', true, 12],
    ['https://gitlab.com/g/r/-/merge_requests/5', false, 5],
  ])('parses PR URL %s', async (url, created, number) => {
    const t = setup({ pr: { ok: true, url, created } });
    expect(await publishThreadPullRequest(t.input)).toEqual({ url, number, created });
  });
  test.each([
    'https://github.com/o/r/compare/x',
    `https://github.com/o/r/pull/${2147483648}`,
    `https://github.com/${'x'.repeat(520)}/pull/1`,
  ])('rejects invalid PR URL %s', async (url) => {
    const t = setup({ pr: { ok: true, url, created: true } });
    expect(await publishThreadPullRequest(t.input)).toEqual({ error: 'pr_failed', detail: 'unexpected PR URL' });
  });
  test('a non-http URL the tool printed is a failed step, reported as it came', async () => {
    // US-014 (PUBLISH-BUG-3): no URL-shaped replacement on the failure branch, so this output is the detail.
    const t = setup({ pr: { ok: true, url: 'javascript:alert(1)', created: true } });
    const pr = await publishThreadPullRequest(t.input);
    expect(pr).toMatchObject({ error: 'pr_failed' });
    expect((pr as { detail?: string }).detail).toContain('javascript:alert(1)');
  });
  test('refused or timed-out credentials map to no_credentials without git or tools', async () => {
    for (const acquire of [{ ok: false as const, reason: 'refused' }, { ok: false as const, reason: 'git token: timeout' }]) {
      const t = setup({ acquire });
      expect(await publishThreadPullRequest(t.input)).toEqual({ error: 'no_credentials' });
      expect(t.gitCalls).toEqual([]); expect(t.toolCalls).toEqual([]);
      // A refusal still acquired something (token demand, the epoch's socket, the shims), so it is released.
      expect(t.calls).toEqual(['acquire', 'release']);
    }
  });
  test('B1: an acquire that throws is still released and reports the publication safely', async () => {
    const t = setup({ acquireError: new Error('socket dir vanished') });
    expect(await publishThreadPullRequest(t.input)).toEqual({ error: 'pr_failed', detail: 'socket dir vanished' });
    expect(t.calls).toEqual(['acquire', 'release']);
    expect(t.gitCalls).toEqual([]); expect(t.toolCalls).toEqual([]);
  });
  test('B1: an acquire that throws a stop signal propagates after releasing', async () => {
    const t = setup({ acquireError: new StoppedError() });
    await expect(publishThreadPullRequest(t.input)).rejects.toBeInstanceOf(StoppedError);
    expect(t.calls).toEqual(['acquire', 'release']);
  });
  test('maps rejected, missing credentials and failed pushes without opening a PR', async () => {
    for (const [pushResult, expected] of [
      [{ code: 1, stdout: '', stderr: 'non-fast-forward' }, { error: 'push_rejected' }],
      [{ code: 1, stdout: '', stderr: 'fatal: Authentication failed' }, { error: 'no_credentials' }],
      [{ code: 1, stdout: '', stderr: 'temporary failure' }, { error: 'push_failed' }],
    ] as const) {
      const t = setup({ pushResult });
      expect(await publishThreadPullRequest(t.input)).toMatchObject(expected);
      expect(t.toolCalls).toHaveLength(0);
    }
  });
  test('bounds forge failure detail and maps deadline to timed out', async () => {
    const t = setup({ pr: { ok: false, output: 'x'.repeat(700) } });
    expect((await publishThreadPullRequest(t.input) as { detail: string }).detail.length).toBeLessThanOrEqual(500);
    const deadline = setup({ runError: new DeadlineError() });
    expect(await publishThreadPullRequest(deadline.input)).toEqual({ error: 'pr_failed', detail: 'timed out' });
  });
  test('propagates StoppedError after releasing credentials', async () => {
    const t = setup({ runError: new StoppedError() });
    await expect(publishThreadPullRequest(t.input)).rejects.toBeInstanceOf(StoppedError);
    expect(t.calls).toEqual(['acquire', 'release']);
  });
  test('release failure warns without changing the result', async () => {
    const t = setup({ releaseError: new Error('release failed') });
    expect(await publishThreadPullRequest(t.input)).toEqual({ url: 'https://github.com/o/r/pull/12', number: 12, created: true });
    expect(t.warnings).toHaveLength(1);
  });
  test('US-014 AC-8: a cancelled push throws the stop signal the credential wait throws', async () => {
    const t = setup({ cancelled: () => true });
    // The same StoppedError the credential wait throws, so both publish paths end the same way.
    await expect(publishThreadPullRequest(t.input)).rejects.toBeInstanceOf(StoppedError);
    expect(t.gitCalls).not.toContain(PUSH_ARGV);
    expect(t.calls).toEqual(['acquire', 'release']);
  });
  test('US-014 AC-9: a cancelled push runs no PR tool', async () => {
    const t = setup({ cancelled: () => true });
    await publishThreadPullRequest(t.input).catch(() => undefined);
    expect(t.toolCalls).toEqual([]);
  });
  test('US-014 AC-10: a forge failure that prints a URL keeps its own message', async () => {
    const output = 'glab: 403 Forbidden for https://gitlab.example/api/v4/projects/1/merge_requests';
    const t = setup({ pr: { ok: false, output } });
    const pr = await publishThreadPullRequest(t.input);
    expect(pr).toMatchObject({ error: 'pr_failed' });
    expect((pr as { detail?: string }).detail).toContain('403 Forbidden');
  });
  test('US-014 AC-11: a forge failure with no URL reports its output as the detail', async () => {
    const t = setup({ pr: { ok: false, output: 'fatal: network unreachable' } });
    const pr = await publishThreadPullRequest(t.input);
    expect(pr).toMatchObject({ error: 'pr_failed' });
    expect((pr as { detail?: string }).detail).toContain('fatal: network unreachable');
  });
  test('B3: a silent push failure carries the error code alone, whose line still fits', async () => {
    const t = setup({ pushResult: { code: 1, stdout: '', stderr: '' } });
    const pr = await publishThreadPullRequest(t.input);
    expect(pr).toEqual({ error: 'push_failed' });
    expect(publishedLineFits(['docs/spec.md'], [], pr)).toBe(true);
  });
  test('B3: a tool failure that says nothing carries the error code alone, whose line still fits', async () => {
    const t = setup({ runError: new Error('') });
    const pr = await publishThreadPullRequest(t.input);
    expect(pr).toEqual({ error: 'pr_failed' });
    expect(publishedLineFits(['docs/spec.md'], [], pr)).toBe(true);
  });
  test.each([
    ['a silent push failure', { pushResult: { code: 1, stdout: '', stderr: '' } }],
    ['a tool failure that says nothing', { runError: new Error('') }],
  ])('B3: %s still writes a published line carrying pr.error', async (_case, options) => {
    const t = setup(options);
    const pr = await publishThreadPullRequest(t.input);
    const dir = mkdtempSync(join(tmpdir(), 'koda-thread-publish-pr-'));
    try {
      const path = join(dir, 'thread-events.jsonl');
      const writer = new ThreadEventWriter({ path, jobId: 'job-1', leaseEpoch: 1, logs: { wake() {} }, now: () => new Date('2026-12-04T00:00:00.000Z') });
      expect(writer.published({ sha: 'a'.repeat(40), paths: ['docs/spec.md'], ignored: [], specPresent: true, pr })).toBe('published');
      const lines = readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ type: 'published', pr });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('publishThreadPullRequest for a PROJECT worktree (US-013)', () => {
  const repo = { repoId: 'r2', slug: 'acme/lib', cloneUrl: 'https://github.com/acme/lib', baseRef: 'develop' };
  const URL_CREATED = 'https://github.com/acme/lib/pull/34';

  /** The same input as `setup`, for a worktree of its own repository, with the repository credential seams recorded. */
  function projectSetup(credentialsOver: Partial<ThreadPullRequestInput['credentials']> = {}) {
    const events: string[] = [];
    const gitCalls: string[] = [];
    const toolCalls: Array<readonly string[]> = [];
    const credentials: ThreadPullRequestInput['credentials'] = {
      async acquire() { events.push('acquire'); throw new Error('the job has no repository to acquire a token for'); },
      async release() { events.push('release'); },
      async acquireRepo(job, asked) {
        events.push(`acquireRepo:${asked.repoId}`);
        expect(job).toBe(row);
        expect(asked).toEqual({ repoId: repo.repoId, cloneUrl: repo.cloneUrl });
        return { ok: true as const, credentials: { helper: '/repo-helper', binDir: null } };
      },
      async releaseRepo(job, repoId) { events.push(`releaseRepo:${repoId}`); expect(job).toBe(row); },
      ...credentialsOver,
    };
    const git: Git = {
      async run(args, opts) {
        gitCalls.push(args.join(' '));
        // The push guard reads the worktree's config: no unsafe key, and origin still the worktree's own repository.
        if (args[0] === 'config') return args.includes('--get-all') ? { code: 0, stdout: `${repo.cloneUrl}\n`, stderr: '' } : { code: 1, stdout: '', stderr: '' };
        events.push(`git:push:${opts?.credentialHelper ?? 'none'}`);
        return { code: 0, stdout: '', stderr: '' };
      },
      async ok() { return ''; },
    };
    const input: ThreadPullRequestInput = {
      git, credentials, row, worktree: '/work/lib', feature: 'f2', title: 'A title', prBody: 'A body',
      repo,
      runTool: async (argv) => {
        toolCalls.push(argv);
        // No PR yet: the view answers nothing, the create answers the URL.
        return argv.includes('view')
          ? { code: 1, stdout: '', stderr: '', timedOut: false, stopped: false }
          : { code: 0, stdout: `${URL_CREATED}\n`, stderr: '', timedOut: false, stopped: false };
      },
      baseEnv: { PATH: '/usr/bin' }, isCancelled: () => false, sleep: async () => {}, timeoutMs: () => 1000,
      log: { info() {}, error() {}, warn() {} } as Logger,
    };
    return { input, events, gitCalls, toolCalls };
  }

  test('AC-11: acquires the worktree repository\'s token and opens the PR on that repository and base', async () => {
    const t = projectSetup();

    const pr = await publishThreadPullRequest(t.input);

    expect(pr).toEqual({ url: URL_CREATED, number: 34, created: true });
    expect(t.events).toContain(`acquireRepo:${repo.repoId}`);
    expect(t.events).toContain(`releaseRepo:${repo.repoId}`);
    expect(t.events).not.toContain('acquire');
    expect(t.events).not.toContain('release');
    expect(t.gitCalls).toContain(`-c http.sslVerify=true -c push.followTags=false push origin refs/heads/feat/f2:refs/heads/feat/f2`);
    expect(t.events).toContain('git:push:/repo-helper');
    expect(t.toolCalls[0]).toEqual(expect.arrayContaining([
      'create', '--repo', 'acme/lib', '--base', 'develop', '--head', 'feat/f2',
    ]));
  });

  test('a credentials seam without repository tokens answers no_credentials without touching git', async () => {
    const t = projectSetup({ acquireRepo: undefined, releaseRepo: undefined });

    expect(await publishThreadPullRequest(t.input)).toEqual({ error: 'no_credentials' });
    expect(t.gitCalls).toEqual([]);
    expect(t.toolCalls).toEqual([]);
    expect(t.events).toEqual([]);
  });
});


