import { RunnerDto } from './runner.dto';
import type { RunnerRecord } from '../domain/runner.domain';

const now = new Date('2026-10-01T12:00:00.000Z');
const DISK_USAGE = { threadsBytes: 4096, workspaceBytes: 8192, measuredAt: '2026-10-01T11:30:00.000Z' };
const record = (over: Partial<RunnerRecord> = {}): RunnerRecord => ({
  id: 'r1', name: 'box', os: 'linux', arch: 'x64', labels: ['linux'], capacity: 1, threadCapacity: 2, capabilities: { executors: ['host'] },
  daemonVersion: '0.1.0', protocolVersion: 1, bootId: 'boot-7', bootedAt: new Date('2026-10-01T11:00:00.000Z'),
  enabled: true, lastSeenAt: new Date(now.getTime() - 30_000), createdById: 'u1', diskUsage: DISK_USAGE,
  createdAt: new Date('2026-09-30T00:00:00.000Z'), updatedAt: now, ...over,
});

describe('RunnerDto.from', () => {
  it('exposes bootId, bootedAt as ISO and online (#158)', () => {
    const dto = RunnerDto.from(record(), { now, offlineSec: 90 });
    expect(dto).toEqual(expect.objectContaining({ bootId: 'boot-7', bootedAt: '2026-10-01T11:00:00.000Z', online: true }));
  });

  it('exposes the server-set threadCapacity (US-002 AC4)', () => {
    expect(RunnerDto.from(record({ threadCapacity: 2 }), { now, offlineSec: 90 }).threadCapacity).toBe(2);
  });

  it('keeps bootedAt null for a runner that has not booted since the migration', () => {
    expect(RunnerDto.from(record({ bootedAt: null }), { now, offlineSec: 90 }).bootedAt).toBeNull();
  });

  it('reports offline past the threshold, independent of enabled', () => {
    const stale = record({ lastSeenAt: new Date(now.getTime() - 91_000), enabled: true });
    const disabledButSyncing = record({ enabled: false });
    expect(RunnerDto.from(stale, { now, offlineSec: 90 }).online).toBe(false);
    expect(RunnerDto.from(disabledButSyncing, { now, offlineSec: 90 }).online).toBe(true);
  });

  it('never exposes createdById or the key hash', () => {
    const dto = RunnerDto.from(record(), { now, offlineSec: 90 }) as unknown as Record<string, unknown>;
    expect(dto).not.toHaveProperty('createdById');
    expect(dto).not.toHaveProperty('apiKeyHash');
    expect(JSON.parse(JSON.stringify(dto))).toEqual(dto);
  });

  /**
   * worktree-cleanup US-004 AC-14: adding `diskUsage` keeps every previously mapped field exactly as it was — the
   * online verdict, the ISO timestamps, the capabilities object and each column.
   */
  it('US-004 AC-14: retains every existing response field when diskUsage is added', () => {
    const dto = RunnerDto.from(record(), { now, offlineSec: 90 });

    expect(dto).toEqual({
      id: 'r1', name: 'box', os: 'linux', arch: 'x64', labels: ['linux'], capacity: 1, threadCapacity: 2,
      capabilities: { executors: ['host'] }, daemonVersion: '0.1.0', protocolVersion: 1, bootId: 'boot-7',
      bootedAt: '2026-10-01T11:00:00.000Z', online: true, enabled: true,
      lastSeenAt: '2026-10-01T11:59:30.000Z', createdAt: '2026-09-30T00:00:00.000Z',
      diskUsage: DISK_USAGE,
    });
  });

  it('US-004: answers the stored disk usage object and null for a runner that has not measured one', () => {
    expect(RunnerDto.from(record(), { now, offlineSec: 90 }).diskUsage).toEqual(DISK_USAGE);
    expect(RunnerDto.from(record({ diskUsage: null }), { now, offlineSec: 90 }).diskUsage).toBeNull();
  });

  it('US-004: reports offline past the threshold beside a stored disk usage', () => {
    const stale = record({ lastSeenAt: new Date(now.getTime() - 91_000) });
    expect(RunnerDto.from(stale, { now, offlineSec: 90 })).toMatchObject({ online: false, diskUsage: DISK_USAGE });
  });
});
