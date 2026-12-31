import type { AuditRecordInput } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import {
  HEARTBEATS_MAX,
  type HeartbeatRecord,
  type IHeartbeatRepository,
  type NewHeartbeat,
} from './domain/heartbeat.domain';
import { HeartbeatsService } from './heartbeats.service';

const row = (data: NewHeartbeat, now: Date): HeartbeatRecord => ({
  id: 'hb-1',
  name: data.name,
  tokenHash: data.tokenHash,
  intervalSec: data.intervalSec,
  graceSec: data.graceSec,
  expectedFrom: data.expectedFrom,
  lastPingAt: null,
  lastPingOk: null,
  createdAt: now,
  updatedAt: now,
});

/**
 * The service over a mocked repository. `order` records every repository call, so a test can pin
 * that the quota lock is taken before the count and the insert (branch review B3).
 */
function harness(over: { count?: number } = {}) {
  const order: string[] = [];
  const repo = {
    lockQuota: vi.fn<() => Promise<void>>(async () => { order.push('lockQuota'); }),
    count: vi.fn<() => Promise<number>>(async () => {
      order.push('count');
      return over.count ?? 0;
    }),
    create: vi.fn<IHeartbeatRepository['create']>(async (data) => {
      order.push('create');
      return row(data, new Date('2027-03-01T00:00:00.000Z'));
    }),
    list: vi.fn<IHeartbeatRepository['list']>(async () => []),
    find: vi.fn<IHeartbeatRepository['find']>(async () => null),
    update: vi.fn<IHeartbeatRepository['update']>(async () => null),
    delete: vi.fn<IHeartbeatRepository['delete']>(async () => false),
    hasTokenHash: vi.fn<IHeartbeatRepository['hasTokenHash']>(async () => false),
    ping: vi.fn<IHeartbeatRepository['ping']>(async () => false),
  };
  const txManager = {
    run: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    getClient: () => undefined,
    isInTransaction: () => true,
  };
  const audit = { record: vi.fn(async (_entry: AuditRecordInput) => undefined) };
  const service = new HeartbeatsService(
    repo as unknown as IHeartbeatRepository,
    txManager as never,
    { apiKeySecret: 'test-secret' } as never,
    audit as never,
  );
  return { service, repo, audit, order };
}

describe('HeartbeatsService.create quota (US-003, branch review B3)', () => {
  const body = { name: 'nightly-backup', intervalSec: 3600, graceSec: 300 };

  it('takes the quota lock before counting the rows and inserting', async () => {
    const { service, order } = harness({ count: 0 });

    await service.create(body, new Date('2027-03-01T00:00:00.000Z'));

    expect(order).toEqual(['lockQuota', 'count', 'create']);
  });

  it('refuses with 409 at the limit, after taking the lock and counting, and inserts nothing', async () => {
    const { service, repo, audit, order } = harness({ count: HEARTBEATS_MAX });

    await expect(service.create(body, new Date('2027-03-01T00:00:00.000Z')))
      .rejects.toBeInstanceOf(ConflictAppException);

    expect(order).toEqual(['lockQuota', 'count']);
    expect(repo.create).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });
});
