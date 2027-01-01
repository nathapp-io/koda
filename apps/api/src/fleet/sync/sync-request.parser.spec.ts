import { ValidationAppException } from '@nathapp/nestjs-common';
import { parseSyncRequest, SYNC_LIMITS } from './sync-request.parser';

const base = { protocolVersion: 1, bootId: 'boot-1', daemonVersion: '0.1.0', freeSlots: 1, jobs: [], commandAcks: [], tokenRequests: [] };
const ev = (seq: number, type = 'log', payload: unknown = { stream: 'run', text: 'x' }) => ({ seq, type, payload });

describe('parseSyncRequest (spec §3.2)', () => {
  it('accepts a full request and defaults missing lists', () => {
    const parsed = parseSyncRequest({
      ...base, jobs: [{ jobId: 'j1', leaseEpoch: 2, events: [ev(1)] }],
      commandAcks: [{ commandId: 'c1', leaseEpoch: 2, result: 'ok' }], tokenRequests: [{ jobId: 'j1', leaseEpoch: 2 }],
    });
    expect(parsed.jobs[0].events[0].seq).toBe(1);
    expect(parseSyncRequest({ protocolVersion: 1, bootId: 'b', daemonVersion: 'd', freeSlots: 0 })).toEqual(
      expect.objectContaining({ jobs: [], commandAcks: [], tokenRequests: [] }),
    );
  });

  it.each([
    ['not an object', 'x'],
    ['negative freeSlots', { ...base, freeSlots: -1 }],
    ['65 free slots', { ...base, freeSlots: 65 }],
    ['empty bootId', { ...base, bootId: '' }],
    ['seq 0', { ...base, jobs: [{ jobId: 'j', leaseEpoch: 1, events: [ev(0)] }] }],
    ['duplicate seq in one report', { ...base, jobs: [{ jobId: 'j', leaseEpoch: 1, events: [ev(1), ev(1)] }] }],
    ['the same job twice', { ...base, jobs: [{ jobId: 'j', leaseEpoch: 1, events: [] }, { jobId: 'j', leaseEpoch: 1, events: [] }] }],
    ['an unknown event type', { ...base, jobs: [{ jobId: 'j', leaseEpoch: 1, events: [ev(1, 'shell')] }] }],
    ['a payload that is not an object', { ...base, jobs: [{ jobId: 'j', leaseEpoch: 1, events: [ev(1, 'log', 'text')] }] }],
    ['a payload over 16 KiB', { ...base, jobs: [{ jobId: 'j', leaseEpoch: 1, events: [ev(1, 'log', { text: 'x'.repeat(17_000) })] }] }],
    ['501 events', { ...base, jobs: [{ jobId: 'j', leaseEpoch: 1, events: Array.from({ length: 501 }, (_, i) => ev(i + 1)) }] }],
    ['an ack result of maybe', { ...base, commandAcks: [{ commandId: 'c', leaseEpoch: 1, result: 'maybe' }] }],
    ['a fractional lease epoch', { ...base, tokenRequests: [{ jobId: 'j', leaseEpoch: 1.5 }] }],
    ['a 65-character job id', { ...base, tokenRequests: [{ jobId: 'j'.repeat(65), leaseEpoch: 1 }] }],
    ['a NUL in the boot id', { ...base, bootId: 'boot\u0000' }],
  ])('rejects %s', (_label, raw) => {
    expect(() => parseSyncRequest(raw)).toThrow(ValidationAppException);
  });

  it('AC-4: retains valid refusedFingerprint on provider requests', () => {
    expect(parseSyncRequest({ ...base, providerRequests: [{ jobId: 'j', leaseEpoch: 1, providerId: 'mcp-docs', refusedFingerprint: 'a1b2c3d4e5f6' }] }).providerRequests)
      .toEqual([{ jobId: 'j', leaseEpoch: 1, providerId: 'mcp-docs', refusedFingerprint: 'a1b2c3d4e5f6' }]);
  });
  it('AC-5: rejects an invalid refusedFingerprint just like an invalid providerId', () => {
    const badFingerprint = () => parseSyncRequest({ ...base, providerRequests: [{ jobId: 'j', leaseEpoch: 1, providerId: 'mcp-docs', refusedFingerprint: 'XYZ' }] });
    const badProviderId = () => parseSyncRequest({ ...base, providerRequests: [{ jobId: 'j', leaseEpoch: 1, providerId: 'BAD' }] });
    expect(badFingerprint).toThrow(ValidationAppException);
    expect(badProviderId).toThrow(ValidationAppException);
  });
  it('AC-6: omits absent refusedFingerprint', () => {
    expect(parseSyncRequest({ ...base, providerRequests: [{ jobId: 'j', leaseEpoch: 1, providerId: 'mcp-docs' }] }).providerRequests)
      .toEqual([{ jobId: 'j', leaseEpoch: 1, providerId: 'mcp-docs' }]);
  });

  it('AC-1: leaves idleThreadSessions undefined when omitted', () => {
    expect(parseSyncRequest(base).idleThreadSessions).toBeUndefined();
  });

  it('AC-2: retains a valid idleThreadSessions count', () => {
    expect(parseSyncRequest({ ...base, idleThreadSessions: 3 }).idleThreadSessions).toBe(3);
  });

  it.each([-1, 65, 1.5, '2'])('AC-3: rejects invalid idleThreadSessions %s', value => {
    expect(() => parseSyncRequest({ ...base, idleThreadSessions: value })).toThrow(ValidationAppException);
    try {
      parseSyncRequest({ ...base, idleThreadSessions: value });
    } catch (error) {
      expect(error).toMatchObject({ args: { reason: 'idleThreadSessions' } });
    }
  });

  it('AC-1: retains fresh true on token requests', () => {
    const parsed = parseSyncRequest({ ...base, tokenRequests: [{ jobId: 'j1', leaseEpoch: 1, fresh: true }] });
    expect(parsed.tokenRequests).toEqual([{ jobId: 'j1', leaseEpoch: 1, fresh: true }]);
  });

  it('AC-2: drops fresh false from token requests', () => {
    const parsed = parseSyncRequest({ ...base, tokenRequests: [{ jobId: 'j1', leaseEpoch: 1, fresh: false }] });
    expect(parsed.tokenRequests).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
  });

  it('AC-3: rejects unsupported fresh token request values', () => {
    expect(() => parseSyncRequest({ ...base, tokenRequests: [{ jobId: 'j1', leaseEpoch: 1, fresh: 'yes' }] }))
      .toThrow(ValidationAppException);
  });

  it('replaces NUL in event payload strings and keys instead of failing the request (review M2)', () => {
    const parsed = parseSyncRequest({ ...base, jobs: [{ jobId: 'j', leaseEpoch: 1, events: [ev(1, 'snapshot', { resultBranch: 'a\u0000b', ['k\u0000']: ['x\u0000'] })] }] });
    expect(parsed.jobs[0].events[0].payload).toEqual({ resultBranch: 'a\uFFFDb', ['k\uFFFD']: ['x\uFFFD'] });
  });

  it('accepts an approval_request event with an object payload', () => {
    const payload = {
      naxAskId: 'ask-1f2e3d4c', deadlineAt: '2026-10-04T10:10:00.000Z', command: 'bun run test', commandTruncated: false,
      maskedCount: 0, root: '/work/repo', stage: 'execution', storyId: 'US-001', featureName: 'demo', reason: 'matched ask rule',
      options: ['allow', 'allow-remember', 'deny'],
    };
    const parsed = parseSyncRequest({ ...base, jobs: [{ jobId: 'j', leaseEpoch: 1, events: [ev(1, 'approval_request', payload)] }] });
    expect(parsed.jobs[0].events[0]).toEqual({ seq: 1, type: 'approval_request', payload });
  });
});

