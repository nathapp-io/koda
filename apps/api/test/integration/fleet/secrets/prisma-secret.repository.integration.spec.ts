/**
 * secret-store-core: persistence of the `Secret` table. The row holds which store has the value and
 * under what key, never a value.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/secrets/prisma-secret.repository.integration.spec.ts
 */
import type { PrismaService } from '@nathapp/nestjs-prisma';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import { resetDb } from '../../../helpers/reset-db';
import { createTestPrismaClient } from '../../../helpers/test-prisma';
import { canRunDbTests } from '../../../helpers/test-environment';
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { PrismaSecretRepository } from '../../../../src/fleet/secrets/prisma-secret.repository';
import { SECRET_PAGE_SIZE_MAX, type NewSecret } from '../../../../src/fleet/secrets/secret.domain';

const describeDb = canRunDbTests() ? describe : describe.skip;

describeDb('secret repository (PG)', () => {
  let prisma: PrismaClient;
  let repository: PrismaSecretRepository;
  let projectId: string;
  let otherProjectId: string;
  let repoId: string;
  let otherRepoId: string;
  let sequence = 0;

  const createProject = async (suffix: string): Promise<string> => {
    const project = await prisma.project.create({
      data: { name: `Secrets ${suffix}`, slug: `secrets-${suffix}`, key: `S${suffix.toUpperCase()}` },
    });
    return project.id;
  };
  const createRepo = async (owningProjectId: string, name: string): Promise<string> => {
    const repo = await prisma.fleetRepo.create({
      data: {
        projectId: owningProjectId,
        provider: 'github',
        owner: 'example',
        name,
        defaultBranch: 'main',
        createdById: 'user-1',
      },
    });
    return repo.id;
  };
  const secret = (overrides: Partial<NewSecret> = {}): NewSecret => {
    sequence += 1;
    return {
      id: `secret-${sequence}`,
      scope: 'GLOBAL',
      name: 'DEPLOY_VALUE',
      level: 'STANDARD',
      deliveries: [],
      maskHosts: [],
      storeId: 'bao',
      storeKey: `key-${sequence}`,
      createdById: 'user-1',
      ...overrides,
    };
  };

  beforeAll(async () => {
    await resetDb();
    prisma = createTestPrismaClient();
    repository = new PrismaSecretRepository(
      {
        run: <T>(fn: () => Promise<T>) => fn(),
        getClient: () => prisma,
        isInTransaction: () => false,
      } as unknown as ITransactionManager,
      { client: prisma } as unknown as PrismaService<PrismaClient>,
    );
  }, 60000);

  beforeEach(async () => {
    projectId = await createProject('one');
    otherProjectId = await createProject('two');
    repoId = await createRepo(projectId, 'app');
    otherRepoId = await createRepo(otherProjectId, 'other');
  });

  afterEach(async () => {
    await prisma?.secret.deleteMany();
    await prisma?.project.deleteMany();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('inserts and reads back every column', async () => {
    const inserted = await repository.insert(
      secret({
        id: 'secret-columns',
        scope: 'REPO',
        projectId,
        repoId,
        level: 'LOW',
        deliveries: ['JOB_VARIABLE'],
        storeKey: 'opaque-key',
      }),
    );

    const expected = {
      id: 'secret-columns',
      scope: 'REPO',
      scopeKey: `repo:${repoId}`,
      projectId,
      repoId,
      name: 'DEPLOY_VALUE',
      level: 'LOW',
      deliveries: ['JOB_VARIABLE'],
      maskHosts: [],
      storeId: 'bao',
      storeKey: 'opaque-key',
      version: 1,
      createdById: 'user-1',
      updatedById: 'user-1',
      disabledAt: null,
      createdAt: expect.any(Date),
      updatedAt: expect.any(Date),
    };
    expect(inserted).toEqual(expected);
    expect(await repository.findById('secret-columns')).toEqual(expected);
    expect(await repository.lockById('secret-columns')).toEqual(expected);
  });

  it('answers null for a row that does not exist', async () => {
    expect(await repository.findById('missing')).toBeNull();
    expect(await repository.lockById('missing')).toBeNull();
    expect(await repository.patch('missing', { updatedById: 'user-2' })).toBeNull();
    expect(await repository.patch('missing', { scope: 'GLOBAL' })).toBeNull();
    expect(await repository.remove('missing')).toBe(false);
  });

  it('answers the project that owns a repo', async () => {
    expect(await repository.findRepoProject(repoId)).toBe(projectId);
    expect(await repository.findRepoProject('missing')).toBeNull();
  });

  it('reads a stored delivery list it does not understand as far as it can, without throwing', async () => {
    const row = await repository.insert(secret());

    await prisma.secret.update({
      where: { id: row.id },
      data: { deliveries: ['CI_SECRET', 'UNKNOWN', 7] },
    });
    expect((await repository.findById(row.id))?.deliveries).toEqual(['CI_SECRET']);

    await prisma.secret.update({ where: { id: row.id }, data: { deliveries: { kind: 'CI_SECRET' } } });
    expect((await repository.findById(row.id))?.deliveries).toEqual([]);
  });

  it('holds the mask hosts, changes them and leaves out what is not text', async () => {
    const row = await repository.insert(secret({ deliveries: ['MASKED_VARIABLE'], maskHosts: ['api.example.com'] }));
    expect((await repository.findById(row.id))?.maskHosts).toEqual(['api.example.com']);

    const patched = await repository.patch(row.id, { maskHosts: ['eu.example.com'] });
    expect(patched?.maskHosts).toEqual(['eu.example.com']);

    await prisma.secret.update({ where: { id: row.id }, data: { maskHosts: ['api.example.com', 7] } });
    expect((await repository.findById(row.id))?.maskHosts).toEqual(['api.example.com']);
    await prisma.secret.update({ where: { id: row.id }, data: { maskHosts: 'api.example.com' } });
    expect((await repository.findById(row.id))?.maskHosts).toEqual([]);
  });

  it('rejects a second GLOBAL secret with the same name with P2002', async () => {
    await repository.insert(secret());

    await expect(repository.insert(secret())).rejects.toMatchObject({ code: 'P2002' });
    expect(await prisma.secret.count()).toBe(1);
  });

  it('accepts the same name at GLOBAL and at a project', async () => {
    await repository.insert(secret());

    const scoped = await repository.insert(secret({ scope: 'PROJECT', projectId }));

    expect(scoped.scopeKey).toBe(`project:${projectId}`);
    expect(await prisma.secret.count({ where: { name: 'DEPLOY_VALUE' } })).toBe(2);
  });

  it('lists the PROJECT rows of a project and the REPO rows of its repos, ordered by name then id', async () => {
    await repository.insert(secret({ name: 'GLOBAL_ONE' }));
    await repository.insert(secret({ id: 'b', scope: 'REPO', projectId, repoId, name: 'SHARED' }));
    await repository.insert(secret({ id: 'a', scope: 'PROJECT', projectId, name: 'SHARED' }));
    await repository.insert(secret({ scope: 'PROJECT', projectId, name: 'ALPHA' }));
    await repository.insert(secret({ scope: 'PROJECT', projectId: otherProjectId, name: 'ELSEWHERE' }));
    await repository.insert(
      secret({ scope: 'REPO', projectId: otherProjectId, repoId: otherRepoId, name: 'ELSEWHERE' }),
    );

    const first = await repository.listForProject(projectId, { current: 1, size: 2 });
    const second = await repository.listForProject(projectId, { current: 2, size: 2 });

    expect(first).toMatchObject({ total: 3, current: 1, size: 2, hasNext: true, hasPrev: false });
    expect(first.records.map((record) => record.name)).toEqual(['ALPHA', 'SHARED']);
    expect(first.records[1]?.id).toBe('a');
    expect(second.records.map((record) => record.id)).toEqual(['b']);
  });

  it('lists only GLOBAL rows as global, ordered by name, within the page size cap', async () => {
    await repository.insert(secret({ name: 'ZULU' }));
    await repository.insert(secret({ name: 'ALPHA' }));
    await repository.insert(secret({ scope: 'PROJECT', projectId, name: 'SCOPED' }));

    const page = await repository.listGlobal({ current: 1, size: 10_000 });

    expect(page.size).toBe(SECRET_PAGE_SIZE_MAX);
    expect(page.total).toBe(2);
    expect(page.records.map((record) => record.name)).toEqual(['ALPHA', 'ZULU']);
  });

  it('patches the store location and version without moving the scope', async () => {
    const row = await repository.insert(secret({ scope: 'PROJECT', projectId }));
    const disabledAt = new Date('2026-01-02T03:04:05.000Z');

    const patched = await repository.patch(row.id, {
      storeId: 'bao-two',
      storeKey: 'next-key',
      version: 2,
      deliveries: ['CI_SECRET'],
      updatedById: 'user-2',
      disabledAt,
    });

    expect(patched).toMatchObject({
      scope: 'PROJECT',
      scopeKey: `project:${projectId}`,
      projectId,
      storeId: 'bao-two',
      storeKey: 'next-key',
      version: 2,
      deliveries: ['CI_SECRET'],
      updatedById: 'user-2',
      createdById: 'user-1',
      disabledAt,
    });
    expect((await repository.patch(row.id, { disabledAt: null }))?.disabledAt).toBeNull();
  });

  it('rewrites scopeKey and the scope columns when the scope changes', async () => {
    const row = await repository.insert(secret({ scope: 'PROJECT', projectId }));

    expect(await repository.patch(row.id, { scope: 'REPO', repoId })).toMatchObject({
      scope: 'REPO',
      scopeKey: `repo:${repoId}`,
      projectId,
      repoId,
    });
    expect(await repository.patch(row.id, { scope: 'PROJECT' })).toMatchObject({
      scopeKey: `project:${projectId}`,
      projectId,
      repoId: null,
    });
    expect(await repository.patch(row.id, { scope: 'GLOBAL' })).toMatchObject({
      scopeKey: 'global',
      projectId: null,
      repoId: null,
    });
  });

  it('rejects a scope change onto a name already taken there with P2002', async () => {
    await repository.insert(secret());
    const row = await repository.insert(secret({ scope: 'PROJECT', projectId }));

    await expect(repository.patch(row.id, { scope: 'GLOBAL' })).rejects.toMatchObject({ code: 'P2002' });
    expect((await repository.findById(row.id))?.scopeKey).toBe(`project:${projectId}`);
  });

  it('refuses to insert a row whose scope columns are incomplete', async () => {
    const repoMessage = 'a REPO secret requires projectId and repoId';
    await expect(repository.insert(secret({ scope: 'REPO', repoId }))).rejects.toThrow(repoMessage);
    await expect(repository.insert(secret({ scope: 'REPO', projectId }))).rejects.toThrow(repoMessage);
    await expect(repository.insert(secret({ scope: 'PROJECT' }))).rejects.toThrow(
      'a PROJECT secret requires projectId',
    );

    expect(await prisma.secret.count()).toBe(0);
  });

  it('refuses a patch that would leave the scope columns incomplete', async () => {
    const global = await repository.insert(secret());
    const repoRow = await repository.insert(secret({ scope: 'REPO', projectId, repoId, name: 'SCOPED' }));

    await expect(repository.patch(global.id, { scope: 'REPO', repoId })).rejects.toThrow(
      'a REPO secret requires projectId and repoId',
    );
    await expect(repository.patch(global.id, { scope: 'PROJECT' })).rejects.toThrow(
      'a PROJECT secret requires projectId',
    );
    await expect(repository.patch(repoRow.id, { repoId: null })).rejects.toThrow(
      'a REPO secret requires projectId and repoId',
    );

    expect((await repository.findById(global.id))?.scope).toBe('GLOBAL');
    expect((await repository.findById(repoRow.id))?.repoId).toBe(repoId);
  });

  it('lists where the values of a repo are, and nothing of another scope', async () => {
    await repository.insert(secret());
    await repository.insert(secret({ scope: 'PROJECT', projectId }));
    await repository.insert(secret({ id: 'of-repo', scope: 'REPO', projectId, repoId, storeKey: 'repo-key' }));

    expect(await repository.listValueRefsOfRepoForUpdate(repoId)).toEqual([
      { secretId: 'of-repo', storeId: 'bao', storeKey: 'repo-key' },
    ]);
    expect(await repository.listValueRefsOfRepoForUpdate(otherRepoId)).toEqual([]);
  });

  it('counts the rows of a level that are not on the bound store', async () => {
    await repository.insert(secret({ name: 'A', storeId: 'bao' }));
    await repository.insert(secret({ name: 'B', storeId: 'old' }));
    await repository.insert(secret({ name: 'C', storeId: 'older' }));
    await repository.insert(secret({ name: 'D', storeId: 'old', level: 'LOW' }));

    expect(await repository.countOffBoundStore('STANDARD', 'bao')).toBe(2);
    expect(await repository.countOffBoundStore('LOW', 'old')).toBe(0);
  });

  it('removes one row', async () => {
    const row = await repository.insert(secret());

    expect(await repository.remove(row.id)).toBe(true);
    expect(await repository.findById(row.id)).toBeNull();
  });

  it('cascades from a deleted repo and a deleted project', async () => {
    await repository.insert(secret());
    await repository.insert(secret({ scope: 'PROJECT', projectId }));
    const repoRow = await repository.insert(secret({ scope: 'REPO', projectId, repoId }));

    await prisma.fleetRepo.delete({ where: { id: repoId } });
    expect(await repository.findById(repoRow.id)).toBeNull();
    expect(await prisma.secret.count()).toBe(2);

    await prisma.project.delete({ where: { id: projectId } });
    expect((await prisma.secret.findMany()).map((row) => row.scope)).toEqual(['GLOBAL']);
  });
});
