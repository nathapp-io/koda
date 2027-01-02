import { beforeEach, describe, expect, test } from 'bun:test';
import { FLEET_PROTOCOL_VERSION } from '@nathapp/fleet-protocol';
import type { AssignPayload } from '@nathapp/fleet-protocol';
import { Journal } from '../journal/journal';
import { ACK_DETAIL_MAX, FULL_SCALE, MAX_BODY_BYTES, SYNC_LIMITS, buildSyncRequest, byteLength, clampAck, doubleScale, halveScale } from './batch';

const assign = (jobId: string): AssignPayload => ({
  jobId, command: 'RUN', repo: { provider: 'github', owner: 'a', name: 'b', defaultBranch: 'main', cloneUrl: 'https://x/a/b.git' },
  ref: 'main', feature: 'f', planFrom: null, profiles: [], maxCostUsd: '1', bashMode: 'raw', approvalTimeoutSec: 600, gitIdentity: { name: 'n', email: 'e' },
});
let j: Journal;
beforeEach(() => { j = Journal.open(':memory:'); });
const add = (jobId: string, leaseEpoch = 1) => j.insertJob({ assign: assign(jobId), leaseEpoch, repoKey: 'a/b', jobDir: `/w/${jobId}` });
const build = (over: Partial<Parameters<typeof buildSyncRequest>[0]> = {}) =>
  buildSyncRequest({ journal: j, bootId: 'boot', daemonVersion: '0.1.0', freeSlots: 1, acks: [], scale: FULL_SCALE, ...over });

describe('scale', () => {
  test('halves down to {1,1} and then reports null', () => {
    const seen: string[] = [];
    for (let s: ReturnType<typeof halveScale> = FULL_SCALE; s; s = halveScale(s)) seen.push(`${s.jobs}/${s.events}`);
    expect(seen).toEqual(['64/500', '32/250', '16/125', '8/62', '4/31', '2/15', '1/7', '1/3', '1/1']);
  });
  test('doubles back up and never beyond the limits', () => {
    expect(doubleScale({ jobs: 1, events: 1 })).toEqual({ jobs: 2, events: 2 });
    expect(doubleScale({ jobs: 40, events: 400 })).toEqual(FULL_SCALE);
  });
});

describe('clampAck (D59)', () => {
  const ack = (detail?: string) => ({ commandId: 'c', leaseEpoch: 1, result: 'rejected' as const, ...(detail !== undefined ? { detail } : {}) });
  test('leaves a short detail, and an absent one, alone', () => {
    expect(clampAck(ack('short'))).toEqual(ack('short'));
    expect(clampAck(ack())).toEqual(ack());
  });
  test('cuts a long detail to 200 characters', () => {
    expect(clampAck(ack('x'.repeat(600))).detail).toHaveLength(ACK_DETAIL_MAX);
  });
  test('never leaves half a surrogate pair, and replaces NUL (the server rejects it)', () => {
    const cut = clampAck(ack(`${'a'.repeat(199)}\u{1F600}tail`)).detail ?? '';
    expect(cut).toBe('a'.repeat(199));
    expect(clampAck(ack('a\u0000b')).detail).toBe('a�b');
  });
});