describe('parseSyncRequest housekeeping (worktree-cleanup US-003)', () => {
  const removed = { threadId: 't1', repoId: 'r1', reason: 'idle' };
  const usage = { threadsBytes: 100, workspaceBytes: 200, measuredAt: '2026-12-19T00:00:00.000Z' };
  const withHousekeeping = (housekeeping: unknown) => parseSyncRequest({ ...base, housekeeping });

  it('AC-9/AC-11: retains a bounded removal list and the disk measurement', () => {
    expect(withHousekeeping({ removedWorktrees: [removed, { ...removed, reason: 'pr_done' }], diskUsage: usage }).housekeeping)
      .toEqual({ removedWorktrees: [removed, { ...removed, reason: 'pr_done' }], diskUsage: usage });
  });

  it('AC-11: retains a report carrying only the measurement', () => {
    expect(withHousekeeping({ removedWorktrees: [], diskUsage: usage }).housekeeping).toEqual({ removedWorktrees: [], diskUsage: usage });
  });

  it('omits housekeeping when the request carries none', () => {
    expect(parseSyncRequest(base)).not.toHaveProperty('housekeeping');
  });

  it('AC-13: bounds SYNC_LIMITS.removedWorktrees at 256 entries', () => {
    expect(SYNC_LIMITS.removedWorktrees).toBe(256);
    const entries = (count: number) => Array.from({ length: count }, () => removed);
    expect(withHousekeeping({ removedWorktrees: entries(256) }).housekeeping?.removedWorktrees).toHaveLength(256);
    expect(() => withHousekeeping({ removedWorktrees: entries(257) })).toThrow(ValidationAppException);
  });

  it('AC-11: accepts multi-GiB byte counts', () => {
    const big = { threadsBytes: 5 * 1024 ** 3, workspaceBytes: 9_007_199_254_740_991, measuredAt: usage.measuredAt };
    expect(withHousekeeping({ removedWorktrees: [], diskUsage: big }).housekeeping?.diskUsage).toEqual(big);
  });

  it.each([
    ['a reason outside pr_done and idle', { ...removed, reason: 'deleted' }],
    ['a 65-character threadId', { ...removed, threadId: 't'.repeat(65) }],
    ['a 65-character repoId', { ...removed, repoId: 'r'.repeat(65) }],
    ['an empty repoId', { ...removed, repoId: '' }],
    ['a numeric threadId', { ...removed, threadId: 7 }],
    ['a missing reason', { threadId: 't1', repoId: 'r1' }],
  ])('rejects a removal naming %s', (_label, entry) => {
    expect(() => withHousekeeping({ removedWorktrees: [entry] })).toThrow(ValidationAppException);
  });

  it.each([
    ['a negative byte count', { ...usage, threadsBytes: -1 }],
    ['a fractional byte count', { ...usage, workspaceBytes: 1.5 }],
    ['a string byte count', { ...usage, threadsBytes: '100' }],
    ['an unsafe byte count', { ...usage, workspaceBytes: Number.MAX_SAFE_INTEGER + 1 }],
    ['a missing measuredAt', { threadsBytes: 1, workspaceBytes: 2 }],
    ['an empty measuredAt', { ...usage, measuredAt: '' }],
    ['#702 A-L4: a measuredAt that is not a date', { ...usage, measuredAt: 'yesterday' }],
    ['#702 A-L4: a measuredAt that is a date without a time', { ...usage, measuredAt: '2026-12-19' }],
  ])('rejects diskUsage with %s', (_label, disk) => {
    expect(() => withHousekeeping({ removedWorktrees: [], diskUsage: disk })).toThrow(ValidationAppException);
  });

  it('rejects a housekeeping that is not an object', () => {
    expect(() => withHousekeeping('none')).toThrow(ValidationAppException);
    expect(() => withHousekeeping([])).toThrow(ValidationAppException);
  });
});

