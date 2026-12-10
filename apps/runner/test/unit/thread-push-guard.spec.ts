import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { THREAD_PR_LIMITS } from '@nathapp/fleet-protocol';
import { createGit, type Git, type GitResult } from '../../src/executor/git';
import { pushThreadBranch, type ThreadPushInput } from '../../src/thread/thread-push';
import { git, isolateGit, makeOrigin, type Origin } from '../helpers/git-fixture';

/**
 * US-006: the PR push refuses agent-writable transport/URL config before it can send the repo write token.
 * Real git covers the config shapes (scope, include, origin URL, branch effects); an injected `Git` covers the
 * unreadable read, a config that changes between attempts, and the push argv.
 */
const feature = 'divide';
const branch = `feat/${feature}`;
const stubCloneUrl = 'https://github.com/o/r.git';
const networkError = 'fatal: unable to access https://github.com/o/r.git/: Could not resolve host: github.com';

let root: string;
let origin: Origin;
let worktree: string;

const pushWith = (overrides: Partial<ThreadPushInput> = {}) => pushThreadBranch({
  git: createGit(), worktree, feature, cloneUrl: origin.url,
  credentialHelper: null, timeoutMs: () => 20_000, sleep: async () => {}, isCancelled: () => false, ...overrides,
});

const setLocal = (key: string, value: string): Promise<string> => git(worktree, 'config', '--local', key, value);
const originBranches = (): Promise<string> => git(origin.dir, 'branch', '--list', branch);

beforeEach(async () => {
  isolateGit();
  root = await mkdtemp(join(tmpdir(), 'thread-push-guard-'));
  origin = await makeOrigin(root, 'origin', { files: { 'README.md': 'seed\n' } });
  worktree = join(root, 'worktree');
  await git(root, 'clone', '-q', origin.url, worktree);
  await git(worktree, 'checkout', '-q', '-b', branch);
});

afterEach(async () => rm(root, { recursive: true, force: true }));

test('AC-1: answers failed with the offending key when local config sets http.proxy', async () => {
  await setLocal('http.proxy', 'http://proxy.example.invalid:8080');
  expect(await pushWith()).toEqual({ kind: 'failed', detail: 'unsafe git config: http.proxy' });
});

test('AC-2: leaves the remote without the feature branch when local config sets http.proxy', async () => {
  await setLocal('http.proxy', 'http://proxy.example.invalid:8080');
  expect((await pushWith()).kind).toBe('failed');
  expect(await originBranches()).toBe('');
});

test('AC-3: refuses a push when local config redirects the clone URL with pushInsteadOf', async () => {
  await setLocal('url.https://example.invalid/.pushInsteadOf', origin.url);
  const outcome = await pushWith();
  if (outcome.kind !== 'failed' || outcome.detail === undefined) throw new Error(`expected a refusal, got ${JSON.stringify(outcome)}`);
  expect(outcome.detail.startsWith('unsafe git config: url.')).toBe(true);
  expect(await originBranches()).toBe('');
});

test('AC-4: refuses a push when local config sets remote.origin.pushurl', async () => {
  await setLocal('remote.origin.pushurl', 'https://example.invalid/other.git');
  expect(await pushWith()).toEqual({ kind: 'failed', detail: 'unsafe git config: remote.origin.pushurl' });
});

test('AC-5: refuses a key an included file sets', async () => {
  const included = join(root, 'included.cfg');
  await writeFile(included, '[http]\n\tsslVerify = false\n');
  await setLocal('include.path', included);
  expect(await pushWith()).toEqual({ kind: 'failed', detail: 'unsafe git config: http.sslverify' });
});

test('AC-6: refuses a push when the clone URL is not the worktree origin', async () => {
  expect(await pushWith({ cloneUrl: 'https://example.invalid/o/r.git' }))
    .toEqual({ kind: 'failed', detail: 'unsafe git config: remote.origin.url' });
  expect(await originBranches()).toBe('');
});

