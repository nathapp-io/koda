import type { Mock } from 'vitest';
/**
 * Permissions P1l (US-005) — PrismaAgentRepository.createCapabilities writes the agent's capability
 * rows on the ambient client (the transaction the caller opened with `txManager.run`), never with a
 * nested `$transaction([...])` — a nested transaction cannot be rolled back by the caller's
 * transaction manager.
 *
 * The role-write half is gone: an agent's roles are role bindings now, so creation must touch no
 * `AgentRoleEntry` row at all.
 *
 * Review P2 remainder (US-007): the hard deletes are gone. `softDeleteById` reads the live row, writes
 * a conditional tombstone (dead key, renamed slug, OFFLINE) and re-reads it with its capabilities —
 * `updateManyAndReturn` cannot `include`. The DB-level half is in
 * test/integration/agents/agent-soft-delete.integration.spec.ts.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { PrismaService, createMockPrismaService } from '@nathapp/nestjs-prisma';
import { TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { AGENT_PROJECT_ACCESS_READ_CAP, PrismaAgentRepository } from './prisma-agent.repository';

type MockPrismaService = ReturnType<typeof createMockPrismaService>;

describe('PrismaAgentRepository.createCapabilities (US-005)', () => {
  let testingModule: TestingModule;
  let repository: PrismaAgentRepository;
  let prisma: MockPrismaService;
  let roleCreateMany: Mock;
  let capabilityCreateMany: Mock;

  beforeEach(async () => {
    prisma = createMockPrismaService({ fn: vi.fn });

    roleCreateMany = vi.fn().mockResolvedValue({ count: 1 });
    capabilityCreateMany = vi.fn().mockResolvedValue({ count: 1 });

    prisma.client.agentRoleEntry = { createMany: roleCreateMany };
    prisma.client.agentCapabilityEntry = { createMany: capabilityCreateMany };

    // Prisma's array form: run the promises and settle them, so a rejected write
    // is handled here rather than becoming an unhandled rejection.
    (prisma.client.$transaction as Mock).mockImplementation(
      async (arg: unknown) =>
        Array.isArray(arg) ? Promise.all(arg) : (arg as () => Promise<unknown>)(),
    );

    testingModule = await Test.createTestingModule({
      providers: [
        PrismaAgentRepository,
        { provide: PrismaService, useValue: prisma },
        {
          provide: TRANSACTION_MANAGER,
          useValue: {
            run: vi.fn((fn: () => Promise<unknown>) => fn()),
            getClient: vi.fn(),
            isInTransaction: vi.fn(() => false),
          },
        },
      ],
    }).compile();

    repository = testingModule.get(PrismaAgentRepository);
  });

  afterEach(async () => {
    await testingModule.close();
    vi.clearAllMocks();
  });

  it('F3: tombstones the frozen agent id and answers its capabilities with the original slug', async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: 'original', slug: 'reusable' });
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const findUnique = vi.fn().mockResolvedValue({ id: 'original', slug: 'reusable~deleted-original', capabilities: [{ capability: 'nax' }] });
    prisma.client.agent = { findFirst, updateMany, findUnique };

    const result = await repository.softDeleteById('original');

    expect(findFirst).toHaveBeenCalledExactlyOnceWith({ where: { id: 'original', deletedAt: null } });
    expect(updateMany).toHaveBeenCalledTimes(1);
    const write = updateMany.mock.calls[0][0];
    // The write is conditional on the row still being live, so a concurrent delete cannot win twice.
    expect(write.where).toEqual({ id: 'original', deletedAt: null });
    expect(write.data.deletedAt).toBeInstanceOf(Date);
    expect(write.data.status).toBe('OFFLINE');
    expect(write.data.slug).toBe('reusable~deleted-original');
    expect(write.data.apiKeyHash).toMatch(/^deleted:[a-f0-9]{64}$/);
    expect(findUnique).toHaveBeenCalledExactlyOnceWith({ where: { id: 'original' }, include: { capabilities: true } });
    // `updateManyAndReturn` cannot `include`, so the row is re-read; the answer restores the slug.
    expect(result).toEqual({ id: 'original', slug: 'reusable', capabilities: [{ capability: 'nax' }] });
  });

  it('F3: answers null when the row is gone or already tombstoned, and propagates other DB errors', async () => {
    const updateMany = vi.fn();
    prisma.client.agent = { findFirst: vi.fn().mockResolvedValue(null), updateMany, findUnique: vi.fn() };
    expect(await repository.softDeleteById('gone')).toBeNull();
    expect(updateMany).not.toHaveBeenCalled();

    // The row was tombstoned between the read and the write: the conditional update matches nothing.
    prisma.client.agent = {
      findFirst: vi.fn().mockResolvedValue({ id: 'original', slug: 'reusable' }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      findUnique: vi.fn(),
    };
    expect(await repository.softDeleteById('original')).toBeNull();

    const failure = new Error('database down');
    prisma.client.agent = { findFirst: vi.fn().mockRejectedValue(failure), updateMany: vi.fn(), findUnique: vi.fn() };
    await expect(repository.softDeleteById('original')).rejects.toBe(failure);
  });

  it('locks the live agent row before reading it for capability replacement', async () => {
    const query = vi.fn().mockResolvedValue([{ id: 'a1' }]);
    const findUnique = vi.fn().mockResolvedValue({ id: 'a1' });
    prisma.client.$queryRaw = query;
    prisma.client.agent = { findUnique };

    expect(await repository.findByIdScalar('a1', { lock: true })).toEqual({ id: 'a1' });

    const [sql, id] = query.mock.calls[0];
    expect(sql.join('?')).toContain('FROM "Agent" WHERE "id" = ? AND "deletedAt" IS NULL FOR UPDATE');
    expect(id).toBe('a1');
    expect(query.mock.invocationCallOrder[0]).toBeLessThan(findUnique.mock.invocationCallOrder[0]);

    query.mockResolvedValue([]);
    findUnique.mockClear();
    expect(await repository.findByIdScalar('a1', { lock: true })).toBeNull();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('AC-10: issues one agentCapabilityEntry.createMany on the ambient client and no role write', async () => {
    await repository.createCapabilities('agent-1', ['nax', 'typescript']);

    expect(capabilityCreateMany).toHaveBeenCalledTimes(1);
    expect(capabilityCreateMany.mock.calls[0][0].data).toEqual([
      { agentId: 'agent-1', capability: 'nax' },
      { agentId: 'agent-1', capability: 'typescript' },
    ]);
    expect(roleCreateMany).not.toHaveBeenCalled();
  });

  it('never calls $transaction', async () => {
    await repository.createCapabilities('agent-1', ['typescript']);

    expect(prisma.client.$transaction).not.toHaveBeenCalled();
  });

  it('boundary: an empty capability list writes nothing and still avoids $transaction', async () => {
    await repository.createCapabilities('agent-1', []);

    expect(capabilityCreateMany).not.toHaveBeenCalled();
    expect(roleCreateMany).not.toHaveBeenCalled();
    expect(prisma.client.$transaction).not.toHaveBeenCalled();
  });

  it('boundary: a rejecting capability write surfaces instead of being swallowed', async () => {
    const failure = new Error('agentCapabilityEntry insert failed');
    capabilityCreateMany.mockRejectedValue(failure);

    await expect(repository.createCapabilities('agent-1', ['typescript'])).rejects.toBe(failure);

    expect(prisma.client.$transaction).not.toHaveBeenCalled();
  });
});

/**
 * Agent accounts US-002 — the shape of the batched project-access read. The database half (PROJECT
 * scope, a null `projectId`, soft-deleted projects, ordering) is
 * test/integration/agents/agent-project-access.integration.spec.ts; here the assertions are about what
 * a listing costs (two queries for the whole list, each capped) and about the truncation warning.
 */