describe('parseSyncRequest variable requests', () => {
  const one = { jobId: 'j1', leaseEpoch: 1 };

  it('keeps the two fields, and defaults to none', () => {
    expect(parseSyncRequest(base).variableRequests).toEqual([]);
    expect(parseSyncRequest({ ...base, variableRequests: [{ ...one, extra: 'x' }] }).variableRequests).toEqual([one]);
  });

  it('keeps a request for the masked names', () => {
    const asking = { ...one, masked: true };

    expect(parseSyncRequest({ ...base, variableRequests: [asking] }).variableRequests).toStrictEqual([asking]);
  });

  it('takes at most 16', () => {
    const many = Array.from({ length: SYNC_LIMITS.variableRequests + 1 }, () => one);

    expect(() => parseSyncRequest({ ...base, variableRequests: many })).toThrow(ValidationAppException);
    expect(parseSyncRequest({ ...base, variableRequests: many.slice(1) }).variableRequests).toHaveLength(16);
  });

  it.each([
    ['not a list', one],
    ['an entry that is not an object', ['j1']],
    ['an empty job id', [{ jobId: '', leaseEpoch: 1 }]],
    ['a 65-character job id', [{ jobId: 'j'.repeat(65), leaseEpoch: 1 }]],
    ['a negative lease epoch', [{ jobId: 'j1', leaseEpoch: -1 }]],
    ['a missing lease epoch', [{ jobId: 'j1' }]],
    ['masked false', [{ jobId: 'j1', leaseEpoch: 1, masked: false }]],
    ['masked that is not a boolean', [{ jobId: 'j1', leaseEpoch: 1, masked: 'true' }]],
    ['masked null', [{ jobId: 'j1', leaseEpoch: 1, masked: null }]],
  ])('rejects %s', (_label, variableRequests) => {
    expect(() => parseSyncRequest({ ...base, variableRequests })).toThrow(ValidationAppException);
  });
});