test('AC-7: refuses a push when a second origin URL follows the clone URL', async () => {
  await git(worktree, 'config', '--local', '--add', 'remote.origin.url', 'https://example.invalid/other.git');
  expect(await pushWith()).toEqual({ kind: 'failed', detail: 'unsafe git config: remote.origin.url' });
  expect(await originBranches()).toBe('');
});

/**
 * v0.5.7 pre-release review: the URL-scoped forms of the TLS trust keys, and the curl resolve override, let an
 * agent pin the forge host to its own address and trust its own CA. Each is refused like its global form.
 */
test.each([
  ['http.https://github.com/.sslCAInfo', '/tmp/agent-ca.pem', 'unsafe git config: http.https://github.com/.sslcainfo'],
  ['http.https://github.com/.sslCAPath', '/tmp/agent-ca', 'unsafe git config: http.https://github.com/.sslcapath'],
  ['http.curloptResolve', 'github.com:443:127.0.0.1', 'unsafe git config: http.curloptresolve'],
  ['http.https://github.com/.curloptResolve', 'github.com:443:127.0.0.1', 'unsafe git config: http.https://github.com/.curloptresolve'],
])('refuses a push when local config sets %s', async (key, value, detail) => {
  await setLocal(key, value);
  expect(await pushWith()).toEqual({ kind: 'failed', detail });
  expect(await originBranches()).toBe('');
});

test('AC-10: bounds a detail built from an oversized offending key', async () => {
  await setLocal(`http.https://${'a'.repeat(4_980)}.invalid/.proxy`, 'http://proxy.example.invalid:8080');
  const outcome = await pushWith();
  if (outcome.kind !== 'failed' || outcome.detail === undefined) throw new Error(`expected a refusal, got ${JSON.stringify(outcome)}`);
  expect(outcome.detail.length).toBeLessThanOrEqual(THREAD_PR_LIMITS.maxDetailChars);
  // Truncated, not merely short: the key alone is far longer than the bound.
  expect(outcome.detail.length).toBe(THREAD_PR_LIMITS.maxDetailChars);
  expect(outcome.detail.startsWith('unsafe git config: http.')).toBe(true);
});

/** Real git that records each argv, so a clean push can show the guard ran before it. */
function recordingGit() {
  const real = createGit();
  const calls: string[][] = [];
  const recording: Git = {
    async run(args, options) { calls.push([...args]); return real.run(args, options); },
    async ok(args, options) { return real.ok(args, options); },
  };
  return { git: recording, calls };
}

test('AC-13: answers pushed for a clean local config and the real origin URL', async () => {
  const t = recordingGit();
  expect(await pushWith({ git: t.git })).toEqual({ kind: 'pushed' });
  expect(t.calls.map((args) => args.slice(0, 2).join(' ')))
    .toEqual(['config --show-scope', 'config --get-all', '-c http.sslVerify=true']);
});

test('AC-14: the clean push leaves the feature branch on the origin', async () => {
  const t = recordingGit();
  expect((await pushWith({ git: t.git })).kind).toBe('pushed');
  expect(t.calls.filter((args) => args[0] === 'config')).toHaveLength(2);
  expect(await originBranches()).toContain(branch);
});

/** An injected `Git`: `answer` may take over a call; every config read it leaves alone is answered clean. */
function stubGit(answer: (args: readonly string[]) => GitResult | undefined = () => undefined) {
  const calls: Array<{ args: readonly string[]; options: Parameters<Git['run']>[1] }> = [];
  const gitStub: Git = {
    async run(args, options) {
      calls.push({ args, options });
      const answered = answer(args);
      if (answered !== undefined) return answered;
      // The two guard reads: no unsafe key (git's own "no match" exit) and exactly the clone URL as origin.
      if (args[0] === 'config') return args.includes('--get-all')
        ? { code: 0, stdout: `${stubCloneUrl}\n`, stderr: '' }
        : { code: 1, stdout: '', stderr: '' };
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    },
    async ok() { throw new Error('unexpected git.ok'); },
  };
  const push = (overrides: Partial<ThreadPushInput> = {}) => pushThreadBranch({
    git: gitStub, worktree: '/work/tree', feature: 'my-feature', cloneUrl: stubCloneUrl,
    credentialHelper: '/tmp/helper', timeoutMs: () => 1234, sleep: async () => {}, isCancelled: () => false, ...overrides,
  });
  const guardReads = () => calls.filter((call) => call.args[0] === 'config');
  const pushes = () => calls.filter((call) => call.args[0] !== 'config');
  return { calls, push, pushes, guardReads };
}

