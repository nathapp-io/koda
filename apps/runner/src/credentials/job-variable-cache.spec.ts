// apps/runner/src/credentials/job-variable-cache.spec.ts
import { describe, expect, test } from 'bun:test';
import type { JobVariable, JobVariableError, JobVariableErrorReason, JobVariableGrant } from '@nathapp/fleet-protocol';
import { JobVariableCache, MAX_JOB_VARIABLE_REQUESTS, type JobVariablesAnswer } from './job-variable-cache';

const grant = (variables: JobVariable[] = [{ name: 'API_TOKEN', value: 'v1' }], jobId = 'j1'): JobVariableGrant => ({ jobId, variables });
const failed = (reason: string): JobVariablesAnswer => ({ ok: false, reason });
const granted = (variables: Record<string, string>): JobVariablesAnswer => ({ ok: true, variables });

/** One sync: what the cache puts on the request, then the server's answer to exactly that. */
function sync(
  cache: JobVariableCache,
  answer: { grants?: JobVariableGrant[]; errors?: JobVariableError[]; unknown?: string[]; keysPresent?: boolean } = {},
) {
  const requested = cache.requests();
  cache.apply(requested, answer.grants ?? [], answer.errors ?? [], answer.unknown ?? [], answer.keysPresent ?? true);
  return requested;
}

const isPending = async (promise: Promise<unknown>): Promise<boolean> =>
  (await Promise.race([promise.then(() => false), Bun.sleep(0).then(() => true)]));

describe('JobVariableCache requests', () => {
  test('a want is queued and a grant settles it with a name to value record', async () => {
    const cache = new JobVariableCache();
    const answer = cache.want('j1', 3);
    expect(sync(cache, { grants: [grant([{ name: 'A', value: '1' }, { name: 'B', value: '2' }])] })).toEqual([{ jobId: 'j1', leaseEpoch: 3 }]);
    expect(await answer).toEqual(granted({ A: '1', B: '2' }));
    expect(cache.requests()).toEqual([]);
  });

  test('every want asks afresh: an earlier answer is never served again', async () => {
    const cache = new JobVariableCache();
    const first = cache.want('j1', 1);
    sync(cache, { grants: [grant([{ name: 'A', value: 'old' }])] });
    expect(await first).toEqual(granted({ A: 'old' }));
    const second = cache.want('j1', 1);
    expect(await isPending(second)).toBe(true);
    expect(sync(cache, { grants: [grant([{ name: 'A', value: 'new' }])] })).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
    expect(await second).toEqual(granted({ A: 'new' }));
  });

  test('wants queued together share one request', async () => {
    const cache = new JobVariableCache();
    const first = cache.want('j1', 1);
    const second = cache.want('j1', 1);
    expect(sync(cache, { grants: [grant()] })).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
    expect(await first).toEqual(granted({ API_TOKEN: 'v1' }));
    expect(await second).toEqual(granted({ API_TOKEN: 'v1' }));
  });

  test('an answer to request N does not settle want N+1, which goes on the next sync', async () => {
    const cache = new JobVariableCache();
    const first = cache.want('j1', 1);
    const sent = cache.requests();
    const second = cache.want('j1', 1);
    cache.apply(sent, [grant([{ name: 'A', value: 'first' }])], [], [], true);
    expect(await first).toEqual(granted({ A: 'first' }));
    expect(await isPending(second)).toBe(true);
    expect(sync(cache, { grants: [grant([{ name: 'A', value: 'second' }])] })).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
    expect(await second).toEqual(granted({ A: 'second' }));
  });

  test('a failed sync settles nothing and the request goes out again', async () => {
    const cache = new JobVariableCache();
    const answer = cache.want('j1', 1);
    expect(cache.requests()).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
    expect(await isPending(answer)).toBe(true);
    expect(sync(cache, { grants: [grant()] })).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
    expect(await answer).toEqual(granted({ API_TOKEN: 'v1' }));
  });

  test('at most 16 go on one sync and the rest follow', () => {
    const cache = new JobVariableCache();
    for (let i = 0; i < 20; i += 1) void cache.want(`j${i}`, 1);
    const first = cache.requests();
    expect(MAX_JOB_VARIABLE_REQUESTS).toBe(16);
    expect(first.map((r) => r.jobId)).toEqual(Array.from({ length: 16 }, (_, i) => `j${i}`));
    cache.apply(first, first.map((r) => grant([], r.jobId)), [], [], true);
    expect(cache.requests().map((r) => r.jobId)).toEqual(['j16', 'j17', 'j18', 'j19']);
  });

  test('one request per job, for the highest lease epoch: a grant names no epoch', async () => {
    const cache = new JobVariableCache();
    const old = cache.want('j1', 1);
    const current = cache.want('j1', 2);
    expect(sync(cache, { grants: [grant()] })).toEqual([{ jobId: 'j1', leaseEpoch: 2 }]);
    expect(await current).toEqual(granted({ API_TOKEN: 'v1' }));
    expect(await isPending(old)).toBe(true);
  });

  test('onNeed fires once per newly queued want', () => {
    const cache = new JobVariableCache();
    let wakes = 0;
    const stop = cache.onNeed(() => { wakes += 1; });
    void cache.want('j1', 1);
    void cache.want('j1', 1);
    expect(wakes).toBe(1);
    cache.requests();
    void cache.want('j1', 1);   // the earlier request is already out: this one is new
    expect(wakes).toBe(2);
    stop();
    void cache.want('j2', 1);
    expect(wakes).toBe(2);
  });
});

