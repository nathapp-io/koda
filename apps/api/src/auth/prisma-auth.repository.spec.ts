import type { Mock } from 'vitest';
import { createMock } from '@golevelup/ts-vitest';
import { ITransactionManager } from '@nathapp/nestjs-data';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { PrismaAuthRepository } from './prisma-auth.repository';
import { AGENT_LAST_USED_WRITE_INTERVAL_MS } from './agent-last-used';

describe('PrismaAuthRepository agent methods', () => {
  const mockAgent = { id: 'a1', slug: 'bot', status: 'ACTIVE', apiKeyHash: 'hash123' };
  const prisma = createMock<PrismaService>({
    client: {
      agent: { findFirst: vi.fn().mockResolvedValue(mockAgent) },
      agentCapabilityEntry: { findMany: vi.fn().mockResolvedValue([{ capability: 'read:tickets' }]) },
    } as any,
  });

  const txManager = createMock<ITransactionManager>({
    run: <T>(fn: () => Promise<T>) => fn(),
  });

  const repo = new PrismaAuthRepository(prisma as any, txManager);

  it('findAgentByKeyHash returns AgentDomain', async () => {
    const result = await repo.findAgentByKeyHash('hash123');
    expect(result).toEqual({ id: 'a1', slug: 'bot', status: 'ACTIVE', apiKeyHash: 'hash123' });
  });

  it('findAgentByKeyHash filters out deleted agents', async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const db = createMock<PrismaService>({ client: { agent: { findFirst } } as any });
    const repository = new PrismaAuthRepository(db as any, txManager);

    await expect(repository.findAgentByKeyHash('hash123')).resolves.toBeNull();
    expect(findFirst).toHaveBeenCalledExactlyOnceWith({ where: { apiKeyHash: 'hash123', deletedAt: null } });
  });

  it('AC-2: findAgentByKeyHash answers the row lastUsedAt', async () => {
    const lastUsedAt = new Date('2027-01-13T09:15:00.000Z');
    const findFirst = vi.fn().mockResolvedValue({ ...mockAgent, lastUsedAt });
    const db = createMock<PrismaService>({ client: { agent: { findFirst } } as any });
    const repository = new PrismaAuthRepository(db as any, txManager);

    await expect(repository.findAgentByKeyHash('hash123')).resolves.toEqual({ ...mockAgent, lastUsedAt });
  });

  it('AC-3/4/5/6 predicate: touchAgentLastUsed writes only live rows older than the interval', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const db = createMock<PrismaService>({ client: { agent: { updateMany } } as any });
    const repository = new PrismaAuthRepository(db as any, txManager);
    const now = new Date('2027-01-13T10:00:00.000Z');

    await repository.touchAgentLastUsed('a1', now);

    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        id: 'a1',
        deletedAt: null,
        OR: [
          { lastUsedAt: null },
          { lastUsedAt: { lte: new Date(now.getTime() - AGENT_LAST_USED_WRITE_INTERVAL_MS) } },
        ],
      },
      data: { lastUsedAt: now },
    });
  });

  it('findAgentCapabilities returns capability strings', async () => {
    expect(await repo.findAgentCapabilities('a1')).toEqual(['read:tickets']);
  });

  it('findAgentById selects the actor fields by id', async () => {
    const findUnique = vi.fn().mockResolvedValue(mockAgent);
    const db = createMock<PrismaService>({ client: { agent: { findUnique } } as any });
    const repository = new PrismaAuthRepository(db as any, txManager);
    await expect(repository.findAgentById('a1')).resolves.toEqual(mockAgent);
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: 'a1', deletedAt: null }, select: { id: true, slug: true, status: true, apiKeyHash: true },
    });
  });

  it('hasGlobalAdminBinding counts only global user owner/admin bindings', async () => {
    const count = vi.fn().mockResolvedValue(1);
    const db = createMock<PrismaService>({ client: { roleBinding: { count } } as any });
    const repository = new PrismaAuthRepository(db as any, txManager);
    await expect(repository.hasGlobalAdminBinding('u1')).resolves.toBe(true);
    expect(count).toHaveBeenCalledWith({ where: {
      principalType: 'USER', principalId: 'u1', projectId: null,
      role: { key: { in: ['owner', 'admin'] } },
    } });
  });
});

describe('PrismaAuthRepository user row lock (branch fix B1/B2)', () => {
  const txManager = createMock<ITransactionManager>({ run: <T>(fn: () => Promise<T>) => fn() });

  it('lockUser locks the user row and answers the state stored under the lock', async () => {
    const queryRaw = vi.fn().mockResolvedValue([{ passwordHash: 'stored-hash', disabled: false }]);
    const db = createMock<PrismaService>({ client: { $queryRaw: queryRaw } as any });
    const repository = new PrismaAuthRepository(db as any, txManager);

    // The password and the account state together: a disable that committed while the caller hashed its
    // password is only visible under the lock (branch fix B2).
    await expect(repository.lockUser('u1')).resolves.toEqual({ passwordHash: 'stored-hash', disabled: false });

    // A tagged template: [strings, ...values] — the id is bound, and the statement takes the row lock.
    const [strings, userId] = queryRaw.mock.calls[0] as unknown as [TemplateStringsArray, string];
    expect(userId).toBe('u1');
    expect(String(strings)).toContain('FOR UPDATE');
    expect(String(strings)).toContain('disabled');
  });

  it('lockUser answers null when no row matches', async () => {
    const db = createMock<PrismaService>({ client: { $queryRaw: vi.fn().mockResolvedValue([]) } as any });
    const repository = new PrismaAuthRepository(db as any, txManager);

    await expect(repository.lockUser('missing')).resolves.toBeNull();
  });
});

