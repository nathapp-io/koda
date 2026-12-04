import { describe, expect, test } from 'bun:test';
import type { Git, GitResult } from '../executor/git';
import { pushThreadBranch } from './thread-push';

const result = (code: number, stderr = ''): GitResult => ({ code, stdout: '', stderr });
function setup(results: GitResult[]) {
  const calls: Array<{ args: readonly string[]; options: Parameters<Git['run']>[1] }> = [];
  const delays: number[] = [];
  const git: Git = {
    async run(args, options) { calls.push({ args, options }); return results.shift() ?? result(1, 'unexpected call'); },
    async ok() { throw new Error('unexpected git.ok'); },
  };
  const push = (feature = 'my-feature') => pushThreadBranch({
    git, worktree: '/work/tree', feature, credentialHelper: '/tmp/helper', timeoutMs: () => 1234,
    sleep: async (ms) => { delays.push(ms); },
  });
  return { calls, delays, push };
}

describe('pushThreadBranch', () => {
  test('pushes the feature ref in the worktree with its credential helper', async () => {
    const t = setup([result(0)]);
    expect(await t.push()).toEqual({ kind: 'pushed' });
    expect(t.calls).toEqual([{ args: ['push', 'origin', 'refs/heads/feat/my-feature:refs/heads/feat/my-feature'], options: { cwd: '/work/tree', credentialHelper: '/tmp/helper', timeoutMs: 1234 } }]);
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
    expect(t.calls).toHaveLength(1);
    expect(t.delays).toEqual([]);
  });
  test('maps authentication failures to no_credentials without retry', async () => {
    const t = setup([result(1, 'fatal: Authentication failed')]);
    expect(await t.push()).toEqual({ kind: 'no_credentials' });
    expect(t.calls).toHaveLength(1);
  });
  test('retries other errors three times with the prescribed backoff', async () => {
    const t = setup([result(1, 'temporary failure'), result(1, 'temporary failure'), result(1, 'temporary failure')]);
    expect(await t.push()).toMatchObject({ kind: 'failed' });
    expect(t.calls).toHaveLength(3);
    expect(t.delays).toEqual([2000, 8000]);
  });
  test('reports a failure with no detail when the push never said why', async () => {
    const t = setup([result(1, ''), result(1, ''), result(1, '')]);
    const outcome = await t.push();
    expect(outcome).toEqual({ kind: 'failed' });
    expect(t.calls).toHaveLength(3);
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
});