describe('JobVariableCache answers', () => {
  const texts: Array<[JobVariableErrorReason, string]> = [
    ['store_unavailable', 'secret store unavailable'],
    ['limit_exceeded', 'too many or too large'],
    ['job_not_active', 'job not active'],
    ['not_eligible', 'not eligible'],
  ];
  for (const [reason, text] of texts) {
    test(`${reason} settles as "${text}"`, async () => {
      const cache = new JobVariableCache();
      const answer = cache.want('j1', 1);
      sync(cache, { errors: [{ jobId: 'j1', reason }] });
      expect(await answer).toStrictEqual({ ok: false, reason: `job variables: ${text}`, code: reason });
    });
  }

  test('a reason this runner does not know is an invalid answer with no code', async () => {
    const cache = new JobVariableCache();
    const answer = cache.want('j1', 1);
    sync(cache, { errors: [{ jobId: 'j1', reason: 'newer_reason' as JobVariableErrorReason }] });
    expect(await answer).toStrictEqual(failed('job variables: invalid answer'));
  });

  test('a job the server does not know', async () => {
    const cache = new JobVariableCache();
    const answer = cache.want('j1', 1);
    sync(cache, { unknown: ['j1'] });
    expect(await answer).toEqual(failed('job variables: job unknown'));
  });

  test('an API that answers neither key grants nothing', async () => {
    const cache = new JobVariableCache();
    const answer = cache.want('j1', 1);
    sync(cache, { keysPresent: false });
    expect(await answer).toEqual(granted({}));
  });

  test('an API that knows the feature and gives no entry leaves the request pending and it is resent', async () => {
    const cache = new JobVariableCache();
    const answer = cache.want('j1', 1);
    sync(cache);
    expect(await isPending(answer)).toBe(true);
    expect(sync(cache, { grants: [grant()] })).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
    expect(await answer).toEqual(granted({ API_TOKEN: 'v1' }));
  });

  test('an answer for a job that was not asked for is ignored', async () => {
    const cache = new JobVariableCache();
    const answer = cache.want('j1', 1);
    sync(cache, { grants: [grant(undefined, 'other')], errors: [{ jobId: 'other', reason: 'not_eligible' }], unknown: ['other'] });
    expect(await isPending(answer)).toBe(true);
  });

  test('an empty grant is an answer', async () => {
    const cache = new JobVariableCache();
    const answer = cache.want('j1', 1);
    sync(cache, { grants: [grant([])] });
    expect(await answer).toEqual(granted({}));
  });

  test('64 variables of 262144 bytes together are accepted', async () => {
    const cache = new JobVariableCache();
    const answer = cache.want('j1', 1);
    sync(cache, { grants: [grant(Array.from({ length: 64 }, (_, i) => ({ name: `V${i}`, value: 'x'.repeat(4096) })))] });
    expect(await answer).toMatchObject({ ok: true });
  });

  const invalid: Array<[string, unknown]> = [
    ['a reserved name', [{ name: 'OK', value: '1' }, { name: 'PATH', value: '/x' }]],
    ['a malformed name', [{ name: 'A=B', value: '1' }]],
    ['a name that is not a string', [{ name: 7, value: '1' }]],
    ['a duplicate name', [{ name: 'A', value: '1' }, { name: 'A', value: '2' }]],
    ['more than 64 variables', Array.from({ length: 65 }, (_, i) => ({ name: `V${i}`, value: '1' }))],
    ['more than 262144 bytes of values', [{ name: 'A', value: 'é'.repeat(131_073) }]],
    ['a value with NUL', [{ name: 'A', value: 'a\u0000b' }]],
    ['a value that is not a string', [{ name: 'A', value: 7 }]],
    ['an entry that is not an object', [null]],
    ['variables that are not a list', { A: '1' }],
  ];
  for (const [what, variables] of invalid) {
    test(`${what} refuses the whole answer`, async () => {
      const cache = new JobVariableCache();
      const answer = cache.want('j1', 1);
      sync(cache, { grants: [{ jobId: 'j1', variables } as unknown as JobVariableGrant] });
      expect(await answer).toEqual(failed('job variables: invalid answer'));
    });
  }
});