describe('PrismaAuthRepository.findAnyUserAndCreate bootstrap race', () => {
  const txManager = createMock<ITransactionManager>({ run: <T>(fn: () => Promise<T>) => fn() });

  const makePrisma = (): {
    prisma: PrismaService;
    findFirst: Mock;
    create: Mock;
    queryRaw: Mock;
  } => {
    const findFirst = vi.fn();
    const create = vi.fn();
    const queryRaw = vi.fn().mockResolvedValue([{ locked: 1 }]);
    const prisma = createMock<PrismaService>({
      client: {
        $queryRaw: queryRaw,
        user: {
          findFirst,
          create,
        },
      } as any,
    });
    return { prisma, findFirst, create, queryRaw };
  };

  it('AC-13: writes only given data and reports firstUser=true when no user exists', async () => {
    const { prisma, findFirst, create } = makePrisma();
    findFirst.mockResolvedValueOnce(null);
    create.mockResolvedValueOnce({
      id: 'u1', email: 'a@example.com', name: 'A', passwordHash: 'h',
      role: 'ADMIN', tokenVersion: 0, createdAt: new Date(), updatedAt: new Date(),
    });
    const txManager = createMock<ITransactionManager>({ run: <T>(fn: () => Promise<T>) => fn() });
    const repo = new PrismaAuthRepository(prisma as any, txManager);

    const result = await repo.findAnyUserAndCreate({
      email: 'a@example.com',
      name: 'A',
      passwordHash: 'h',
    }, { allowWhenUsersExist: true });

    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      { data: { email: 'a@example.com', name: 'A', passwordHash: 'h' } },
    );
    expect(result.firstUser).toBe(true);
    expect(result.user).not.toHaveProperty('role');
  });

  it('does not pass role and reports firstUser=false when a user already exists', async () => {
    const { prisma, findFirst, create } = makePrisma();
    findFirst.mockResolvedValueOnce({ id: 'existing' });
    create.mockResolvedValueOnce({
      id: 'u2', email: 'b@example.com', name: 'B', passwordHash: 'h',
      role: 'MEMBER', tokenVersion: 0, createdAt: new Date(), updatedAt: new Date(),
    });
    const txManager = createMock<ITransactionManager>({ run: <T>(fn: () => Promise<T>) => fn() });
    const repo = new PrismaAuthRepository(prisma as any, txManager);

    const result = await repo.findAnyUserAndCreate({
      email: 'b@example.com',
      name: 'B',
      passwordHash: 'h',
    }, { allowWhenUsersExist: true });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.not.objectContaining({ role: expect.anything() }) }),
    );
    expect(result.firstUser).toBe(false);
    expect(result.user).not.toHaveProperty('role');
  });

  it('runs the existence-check and create inside the same transaction', async () => {
    const { prisma, findFirst, create } = makePrisma();
    findFirst.mockResolvedValueOnce(null);
    create.mockResolvedValueOnce({
      id: 'u3', email: 'c@example.com', name: 'C', passwordHash: 'h',
      role: 'ADMIN', tokenVersion: 0, createdAt: new Date(), updatedAt: new Date(),
    });
    const run = vi.fn(<T>(fn: () => Promise<T>) => fn());
    const txManager = createMock<ITransactionManager>({ run });
    const repo = new PrismaAuthRepository(prisma as any, txManager);

    await repo.findAnyUserAndCreate({
      email: 'c@example.com',
      name: 'C',
      passwordHash: 'h',
    }, { allowWhenUsersExist: true });

    expect(run).toHaveBeenCalledTimes(1);
  });

  it('returns null without creating when users exist and registration is closed', async () => {
    const { prisma, findFirst, create } = makePrisma();
    findFirst.mockResolvedValueOnce({ id: 'existing' });
    const repo = new PrismaAuthRepository(prisma as any, txManager);

    const result = await repo.findAnyUserAndCreate(
      { email: 'b@example.com', name: 'B', passwordHash: 'h' },
      { allowWhenUsersExist: false },
    );

    expect(result).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it('bootstraps on an empty table even when registration is closed', async () => {
    const { prisma, findFirst, create } = makePrisma();
    findFirst.mockResolvedValueOnce(null);
    create.mockResolvedValueOnce({
      id: 'u1', email: 'a@example.com', name: 'A', passwordHash: 'h', role: 'ADMIN',
      tokenVersion: 0, createdAt: new Date(), updatedAt: new Date(),
    });
    const repo = new PrismaAuthRepository(prisma as any, txManager);

    const result = await repo.findAnyUserAndCreate(
      { email: 'a@example.com', name: 'A', passwordHash: 'h' },
      { allowWhenUsersExist: false },
    );

    expect(result?.firstUser).toBe(true);
    expect(create).toHaveBeenCalledWith({ data: { email: 'a@example.com', name: 'A', passwordHash: 'h' } });
  });

  it('takes the bootstrap lock before the existence check', async () => {
    const { prisma, findFirst, queryRaw } = makePrisma();
    findFirst.mockResolvedValueOnce({ id: 'existing' });
    const repo = new PrismaAuthRepository(prisma as any, txManager);

    await repo.findAnyUserAndCreate({ email: 'c@example.com', name: 'C', passwordHash: 'h' }, { allowWhenUsersExist: false });

    expect(queryRaw).toHaveBeenCalled();
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(findFirst.mock.invocationCallOrder[0]);
  });
});
