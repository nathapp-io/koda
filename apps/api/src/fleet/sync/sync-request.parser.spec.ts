import { ValidationAppException } from '@nathapp/nestjs-common';
import { parseSyncRequest } from './sync-request.parser';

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
