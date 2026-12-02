import { canRunDbTests } from '../../helpers/test-environment';
/**
 * US-005 — `PrismaCodeIntelRepository.indexStatus`: the AST symbol index a project holds, per repo
 * (R3-42). The repository answers the counts and the latest row of every repo; the ordering rule
 * (`lastIndexedAt` descending) and the `updatedAt` tie-break (`id` descending) are the contract the
 * Code Intel empty state relies on.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/code-intel/index-status.integration.spec.ts
 */
import { PrismaService } from '@nathapp/nestjs-prisma';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { PrismaCodeIntelRepository } from '../../../src/code-intel/prisma-code-intel.repository';
import { createPgAdapter } from '../../../src/prisma/pg-adapter';
import { resetDb } from '../../helpers/reset-db';

const DATABASE_URL = process.env.DATABASE_URL;
// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const at = (hour: number): Date => new Date(`2026-12-01T${String(hour).padStart(2, '0')}:00:00.000Z`);

describeIntegration('PrismaCodeIntelRepository.indexStatus (US-005)', () => {
  vi.setConfig({ testTimeout: 20000 });
  let prismaService: PrismaService<PrismaClient>;
  let prisma: PrismaClient;
  let repo: PrismaCodeIntelRepository;
  let projectId: string;
  let emptyProjectId: string;

  /**
   * One symbol row. `updatedAt` is written by a second statement: the column is `@updatedAt`, so the
   * spec must set the timestamps it asserts instead of racing the clock.
   */
  const seed = async (target: string, repoId: string, name: string, commitHash: string, updatedAt: Date) => {
    const id = `${target}:${repoId}:src/${name}.ts::${name}`;
    await prisma.symbol.create({
      data: {
        id,
        symbolId: id,
        projectId: target,
        repoId,
        commitHash,
        name,
        kind: 'function',
        file: `src/${name}.ts`,
        startLine: 1,
        endLine: 2,
      },
    });
    await prisma.$executeRaw`UPDATE "Symbol" SET "updatedAt" = ${updatedAt} WHERE "id" = ${id}`;
  };

  beforeAll(async () => {
    if (!DATABASE_URL) return;
    await resetDb(DATABASE_URL);
    prismaService = new PrismaService({
      client: PrismaClient,
      clientOptions: { adapter: createPgAdapter(DATABASE_URL) },
    });
    await prismaService.onModuleInit();
    prisma = prismaService.client;
    repo = new PrismaCodeIntelRepository(prismaService);
    projectId = (await prisma.project.create({ data: { name: 'Intel', slug: 'intel', key: 'INT' } })).id;
    emptyProjectId = (await prisma.project.create({ data: { name: 'Empty', slug: 'empty', key: 'EMP' } })).id;

    // repo-a holds the two older symbols (latest 11:00), repo-z the one newer symbol (12:00): a read
    // ordered by repoId would answer repo-a first, so the order below is the timestamp order.
    await seed(projectId, 'repo-a', 'alpha', 'commit-a1', at(10));
    await seed(projectId, 'repo-a', 'beta', 'commit-a2', at(11));
    await seed(projectId, 'repo-z', 'gamma', 'commit-z1', at(12));
  });

  afterAll(async () => {
    if (prismaService) await prismaService.onModuleDestroy();
  });

  it('AC-1: answers the project total and one entry per repo with its own symbol count', async () => {
    const status = await repo.indexStatus(projectId);

    expect(status.symbolCount).toBe(3);
    const counts = Object.fromEntries(status.repos.map((entry) => [entry.repoId, entry.symbolCount]));
    expect(counts).toEqual({ 'repo-a': 2, 'repo-z': 1 });
    expect(status.repos).toHaveLength(2);
  });

  it('AC-2: a repo entry carries its latest symbol updatedAt and that symbol commitHash', async () => {
    const latest = await prisma.symbol.findFirstOrThrow({
      where: { projectId, repoId: 'repo-a', name: 'beta' },
    });

    const status = await repo.indexStatus(projectId);
    const entry = status.repos.find((candidate) => candidate.repoId === 'repo-a');

    expect(entry).toBeDefined();
    expect(new Date(entry?.lastIndexedAt as Date).getTime()).toBe(latest.updatedAt.getTime());
    expect(entry?.commitHash).toBe('commit-a2');
  });

  it('AC-3: orders the repo entries by lastIndexedAt descending', async () => {
    const status = await repo.indexStatus(projectId);

    expect(status.repos.map((entry) => entry.repoId)).toEqual(['repo-z', 'repo-a']);
    const times = status.repos.map((entry) => new Date(entry.lastIndexedAt as Date).getTime());
    expect(times).toEqual([...times].sort((left, right) => right - left));
  });

  it('breaks a tie on updatedAt by id descending', async () => {
    const tieProject = await prisma.project.create({ data: { name: 'Tie', slug: 'tie', key: 'TIE' } });
    await seed(tieProject.id, 'repo-t', 'aaa', 'commit-aaa', at(9));
    await seed(tieProject.id, 'repo-t', 'zzz', 'commit-zzz', at(9));

    const status = await repo.indexStatus(tieProject.id);

    expect(status.repos).toHaveLength(1);
    expect(status.repos[0].commitHash).toBe('commit-zzz');
    expect(status.repos[0].symbolCount).toBe(2);
  });

  it('answers an empty status for a project with no symbols', async () => {
    const status = await repo.indexStatus(emptyProjectId);

    expect(status).toEqual({ symbolCount: 0, repos: [] });
  });
});
