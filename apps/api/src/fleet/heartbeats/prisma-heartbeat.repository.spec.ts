import type { Mock } from 'vitest';
import { createMockPrismaService } from '@nathapp/nestjs-prisma';
import { GlobalLock, KODA_LOCK_CLASS } from '../../common/utils/advisory-lock';
import { PrismaHeartbeatRepository } from './prisma-heartbeat.repository';

/**
 * The quota lock of `HeartbeatsService.create` (branch review B3): the count and the insert run in
 * one transaction that takes this lock first, so two concurrent creates cannot both read 99 rows.
 * The lock itself is pinned by the concurrent-create integration test in
 * `test/integration/fleet/heartbeats/heartbeats-api.integration.spec.ts`.
 */
describe('PrismaHeartbeatRepository quota lock (US-003)', () => {
  function setup() {
    const prisma = createMockPrismaService({ fn: vi.fn });
    const $queryRaw = prisma.client.$queryRaw as Mock;
    $queryRaw.mockResolvedValue([{ locked: 1 }]);
    const repository = new PrismaHeartbeatRepository(
      prisma as unknown as ConstructorParameters<typeof PrismaHeartbeatRepository>[0],
    );
    return { repository, $queryRaw };
  }

  it('lockQuota takes the GLOBAL/HEARTBEAT_QUOTA advisory lock', async () => {
    const { repository, $queryRaw } = setup();

    await repository.lockQuota();

    expect($queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = $queryRaw.mock.calls[0];
    expect((strings as string[]).join('?')).toContain('pg_advisory_xact_lock');
    expect(values).toEqual([KODA_LOCK_CLASS.GLOBAL, GlobalLock.HEARTBEAT_QUOTA]);
  });

  it('never selects the void lock result directly', async () => {
    const { repository, $queryRaw } = setup();

    await repository.lockQuota();

    const sql = ($queryRaw.mock.calls[0][0] as string[]).join('?');
    expect(sql).toMatch(/SELECT 1 AS locked FROM \(SELECT pg_advisory_xact_lock/);
  });
});
