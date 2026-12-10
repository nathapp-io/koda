import { describe, expect, test } from 'bun:test';
import type { Git, GitResult } from '../executor/git';
import { pushThreadBranch } from './thread-push';

const result = (code: number, stderr = ''): GitResult => ({ code, stdout: '', stderr });
/** The clone URL the stub's `remote.origin.url` read answers, so the guard's origin check is clean by default. */
const CLONE_URL = 'https://github.com/o/r.git';
const cleanKeyRead: GitResult = { code: 1, stdout: '', stderr: '' };
const originRead = (url = CLONE_URL): GitResult => ({ code: 0, stdout: `${url}\n`, stderr: '' });
const isGuardRead = (args: readonly string[]): boolean => args[0] === 'config';

/**
 * `results` answers the pushes in order. The guard's two config reads are answered clean per attempt, so a test
 * about the push itself never has to queue them. `cancelled` is what the run's own cancel says; `onSleep` runs when
 * the retry backoff is awaited, so a test can turn the cancel on at exactly that point.
 */
function setup(results: GitResult[], control: { cancelled?: () => boolean; onSleep?: () => void } = {}) {
  const calls: Array<{ args: readonly string[]; options: Parameters<Git['run']>[1] }> = [];
  const delays: number[] = [];
  const git: Git = {
    async run(args, options) {
      calls.push({ args, options });
      if (isGuardRead(args)) return args.includes('--get-all') ? originRead() : cleanKeyRead;
      return results.shift() ?? result(1, 'unexpected call');
    },
    async ok() { throw new Error('unexpected git.ok'); },
  };
  const push = (feature = 'my-feature') => pushThreadBranch({
    git, worktree: '/work/tree', feature, cloneUrl: CLONE_URL, credentialHelper: '/tmp/helper', timeoutMs: () => 1234,
    isCancelled: control.cancelled ?? (() => false),
    sleep: async (ms) => { delays.push(ms); control.onSleep?.(); },
  });
  const pushes = () => calls.filter((call) => !isGuardRead(call.args));
  const guardReads = () => calls.filter((call) => isGuardRead(call.args));
  return { calls, delays, push, pushes, guardReads };
}

describe('pushThreadBranch', () => {
  test('pushes the feature ref in the worktree with its credential helper', async () => {
    const t = setup([result(0)]);
    expect(await t.push()).toEqual({ kind: 'pushed' });
    expect(t.calls.map((call) => call.args[0])).toEqual(['config', 'config', '-c']);
    expect(t.pushes()).toEqual([{ args: ['-c', 'http.sslVerify=true', '-c', 'push.followTags=false', 'push', 'origin', 'refs/heads/feat/my-feature:refs/heads/feat/my-feature'], options: { cwd: '/work/tree', credentialHelper: '/tmp/helper', timeoutMs: 1234 } }]);
    // Neither guard read authenticates; only the push carries the job's helper.
    expect(t.guardReads().map((call) => call.options.credentialHelper)).toEqual([null, null]);
  });
  test('never passes a force option', async () => {
    const t = setup([result(0)]);
    await t.push();
    expect(t.calls.flatMap((call) => call.args)).not.toEqual(expect.arrayContaining(['--force', '-f', '--force-with-lease']));
  });
  test('returns pushed on exit zero', async () => {
    expect(await setup([result(0)]).push()).toEqual({ kind: 'pushed' });
  });
  test.each(['non-fast-forward', '[rejected]'])('returns rejected after one attempt for %s', async (stderr) => {
    const t = setup([result(1, `! [rejected] ${stderr}`)]);
    expect(await t.push()).toEqual({ kind: 'rejected' });
    expect(t.pushes()).toHaveLength(1);
    // Two guard reads plus the one push.
    expect(t.calls).toHaveLength(3);
    expect(t.delays).toEqual([]);
  });
  test('maps authentication failures to no_credentials without retry', async () => {
    const t = setup([result(1, 'fatal: Authentication failed')]);
    expect(await t.push()).toEqual({ kind: 'no_credentials' });
    expect(t.pushes()).toHaveLength(1);
    expect(t.calls).toHaveLength(3);
  });
  test('retries other errors three times with the prescribed backoff', async () => {
    const t = setup([result(1, 'temporary failure'), result(1, 'temporary failure'), result(1, 'temporary failure')]);
    expect(await t.push()).toMatchObject({ kind: 'failed' });
    expect(t.pushes()).toHaveLength(3);
    // Each attempt reads the guard's two keys, so nine calls in all.
    expect(t.calls).toHaveLength(9);
    expect(t.guardReads()).toHaveLength(6);
    expect(t.delays).toEqual([2000, 8000]);
  });
  test('reports a failure with no detail when the push never said why', async () => {
    const t = setup([result(1, ''), result(1, ''), result(1, '')]);
    const outcome = await t.push();
    expect(outcome).toEqual({ kind: 'failed' });
    expect(t.pushes()).toHaveLength(3);
    expect(t.calls).toHaveLength(9);
  });
  test('bounds and sanitizes the final diagnostic', async () => {
    const original = process.env.TEST_TOKEN;
    process.env.TEST_TOKEN = 'secret-value-123';
    try {
      const t = setup([result(1, `temporary secret-value-123 ${'x'.repeat(700)}`), result(1, `temporary secret-value-123 ${'x'.repeat(700)}`), result(1, `temporary secret-value-123 ${'x'.repeat(700)}`)]);
      const outcome = await t.push();
      if (outcome.kind !== 'failed' || outcome.detail === undefined) throw new Error('expected a failure with a detail');
      expect(outcome.detail.length).toBeLessThanOrEqual(500);
      expect(outcome.detail).not.toContain('secret-value-123');
      expect(outcome.detail).toContain('[redacted]');
    } finally {
      if (original === undefined) delete process.env.TEST_TOKEN;
      else process.env.TEST_TOKEN = original;
    }
  });
  test('US-014 AC-6: a cancelled run pushes nothing', async () => {
    const t = setup([result(0)], { cancelled: () => true });
    expect(await t.push()).toEqual({ kind: 'stopped' });
    expect(t.pushes()).toEqual([]);
    // The cancel is read before the attempt: not even the guard's config reads run.
    expect(t.calls).toEqual([]);
  });
  test('US-014 AC-7: a cancel during the backoff stops the retries after one push', async () => {
    let cancelled = false;
    const t = setup([result(1, 'temporary failure'), result(0)], {
      cancelled: () => cancelled,
      onSleep: () => { cancelled = true; },
    });
    expect(await t.push()).toEqual({ kind: 'stopped' });
    expect(t.pushes()).toHaveLength(1);
    // The one attempt failed transiently, so it backed off before the cancel was read again.
    expect(t.delays).toEqual([2000]);
  });
});