describe('PrismaAgentRepository.findProjectAccess (US-002)', () => {
  let testingModule: TestingModule;
  let repository: PrismaAgentRepository;
  let prisma: MockPrismaService;
  let bindingFindMany: Mock;
  let projectFindMany: Mock;
  let warn: Mock;

  beforeEach(async () => {
    prisma = createMockPrismaService({ fn: vi.fn });
    bindingFindMany = vi.fn().mockResolvedValue([]);
    projectFindMany = vi.fn().mockResolvedValue([]);
    prisma.client.roleBinding = { findMany: bindingFindMany };
    prisma.client.project = { findMany: projectFindMany };
    // `test-setup.ts` no-ops Logger.prototype.warn for the whole run; assert on that same spy, cleared.
    warn = vi.spyOn(Logger.prototype, 'warn').mockClear();

    testingModule = await Test.createTestingModule({
      providers: [
        PrismaAgentRepository,
        { provide: PrismaService, useValue: prisma },
        {
          provide: TRANSACTION_MANAGER,
          useValue: { run: vi.fn((fn: () => Promise<unknown>) => fn()), getClient: vi.fn(), isInTransaction: vi.fn(() => false) },
        },
      ],
    }).compile();

    repository = testingModule.get(PrismaAgentRepository);
  });

  afterEach(async () => {
    await testingModule.close();
    vi.clearAllMocks();
  });

  it('reads the whole list with one binding query and one project query, both capped', async () => {
    bindingFindMany.mockResolvedValue([
      { principalId: 'a1', projectId: 'p1' },
      { principalId: 'a2', projectId: 'p1' },
    ]);
    projectFindMany.mockResolvedValue([{ id: 'p1', slug: 'web', name: 'Web' }]);

    await repository.findProjectAccess(['a1', 'a2']);

    expect(bindingFindMany).toHaveBeenCalledExactlyOnceWith({
      where: { principalType: 'AGENT', principalId: { in: ['a1', 'a2'] }, role: { scope: 'PROJECT' } },
      select: { principalId: true, projectId: true },
      take: AGENT_PROJECT_ACCESS_READ_CAP,
    });
    // One project with two bindings is read once, not once per agent.
    expect(projectFindMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: { in: ['p1'] }, deletedAt: null },
      select: { id: true, slug: true, name: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: AGENT_PROJECT_ACCESS_READ_CAP,
    });
    // Both agents share the project the two bindings name.
    expect(projectFindMany).toHaveBeenCalledTimes(1);
  });

  it('answers an entry for every listed agent, including one with no binding', async () => {
    bindingFindMany.mockResolvedValue([{ principalId: 'a1', projectId: 'p1' }]);
    projectFindMany.mockResolvedValue([{ id: 'p1', slug: 'web', name: 'Web' }]);

    const access = await repository.findProjectAccess(['a1', 'a2']);

    expect([...access.keys()]).toEqual(['a1', 'a2']);
    expect(access.get('a1')).toEqual({ projects: [{ id: 'p1', slug: 'web', name: 'Web' }], allProjects: false });
    expect(access.get('a2')).toEqual({ projects: [], allProjects: false });
  });

  it('gives each agent only its own projects, in the order the project query answered', async () => {
    bindingFindMany.mockResolvedValue([
      { principalId: 'a1', projectId: 'p2' },
      { principalId: 'a1', projectId: 'p1' },
      { principalId: 'a2', projectId: 'p2' },
    ]);
    // The query orders by name; the distribution must not reorder or leak rows across agents.
    projectFindMany.mockResolvedValue([
      { id: 'p1', slug: 'api', name: 'Api' },
      { id: 'p2', slug: 'web', name: 'Web' },
    ]);

    const access = await repository.findProjectAccess(['a1', 'a2', 'a3']);

    expect(access.get('a1')?.projects.map((project) => project.name)).toEqual(['Api', 'Web']);
    expect(access.get('a2')?.projects.map((project) => project.name)).toEqual(['Web']);
    expect(access.get('a3')).toEqual({ projects: [], allProjects: false });
  });

  it('skips the project query when no binding names a project', async () => {
    bindingFindMany.mockResolvedValue([{ principalId: 'a1', projectId: null }]);

    const access = await repository.findProjectAccess(['a1']);

    expect(access.get('a1')).toEqual({ projects: [], allProjects: true });
    expect(projectFindMany).not.toHaveBeenCalled();
  });

  it('an empty list answers an empty map without querying', async () => {
    const access = await repository.findProjectAccess([]);

    expect(access.size).toBe(0);
    expect(bindingFindMany).not.toHaveBeenCalled();
    expect(projectFindMany).not.toHaveBeenCalled();
  });

  it('warns once, naming the cap, when the binding read fills it', async () => {
    bindingFindMany.mockResolvedValue(
      Array.from({ length: AGENT_PROJECT_ACCESS_READ_CAP }, () => ({ principalId: 'a1', projectId: 'p1' })),
    );
    projectFindMany.mockResolvedValue([{ id: 'p1', slug: 'web', name: 'Web' }]);

    await repository.findProjectAccess(['a1']);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(String(AGENT_PROJECT_ACCESS_READ_CAP));
  });
});