test('refuses an empty second origin URL before attempting a push', async () => {
  const t = stubGit((args) => args.includes('--get-all')
    ? { code: 0, stdout: `${stubCloneUrl}\n\n`, stderr: '' }
    : undefined);
  expect(await t.push()).toEqual({ kind: 'failed', detail: 'unsafe git config: remote.origin.url' });
  expect(t.pushes()).toEqual([]);
});

test('AC-8: answers failed with the unreadable key when the config read exits 128', async () => {
  const t = stubGit((args) => (args[0] === 'config' && !args.includes('--get-all')
    ? { code: 128, stdout: '', stderr: 'fatal: unable to read config file' }
    : undefined));
  expect(await t.push()).toEqual({ kind: 'failed', detail: 'unsafe git config: unreadable' });
});

test('AC-9: records no push call when the config read exits 128', async () => {
  const t = stubGit((args) => (args[0] === 'config' && !args.includes('--get-all')
    ? { code: 128, stdout: '', stderr: 'fatal: unable to read config file' }
    : undefined));
  await t.push();
  expect(t.pushes()).toEqual([]);
  expect(t.calls).toHaveLength(1);
});

/** The retry run: the first push fails with a network error, then the guard finds local http.proxy. */
function retryScenario() {
  let keyReads = 0;
  let pushCalls = 0;
  const t = stubGit((args) => {
    if (args[0] !== 'config') {
      pushCalls += 1;
      return pushCalls === 1 ? { code: 1, stdout: '', stderr: networkError } : { code: 0, stdout: '', stderr: '' };
    }
    if (args.includes('--get-all')) return undefined;
    keyReads += 1;
    return keyReads === 1 ? undefined : { code: 0, stdout: 'local\thttp.proxy\n', stderr: '' };
  });
  return t;
}

test('AC-11: refuses the retry when the guard read before it reports a local http.proxy', async () => {
  expect(await retryScenario().push()).toEqual({ kind: 'failed', detail: 'unsafe git config: http.proxy' });
});

test('AC-12: records exactly one push call in that retry run', async () => {
  const t = retryScenario();
  await t.push();
  expect(t.pushes()).toHaveLength(1);
});

test('AC-15: records the hardened push argv when the guard reads are clean', async () => {
  const t = stubGit((args) => (args[0] === 'config' ? undefined : { code: 0, stdout: '', stderr: '' }));
  expect(await t.push()).toEqual({ kind: 'pushed' });
  expect(t.pushes()).toHaveLength(1);
  expect(t.pushes()[0]?.args).toEqual([
    '-c', 'http.sslVerify=true', '-c', 'push.followTags=false', 'push', 'origin',
    'refs/heads/feat/my-feature:refs/heads/feat/my-feature',
  ]);
  // Neither guard read may authenticate: only the push carries the job's helper.
  expect(t.guardReads()).toHaveLength(2);
  expect(t.guardReads().map((call) => call.options.credentialHelper)).toEqual([null, null]);
  expect(t.pushes()[0]?.options.credentialHelper).toBe('/tmp/helper');
});

test('refuses a config listing that was cut short instead of reading it as clean', async () => {
  // `createGit` reports an overflowed stdout as exit 1 with no output, which must not pass for "no match".
  const t = stubGit((args) => (args[0] === 'config' && !args.includes('--get-all')
    ? { code: 1, stdout: '', stderr: 'koda-runner: git stdout exceeded 67108864 bytes; stopped', stdoutOverflow: true }
    : undefined));
  expect(await t.push()).toEqual({ kind: 'failed', detail: 'unsafe git config: unreadable' });
  expect(t.pushes()).toEqual([]);
});