describe('parseSyncRequest: masked value requests', () => {
  const one = { jobId: 'j1', leaseEpoch: 1, name: 'API_KEY' };
  const parse = (maskedValueRequests: unknown) => parseSyncRequest({ ...base, maskedValueRequests });

  it('keeps the three fields', () => {
    expect(parse([{ ...one, extra: 'x' }]).maskedValueRequests).toStrictEqual([one]);
  });

  it('leaves the key out when the request has none, and keeps an empty list', () => {
    expect(parseSyncRequest(base)).not.toHaveProperty('maskedValueRequests');
    expect(parse([]).maskedValueRequests).toEqual([]);
  });

  it('takes at most 64', () => {
    const many = Array.from({ length: SYNC_LIMITS.maskedValueRequests + 1 }, () => one);

    expect(SYNC_LIMITS.maskedValueRequests).toBe(64);
    expect(() => parse(many)).toThrow(ValidationAppException);
    expect(parse(many.slice(1)).maskedValueRequests).toHaveLength(64);
  });

  it('takes a name of 128 characters', () => {
    const name = 'A'.repeat(128);

    expect(parse([{ ...one, name }]).maskedValueRequests?.[0]?.name).toBe(name);
  });

  it.each([
    ['not a list', one],
    ['an entry that is not an object', ['j1']],
    ['an empty job id', [{ ...one, jobId: '' }]],
    ['a 65-character job id', [{ ...one, jobId: 'j'.repeat(65) }]],
    ['a negative lease epoch', [{ ...one, leaseEpoch: -1 }]],
    ['a missing name', [{ jobId: 'j1', leaseEpoch: 1 }]],
    ['an empty name', [{ ...one, name: '' }]],
    ['a 129-character name', [{ ...one, name: 'A'.repeat(129) }]],
    ['a name starting with a digit', [{ ...one, name: '1KEY' }]],
    ['a name with a dash', [{ ...one, name: 'API-KEY' }]],
    ['a name with a line break', [{ ...one, name: 'API_KEY\n' }]],
    ['a name that is not a string', [{ ...one, name: 7 }]],
  ])('rejects %s without repeating it', (_label, maskedValueRequests) => {
    let error: unknown;
    try {
      parse(maskedValueRequests);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(ValidationAppException);
    expect((error as { args: unknown }).args).toEqual({
      reason: Array.isArray(maskedValueRequests) ? 'maskedValueRequest' : 'maskedValueRequests',
    });
  });
});

describe('token request push (missions)', () => {
  const parse = (push: unknown) => parseSyncRequest({ ...base, tokenRequests: [{ jobId: 'j1', leaseEpoch: 1, push }] });

  it('keeps push: true and drops push: false', () => {
    expect(parse(true).tokenRequests).toEqual([{ jobId: 'j1', leaseEpoch: 1, push: true }]);
    expect(parse(false).tokenRequests).toEqual([{ jobId: 'j1', leaseEpoch: 1 }]);
  });

  it.each(['true', 1, null])('refuses push %p', (push) => {
    expect(() => parse(push)).toThrow();
  });
});

describe('parseSyncRequest leftovers (operator-leftovers US-009)', () => {
  const one = { jobId: 'job-1', processes: 3, programs: ['bun', 'node'] };
  const withLeftovers = (leftovers: unknown) => parseSyncRequest({ ...base, leftovers });
  const entries = (count: number) => Array.from({ length: count }, (_, index) => ({ ...one, jobId: `job-${index}` }));

  it('AC-3: returns the entries of leftovers, and an empty list for an empty list', () => {
    expect(withLeftovers([one, { jobId: 'job-2', processes: 1, programs: [] }]).leftovers)
      .toEqual([one, { jobId: 'job-2', processes: 1, programs: [] }]);
    expect(withLeftovers([]).leftovers).toEqual([]);
  });

  it('AC-4: returns no key leftovers for a request without it', () => {
    expect(parseSyncRequest(base)).not.toHaveProperty('leftovers');
    // Positive control: the same request with an empty list does carry the key.
    expect(withLeftovers([])).toHaveProperty('leftovers', []);
  });

  it('AC-5: refuses 101 entries', () => {
    expect(withLeftovers(entries(100)).leftovers).toHaveLength(100);
    expect(() => withLeftovers(entries(101))).toThrow(ValidationAppException);
  });

  it('AC-6: refuses processes of 0 and of 1.5', () => {
    expect(withLeftovers([{ ...one, processes: 1 }]).leftovers?.[0]?.processes).toBe(1);
    expect(withLeftovers([{ ...one, processes: 100000 }]).leftovers?.[0]?.processes).toBe(100000);
    expect(() => withLeftovers([{ ...one, processes: 0 }])).toThrow(ValidationAppException);
    expect(() => withLeftovers([{ ...one, processes: 1.5 }])).toThrow(ValidationAppException);
  });

  it('AC-7: refuses an entry with 6 programs, and one with a program of 61 characters', () => {
    expect(withLeftovers([{ ...one, programs: ['a', 'b', 'c', 'd', 'e'] }]).leftovers?.[0]?.programs).toHaveLength(5);
    expect(withLeftovers([{ ...one, programs: ['p'.repeat(60)] }]).leftovers?.[0]?.programs).toEqual(['p'.repeat(60)]);
    expect(() => withLeftovers([{ ...one, programs: ['a', 'b', 'c', 'd', 'e', 'f'] }])).toThrow(ValidationAppException);
    expect(() => withLeftovers([{ ...one, programs: ['p'.repeat(61)] }])).toThrow(ValidationAppException);
  });

  it('AC-8: refuses the same job twice', () => {
    expect(() => withLeftovers([one, { ...one, processes: 1 }])).toThrow(ValidationAppException);
  });

  it('refuses lone surrogates in jobId and programs before the report can reach jsonb, and keeps a valid pair', () => {
    for (const leftovers of [
      [{ ...one, jobId: 'job-\ud800' }],
      [{ ...one, jobId: 'job-\udc00' }],
      [{ ...one, programs: ['bun\ud800'] }],
      [{ ...one, programs: ['bun\udc00'] }],
    ]) {
      let error: unknown;
      try {
        withLeftovers(leftovers);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ValidationAppException);
      expect(error).toMatchObject({ args: { reason: 'leftovers' } });
    }
    const pair = '\u{1F600}';
    expect(withLeftovers([{ ...one, jobId: `job-${pair}`, programs: [`bun${pair}`] }]).leftovers)
      .toEqual([{ ...one, jobId: `job-${pair}`, programs: [`bun${pair}`] }]);
  });

  it.each([
    ['not a list', one],
    ['an entry that is not an object', ['job-1']],
    ['an empty jobId', [{ ...one, jobId: '' }]],
    ['a 65-character jobId', [{ ...one, jobId: 'j'.repeat(65) }]],
    ['a missing jobId', [{ processes: 1, programs: [] }]],
    ['a 100001 processes count', [{ ...one, processes: 100001 }]],
    ['a negative processes count', [{ ...one, processes: -1 }]],
    ['a fractional processes count', [{ ...one, processes: '3' }]],
    ['programs that is not a list', [{ ...one, programs: 'bun' }]],
    ['an empty program', [{ ...one, programs: [''] }]],
    ['a program that is not a string', [{ ...one, programs: [7] }]],
  ])('refuses leftovers with %s, naming the field leftovers', (_label, leftovers) => {
    let error: unknown;
    try {
      withLeftovers(leftovers);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ValidationAppException);
    expect(error).toMatchObject({ args: { reason: 'leftovers' } });
  });
});
