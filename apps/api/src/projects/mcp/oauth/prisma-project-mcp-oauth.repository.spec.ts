import type { ITransactionManager } from '@nathapp/nestjs-data';
import type { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../../../generated/prisma/client';
import { MCP_OAUTH_LOCK_TIMEOUT_MS } from './mcp-oauth.constants';
import { PrismaProjectMcpOAuthRepository } from './prisma-project-mcp-oauth.repository';

/**
 * thread-mcp US-002: the refresh lock is the one place the OAuth repository opens a transaction of its
 * own — a refresh or a mint has to hold the session row for the whole read-decide-write, and it needs its
 * own timeout rather than the transaction manager's. It is unit-tested here because the assertion is
 * about the call the repository makes; the lock's actual exclusion is in
 * `test/integration/projects/project-mcp-oauth-repository.integration.spec.ts`, which needs Postgres.
 */
describe('PrismaProjectMcpOAuthRepository.lockSession', () => {
  const build = () => {
    const client = { $queryRaw: vi.fn().mockResolvedValue([]) };
    const withTransaction = vi.fn((run: (tx: unknown) => Promise<unknown>) => run(client));
    const prisma = { client, withTransaction } as unknown as PrismaService<PrismaClient>;
    const tx: ITransactionManager = {
      run: <T>(fn: () => Promise<T>): Promise<T> => fn(),
      getClient: () => undefined,
      isInTransaction: () => false,
    };
    return { repo: new PrismaProjectMcpOAuthRepository(tx, prisma), client, withTransaction };
  };

  it('AC-10: opens its transaction through PrismaService.withTransaction with { timeout: 15000 }', async () => {
    const { repo, withTransaction } = build();
    const callback = vi.fn().mockResolvedValue('done');

    await expect(repo.lockSession('server-row-1', callback)).resolves.toBe('done');

    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(withTransaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 15_000 });
    // The number in the AC is the constant the repository and every other OAuth timing read.
    expect(MCP_OAUTH_LOCK_TIMEOUT_MS).toBe(15_000);
  });

  it('AC-10: runs the callback inside that transaction and answers it the row read there', async () => {
    const { repo, client } = build();
    const row = {
      id: 'session-1',
      serverRowId: 'server-row-1',
      status: 'connected',
      encryptedEntry: null,
      encryptedAccessToken: 'aa:bb:token',
      accessTokenFingerprint: 'a1b2c3d4e5f6',
      accessTokenExpiresAt: null,
      lastError: null,
      connectedById: null,
      connectedAt: null,
      lastRefreshAt: null,
      lastAttemptAt: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    client.$queryRaw.mockResolvedValue([row]);
    const callback = vi.fn().mockResolvedValue('done');

    await repo.lockSession('server-row-1', callback);

    // The lock is `SELECT … FOR UPDATE` on the session row, keyed by the server row id.
    expect(client.$queryRaw).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({
      serverRowId: 'server-row-1',
      accessTokenFingerprint: 'a1b2c3d4e5f6',
    }));
  });
});