describe('JobVariableCache drop and withdraw', () => {
  test('drop settles the waiters of that epoch only and forgets the request', async () => {
    const cache = new JobVariableCache();
    const carried = cache.want('j1', 1);
    cache.requests();
    const queued = cache.want('j1', 1);
    const other = cache.want('j1', 2);
    cache.drop('j1', 1);
    expect(await carried).toEqual(failed('job variables: job ended'));
    expect(await queued).toEqual(failed('job variables: job ended'));
    expect(await isPending(other)).toBe(true);
    expect(cache.requests()).toEqual([{ jobId: 'j1', leaseEpoch: 2 }]);
  });

  test('withdraw takes the request back once nobody is waiting for it', async () => {
    const cache = new JobVariableCache();
    const first = cache.want('j1', 1);
    const second = cache.want('j1', 1);
    cache.withdraw('j1', 1, first);
    expect(cache.requests()).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
    cache.withdraw('j1', 1, second);
    expect(cache.requests()).toEqual([]);
  });
});

describe('JobVariableCache masked variables', () => {
  const MASKED = [{ name: 'A_KEY', hosts: ['api.example.com'] }];
  const withMasks = (masked: unknown, variables: JobVariable[] = []): JobVariableGrant => ({ jobId: 'j1', variables, masked: masked as JobVariableGrant['masked'] });
  const answerTo = async (given: JobVariableGrant): Promise<JobVariablesAnswer> => {
    const cache = new JobVariableCache();
    const answer = cache.want('j1', 1, true);
    sync(cache, { grants: [given] });
    return answer;
  };

  test('a masked want says so, and its grant carries names and hosts', async () => {
    const cache = new JobVariableCache();
    const answer = cache.want('j1', 1, true);
    expect(sync(cache, { grants: [withMasks(MASKED, [{ name: 'B', value: '2' }])] })).toEqual([{ jobId: 'j1', leaseEpoch: 1, masked: true }]);
    expect(await answer).toEqual({ ok: true, variables: { B: '2' }, masked: MASKED });
  });

  test('an API that answers no masked names has nothing masked', async () => {
    expect(await answerTo(grant([{ name: 'B', value: '2' }]))).toEqual(granted({ B: '2' }));
  });

  test('a want without masked never hears of masked names', async () => {
    const cache = new JobVariableCache();
    const answer = cache.want('j1', 1);
    sync(cache, { grants: [withMasks(MASKED)] });
    expect(await answer).toEqual(granted({}));
  });

  test('a masked want is never answered by a request sent without it', async () => {
    const cache = new JobVariableCache();
    const plain = cache.want('j1', 1);
    const sent = cache.requests();
    const masked = cache.want('j1', 1, true);
    cache.apply(sent, [grant([])], [], [], true);
    expect(await plain).toEqual(granted({}));
    expect(await isPending(masked)).toBe(true);
    expect(sync(cache, { grants: [withMasks(MASKED)] })).toEqual([{ jobId: 'j1', leaseEpoch: 1, masked: true }]);
    expect(await masked).toEqual({ ok: true, variables: {}, masked: MASKED });
  });

  test('two wants of one job go one sync at a time, the masked one first', async () => {
    const cache = new JobVariableCache();
    const plain = cache.want('j1', 1);
    const masked = cache.want('j1', 1, true);
    expect(sync(cache, { grants: [withMasks(MASKED)] })).toEqual([{ jobId: 'j1', leaseEpoch: 1, masked: true }]);
    expect(await masked).toEqual({ ok: true, variables: {}, masked: MASKED });
    expect(await isPending(plain)).toBe(true);
    expect(sync(cache, { grants: [grant([])] })).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
    expect(await plain).toEqual(granted({}));
  });

  test('a withdrawn or dropped masked want is forgotten', async () => {
    const cache = new JobVariableCache();
    const gone = cache.want('j1', 1, true);
    cache.withdraw('j1', 1, gone, true);
    expect(cache.requests()).toEqual([]);
    const dropped = cache.want('j1', 1, true);
    cache.drop('j1', 1);
    expect(await dropped).toEqual(failed('job variables: job ended'));
    expect(cache.requests()).toEqual([]);
  });

  const hosts = (count: number): string[] => Array.from({ length: count }, (_, i) => `h${i}.example.com`);
  const many = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `K_${i}`, hosts: ['a.example.com'] }));

  test.each([
    ['not a list', withMasks('A_KEY')],
    ['an entry that is no object', withMasks([null])],
    ['a reserved name', withMasks([{ name: 'PATH', hosts: ['a.example.com'] }])],
    ['a name that is no string', withMasks([{ name: 1, hosts: ['a.example.com'] }])],
    ['no hosts', withMasks([{ name: 'A_KEY', hosts: [] }])],
    ['eleven hosts', withMasks([{ name: 'A_KEY', hosts: hosts(11) }])],
    ['an empty host', withMasks([{ name: 'A_KEY', hosts: [''] }])],
    ['a host that is no string', withMasks([{ name: 'A_KEY', hosts: [2] }])],
    ['hosts that are no list', withMasks([{ name: 'A_KEY', hosts: 'a.example.com' }])],
    ['a name twice', withMasks([...MASKED, ...MASKED])],
    ['a name that is also a variable', withMasks(MASKED, [{ name: 'A_KEY', value: '1' }])],
    ['more than 64 names in all', withMasks(many(64), [{ name: 'B', value: '2' }])],
  ])('a grant with %s is refused whole', async (_name, given) => {
    expect(await answerTo(given)).toEqual(failed('job variables: invalid answer'));
  });

  test('64 names in all and 10 hosts are accepted', async () => {
    expect((await answerTo(withMasks(many(63), [{ name: 'B', value: '2' }]))).ok).toBe(true);
    expect((await answerTo(withMasks([{ name: 'A_KEY', hosts: hosts(10) }]))).ok).toBe(true);
  });
});
