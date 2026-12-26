import { describe, expect, test } from 'bun:test';
import { FakeNaxCli, TIMED_OUT, json, naxError } from '../../test/helpers/fake-nax-cli';
import type { JobRow } from '../journal/types';
import type { NaxResult } from '../nax/nax-cli';
import { NaxJobRulesCheck, RetryingJobRulesCheck } from './job-rules-check';

const job = { jobId: 'cjob1', assign: { profiles: ['fast', 'team'] } } as unknown as JobRow;
const CHAIN = 'fast,team,koda-job-cjob1';
const report = (sandbox: unknown): NaxResult => json({ config: { execution: { sandbox } } });
const ON = { enabled: true, filesystem: { denyRead: ['own', '/a', '/b'] } };
const required = { denyRead: ['/a', '/b'], sandbox: true };
const NOT_APPLIED = { ok: false, reason: 'sandbox rules not applied' } as const;

const check = (result: NaxResult) => {
  const nax = new FakeNaxCli({ config: { [CHAIN]: result } });
  return { nax, rules: new NaxJobRulesCheck({ nax, timeoutMs: 1234 }) };
};

describe('NaxJobRulesCheck', () => {
  test('resolves the whole chain in the clone, the job profile last, within the job check\'s time limit', async () => {
    const w = check(report(ON));
    expect(await w.rules.check(job, '/clone', required)).toEqual({ ok: true });
    expect(w.nax.calls).toEqual([{ args: ['config', '-d', '/clone', '--profile', CHAIN, '--json'], cwd: '/clone', timeoutMs: 1234 }]);
  });

  test.each([
    ['a private path is missing', report({ enabled: true, filesystem: { denyRead: ['/a'] } })],
    ['the list is empty', report({ enabled: true })],
    ['the sandbox is off', report({ ...ON, enabled: false })],
    ['nothing says the sandbox is on', report({ filesystem: ON.filesystem })],
    ['the list cannot be read', report({ enabled: true, filesystem: { denyRead: ['/a', '/b', '***'] } })],
    ['nax answers an error', naxError('PROFILE_NOT_FOUND')],
    ['nax answers nothing', { code: 0, stdout: '', stderr: '', timedOut: false }],
  ] as const)('is not applied when %s', async (_name, result) => {
    expect(await check(result).rules.check(job, '/clone', required)).toEqual(NOT_APPLIED);
  });

  test('a job that does not force the sandbox needs the paths alone', async () => {
    const w = check(report({ ...ON, enabled: false }));
    expect(await w.rules.check(job, '/clone', { ...required, sandbox: false })).toEqual({ ok: true });
  });

  test('a call that ran out of time says so', async () => {
    expect(await check(TIMED_OUT).rules.check(job, '/clone', required)).toEqual({ ...NOT_APPLIED, timedOut: true });
  });
});

describe('RetryingJobRulesCheck', () => {
  const retrying = (answers: readonly NaxResult[], cancelled = () => false) => {
    const slept: number[] = [];
    let call = 0;
    const nax = new FakeNaxCli();
    nax.run = async () => answers[Math.min(call++, answers.length - 1)] as NaxResult;
    const rules = new RetryingJobRulesCheck({
      inner: new NaxJobRulesCheck({ nax }), retries: 2, backoffMs: 10, sleep: async (ms) => { slept.push(ms); },
    });
    return { slept, ask: () => rules.check(job, '/clone', required, { isCancelled: cancelled }), calls: () => call };
  };

  test('asks again while nax runs out of time', async () => {
    const w = retrying([TIMED_OUT, TIMED_OUT, report(ON)]);
    expect(await w.ask()).toEqual({ ok: true });
    expect(w.slept).toEqual([10, 20]);
  });

  test('gives up after the retries, and does not retry a verdict or a cancelled job', async () => {
    const timedOut = retrying([TIMED_OUT]);
    expect((await timedOut.ask()).ok).toBe(false);
    expect(timedOut.calls()).toBe(3);
    const verdict = retrying([naxError('CONFIG_PARSE_ERROR')]);
    await verdict.ask();
    expect(verdict.calls()).toBe(1);
    const cancelled = retrying([TIMED_OUT], () => true);
    await cancelled.ask();
    expect(cancelled.calls()).toBe(1);
  });
});