describe('buildSyncRequest', () => {
  test('OAuth AC-1: forwards refusedFingerprint within the provider request cap', () => {
    const providerRequests = Array.from({ length: 65 }, (_, i) => ({ jobId: `j${i}`, leaseEpoch: 1, providerId: 'mcp-docs', refusedFingerprint: 'f1' }));
    const request = build({ providerRequests });
    expect(request.providerRequests).toEqual(providerRequests.slice(0, SYNC_LIMITS.providerRequests));
    expect(request.providerRequests?.[0]?.refusedFingerprint).toBe('f1');
    expect(byteLength(request)).toBeLessThan(MAX_BODY_BYTES);
  });
  test('reports pending events per job with their epoch, capped by the scale', () => {
    add('a');
    add('b');
    for (let i = 0; i < 5; i += 1) j.appendEvent('a', 1, 'log', { stream: 'run', text: `l${i}` });
    j.appendEvent('b', 1, 'lifecycle', { level: 'info', message: 'm' });
    const req = build({ scale: { jobs: 1, events: 3 } });
    expect(req.jobs).toHaveLength(1);
    expect(req.jobs[0]).toMatchObject({ jobId: 'a', leaseEpoch: 1 });
    expect(req.jobs[0].events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(req).toMatchObject({ protocolVersion: FLEET_PROTOCOL_VERSION, bootId: 'boot', daemonVersion: '0.1.0', freeSlots: 1, commandAcks: [], tokenRequests: [] });
  });
  test('jobs with nothing pending are not reported', () => {
    add('a');
    expect(build().jobs).toEqual([]);
  });
  test('caps acks at 256, clamps freeSlots to 0..64, and carries capabilities when given', () => {
    const acks = Array.from({ length: 300 }, (_, i) => ({ commandId: `c${i}`, leaseEpoch: 1, result: 'ok' as const }));
    expect(build({ acks }).commandAcks).toHaveLength(SYNC_LIMITS.acks);
    expect(build({ freeSlots: -3 }).freeSlots).toBe(0);
    expect(build({ freeSlots: 500 }).freeSlots).toBe(64);
    expect(build({ freeSlots: 1.9 }).freeSlots).toBe(1);
    const caps = { nax: { version: '1', protocols: ['native' as const] }, sandbox: { available: true, probedAt: 'x' }, profiles: {}, credentials: [], tools: { git: true, gh: true, glab: true }, executors: ['host' as const] };
    expect(build({ capabilities: caps }).capabilities).toEqual(caps);
    expect(build().capabilities).toBeUndefined();
  });
  test('reports ONE entry per jobId, the highest pending epoch first; the older epoch waits (D56)', () => {
    // The server's parseSyncRequest answers 400 "duplicate job" for two entries with one jobId.
    add('a', 1);
    add('a', 2);
    add('b', 1);
    j.appendEvent('a', 1, 'log', { stream: 'run', text: 'old' });
    j.appendEvent('a', 2, 'log', { stream: 'run', text: 'new' });
    j.appendEvent('b', 1, 'log', { stream: 'run', text: 'b' });
    const first = build();
    expect(first.jobs.map((job) => `${job.jobId}@${job.leaseEpoch}`)).toEqual(['a@2', 'b@1']);
    expect(new Set(first.jobs.map((job) => job.jobId)).size).toBe(first.jobs.length);
    j.ackThrough('a', 2, 1);
    expect(build().jobs.map((job) => `${job.jobId}@${job.leaseEpoch}`)).toEqual(['a@1', 'b@1']);
  });
  test('the job cap counts distinct jobs, not (job, epoch) pairs', () => {
    add('a', 1);
    add('a', 2);
    add('b', 1);
    for (const [id, epoch] of [['a', 1], ['a', 2], ['b', 1]] as const) j.appendEvent(id, epoch, 'log', { stream: 'run', text: 'x' });
    expect(build({ scale: { jobs: 2, events: 5 } }).jobs.map((job) => job.jobId)).toEqual(['a', 'b']);
  });
  test('stays under the body budget, and under the real 1 MiB cap, with 64 jobs of large events (D26)', () => {
    for (let i = 0; i < 64; i += 1) {
      add(`job${i}`);
      for (let e = 0; e < 60; e += 1) j.appendEvent(`job${i}`, 1, 'log', { stream: 'run', text: 'x'.repeat(7_000) });
    }
    const req = build();
    expect(byteLength(req)).toBeLessThanOrEqual(MAX_BODY_BYTES);
    expect(byteLength(req)).toBeLessThanOrEqual(1_048_576); // the server's cap, whatever the wrapper estimate
    expect(req.jobs.flatMap((job) => job.events).length).toBeGreaterThan(50);
    for (const job of req.jobs) expect(job.events.length).toBeLessThanOrEqual(SYNC_LIMITS.eventsPerJob);
  });
  test('always includes at least the first event, however large the backlog', () => {
    add('a');
    j.appendEvent('a', 1, 'log', { stream: 'run', text: 'y'.repeat(8_000) });
    expect(build().jobs[0].events).toHaveLength(1);
  });
  test('a runner from S2a 1b on speaks protocol v3: it streams logs and sends no log sync events (spec R1, plan D328)', () => {
    expect(FLEET_PROTOCOL_VERSION).toBe(4);
  });
});

describe('token requests (design §3.1)', () => {
  test('are carried as given, capped at the sync limit of 64', () => {
    const journal = Journal.open(':memory:');
    const tokenRequests = Array.from({ length: 70 }, (_, i) => ({ jobId: `j${i}`, leaseEpoch: 1 }));
    const request = buildSyncRequest({ journal, bootId: 'b', daemonVersion: 'v', freeSlots: 1, acks: [], scale: FULL_SCALE, tokenRequests });
    expect(request.tokenRequests).toHaveLength(SYNC_LIMITS.tokenRequests);
    expect(request.tokenRequests[0]).toEqual({ jobId: 'j0', leaseEpoch: 1 });
  });
  test('AC-16: forwards fresh only for token requests that carry it', () => {
    const tokenRequests = [{ jobId: 'j1', leaseEpoch: 1, fresh: true as const }, { jobId: 'j2', leaseEpoch: 1 }];
    expect(build({ tokenRequests }).tokenRequests).toEqual(tokenRequests);
    expect(build({ tokenRequests }).tokenRequests[1]).not.toHaveProperty('fresh');
  });
  test('are empty when none are given', () => {
    const request = buildSyncRequest({ journal: Journal.open(':memory:'), bootId: 'b', daemonVersion: 'v', freeSlots: 1, acks: [], scale: FULL_SCALE });
    expect(request.tokenRequests).toEqual([]);
  });
});

test('project code AC-9: preserves optional repoId in token requests', () => {
  const tokenRequests = [{ jobId: 'j1', leaseEpoch: 1, repoId: 'r1' }, { jobId: 'j1', leaseEpoch: 1 }];
  const sent = build({ tokenRequests }).tokenRequests;
  expect(sent).toEqual(tokenRequests);
  expect(sent?.[1]).not.toHaveProperty('repoId');
});

describe('provider requests (US-008)', () => {
  test('are carried as given, capped at the sync limit of 64, and reduced to the three wire fields', () => {
    const providerRequests = Array.from({ length: 70 }, (_, i) => ({ jobId: `j${i}`, leaseEpoch: 1, providerId: 'openrouter' }));
    const request = build({ providerRequests });
    expect(request.providerRequests).toHaveLength(SYNC_LIMITS.providerRequests);
    expect(request.providerRequests?.[0]).toEqual({ jobId: 'j0', leaseEpoch: 1, providerId: 'openrouter' });
  });

  test('are empty when none are given', () => {
    expect(build().providerRequests).toEqual([]);
  });

  test('a huge event backlog never starves them: the head is priced before the events', () => {
    add('a');
    for (let i = 0; i < 60; i += 1) j.appendEvent('a', 1, 'log', { stream: 'run', text: 'y'.repeat(16_000) });
    const providerRequests = Array.from({ length: 64 }, (_, i) => ({ jobId: `job-${i}`, leaseEpoch: 1, providerId: 'openrouter' }));
    const request = build({ providerRequests });
    expect(request.providerRequests).toHaveLength(64);
    expect(byteLength(request)).toBeLessThanOrEqual(MAX_BODY_BYTES);
  });
});

describe('housekeeping report (US-008)', () => {
  test('AC-13: the report is priced in the head before the events, so the body stays within MAX_BODY_BYTES and still carries it', () => {
    add('a');
    for (let i = 0; i < 150; i += 1) j.appendEvent('a', 1, 'log', { stream: 'run', text: 'x'.repeat(7_000) });
    const long = 'x'.repeat(64);
    const housekeeping = {
      removedWorktrees: Array.from({ length: 256 }, (_, i) => ({
        threadId: `${i}${long}`.slice(0, 64), repoId: `r${i}`, reason: 'idle' as const,
      })),
      diskUsage: { threadsBytes: 100, workspaceBytes: 300, measuredAt: '2026-12-19T00:00:00.000Z' },
    };

    const plain = build();
    const request = build({ housekeeping });

    expect(request.housekeeping).toEqual(housekeeping);
    expect(byteLength(request)).toBeLessThanOrEqual(MAX_BODY_BYTES);
    const withReport = request.jobs.flatMap((job) => job.events).length;
    expect(withReport).toBeGreaterThan(0);
    // The report's bytes came out of the events' budget: the head is priced before any event is added.
    expect(withReport).toBeLessThan(plain.jobs.flatMap((job) => job.events).length);
  });
});

describe('idle thread sessions (US-003)', () => {
  test('US-003 AC-12: carries the idle session count the caller reports', () => {
    expect(build({ idleThreadSessions: 2 }).idleThreadSessions).toBe(2);
  });

  test('US-003 AC-13: clamps the count to the 64 the server accepts', () => {
    expect(build({ idleThreadSessions: 90 }).idleThreadSessions).toBe(64);
  });

  test('US-003 AC-14: omits the key when the caller reports no count', () => {
    expect(build()).not.toHaveProperty('idleThreadSessions');
  });

  test('an explicit 0 is reported, not dropped: the server reads it as "no idle session to release"', () => {
    const request = build({ idleThreadSessions: 0 });
    expect(request).toHaveProperty('idleThreadSessions');
    expect(request.idleThreadSessions).toBe(0);
  });

  test('is priced in the head before the events, like every other head field', () => {
    add('a');
    for (let i = 0; i < 60; i += 1) j.appendEvent('a', 1, 'log', { stream: 'run', text: 'y'.repeat(16_000) });
    const request = build({ idleThreadSessions: 64 });
    expect(request.idleThreadSessions).toBe(64);
    expect(byteLength(request)).toBeLessThanOrEqual(MAX_BODY_BYTES);
  });
});

describe('job variable requests', () => {
  test('are capped at 16 and carry only the job and lease', () => {
    const variableRequests = Array.from({ length: 20 }, (_, i) => ({ jobId: `j${i}`, leaseEpoch: 1, extra: true }));
    const request = build({ variableRequests });
    expect(request.variableRequests).toHaveLength(16);
    expect(request.variableRequests?.[0]).toEqual({ jobId: 'j0', leaseEpoch: 1 });
  });

  test('carry the ask for masked names, and only when it is made', () => {
    const request = build({ variableRequests: [{ jobId: 'j1', leaseEpoch: 1, masked: true }, { jobId: 'j2', leaseEpoch: 1 }] });
    expect(request.variableRequests).toEqual([{ jobId: 'j1', leaseEpoch: 1, masked: true }, { jobId: 'j2', leaseEpoch: 1 }]);
  });

  test('add no field when there are none, so an older API sees nothing new', () => {
    expect('variableRequests' in build()).toBe(false);
    expect('variableRequests' in build({ variableRequests: [] })).toBe(false);
  });
});

describe('masked value requests', () => {
  test('carry the job, lease and name only, at most 64', () => {
    const maskedValueRequests = Array.from({ length: 70 }, (_, i) => ({ jobId: `j${i}`, leaseEpoch: 1, name: 'A_KEY', extra: true }));
    const request = build({ maskedValueRequests });
    expect(request.maskedValueRequests).toHaveLength(64);
    expect(request.maskedValueRequests?.[0]).toEqual({ jobId: 'j0', leaseEpoch: 1, name: 'A_KEY' });
  });

  test('are omitted when there are none', () => {
    expect('maskedValueRequests' in build()).toBe(false);
    expect('maskedValueRequests' in build({ maskedValueRequests: [] })).toBe(false);
  });
});

describe('leftover report (operator-leftovers US-005)', () => {
  const report = Array.from({ length: 100 }, (_, i) => ({
    jobId: `job-${String(i).padStart(3, '0')}`, processes: 3, programs: ['bun', 'node', 'sh'],
  }));

  test('AC-5: the report is priced in the head, so fewer events fit into the request', () => {
    add('a');
    for (let i = 0; i < 150; i += 1) j.appendEvent('a', 1, 'log', { stream: 'run', text: 'x'.repeat(7_000) });

    const plain = build();
    const request = build({ leftovers: report });

    expect(request.leftovers).toEqual(report);
    expect(byteLength(request)).toBeLessThanOrEqual(MAX_BODY_BYTES);
    const withReport = request.jobs.flatMap((job) => job.events).length;
    expect(withReport).toBeGreaterThan(0);   // the events still go out: the report takes bytes, not the whole batch
    expect(withReport).toBeLessThan(plain.jobs.flatMap((job) => job.events).length);
  });

  test('an empty list is a report (nothing was found), and an absent one leaves the key off', () => {
    expect(build({ leftovers: [] }).leftovers).toEqual([]);
    expect('leftovers' in build({ leftovers: [] })).toBe(true);
    expect('leftovers' in build()).toBe(false);
  });
});

describe('token requests that ask to push (missions)', () => {
  test('carry push to the server', () => {
    const tokenRequests = [{ jobId: 'j1', leaseEpoch: 1, push: true as const }, { jobId: 'j2', leaseEpoch: 1 }];
    const request = buildSyncRequest({ journal: Journal.open(':memory:'), bootId: 'b', daemonVersion: 'v', freeSlots: 1, acks: [], scale: FULL_SCALE, tokenRequests });
    expect(request.tokenRequests).toEqual(tokenRequests);
  });
});
