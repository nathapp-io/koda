import { createMockPrismaClient } from '@nathapp/nestjs-prisma';
import { backendPid, waitForBlockedWrite } from './wait-for-blocked-write';

describe('blocked-write probe', () => {
  const pending = new Promise<never>(() => {});

  it('reads the backend PID from the supplied transaction client', async () => {
    const { $queryRaw } = createMockPrismaClient({ fn: vi.fn });
    $queryRaw.mockResolvedValue([{ pid: 123 }]);
    await expect(backendPid({ $queryRaw })).resolves.toBe(123);
    expect($queryRaw.mock.calls[0][0].toString()).toContain('pg_backend_pid()');
  });

  it('accepts only a waiter blocked by the holding PID in this database', async () => {
    const { $queryRaw } = createMockPrismaClient({ fn: vi.fn });
    $queryRaw.mockResolvedValue([{ waiting: 1 }]);
    await waitForBlockedWrite({ $queryRaw }, 123, pending, 'the request');
    const [query, pid] = $queryRaw.mock.calls[0];
    expect(query.toString()).toContain('datname = current_database()');
    expect(query.toString()).toContain('::int = ANY(pg_blocking_pids(pid))');
    expect(pid).toBe(123);
  });

  it('times out rather than opening the gate when that backend has no waiter', async () => {
    const { $queryRaw } = createMockPrismaClient({ fn: vi.fn });
    $queryRaw.mockResolvedValue([{ waiting: 0 }]);
    await expect(waitForBlockedWrite({ $queryRaw }, 123, pending, 'the request', -1))
      .rejects.toThrow('the request never blocked on a lock');
  });

  it('refuses to open the gate if the request already answered', async () => {
    const { $queryRaw } = createMockPrismaClient({ fn: vi.fn });
    $queryRaw.mockResolvedValue([{ waiting: 1 }]);
    await expect(waitForBlockedWrite({ $queryRaw }, 123, Promise.resolve(), 'the request'))
      .rejects.toThrow();
  });
});
