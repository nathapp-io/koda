/**
 * secret-store job variables: which `Secret` rows a job scope may receive, read from PostgreSQL.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/secrets/job-variable.reader.integration.spec.ts
 */
import type { PrismaService } from '@nathapp/nestjs-prisma';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import { resetDb } from '../../../helpers/reset-db';
import { createTestPrismaClient } from '../../../helpers/test-prisma';
import { canRunDbTests } from '../../../helpers/test-environment';
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { providerScopeLookupKey } from '../../../../src/fleet/provider-credentials/provider-credential.domain';
import { JobVariableReader } from '../../../../src/fleet/secrets/job-variable.reader';
import { PrismaSecretRepository } from '../../../../src/fleet/secrets/prisma-secret.repository';
import { DELIVERABLE_ROWS_MAX, type NewSecret } from '../../../../src/fleet/secrets/secret.domain';
import { InMemorySecretValueStore } from '../../../../src/fleet/secrets/store/test-helpers/in-memory-secret-value-store';
import { StaticSecretStoreRegistry } from '../../../../src/fleet/secrets/store/test-helpers/static-secret-store-registry';

const describeDb = canRunDbTests() ? describe : describe.skip;

describeDb('job variables of a scope (PG)', () => {
  let prisma: PrismaClient;
  let repository: PrismaSecretRepository;
  let reader: JobVariableReader;
  let store: InMemorySecretValueStore;
  let projectId: string;
  let otherProjectId: string;
  let repoId: string;
  let otherRepoId: string;
  let siblingRepoId: string;
  let sequence = 0;

  const createProject = async (suffix: string): Promise<string> => {
    const project = await prisma.project.create({
      data: { name: `Variables ${suffix}`, slug: `variables-${suffix}`, key: `V${suffix.toUpperCase()}` },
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
  const insert = async (name: string, overrides: Partial<NewSecret> = {}) => {
    sequence += 1;
    const row = await repository.insert({
      id: `variable-${sequence}`,
      scope: 'GLOBAL',
      name,
      level: 'LOW',
      deliveries: ['JOB_VARIABLE'],
      maskHosts: [],
      storeId: 'bao',
      storeKey: `low/variable-${sequence}/1`,
      createdById: 'user-1',
      ...overrides,
    });
    await store.put(row.storeKey, `value-of-${row.id}`);
    return row;
  };
  const seedEveryKind = async () => {
    await insert('GLOBAL_ONE');
    await insert('PROJECT_ONE', { scope: 'PROJECT', projectId });
    await insert('REPO_ONE', { scope: 'REPO', projectId, repoId });
    const disabled = await insert('DISABLED');
    await repository.patch(disabled.id, { disabledAt: new Date() });
    await insert('STANDARD_LEVEL', { level: 'STANDARD' });
    await insert('NO_DELIVERY', { deliveries: [] });
    await insert('OTHER_DELIVERY', { deliveries: ['CI_SECRET'] });
    await insert('SIBLING_REPO', { scope: 'REPO', projectId, repoId: siblingRepoId });
    await insert('OTHER_PROJECT', { scope: 'PROJECT', projectId: otherProjectId });
    await insert('OTHER_REPO', { scope: 'REPO', projectId: otherProjectId, repoId: otherRepoId });
  };
  const names = async (scope: { projectId: string; repoId: string | null }) =>
    (await repository.listDeliverable(scope)).map((row) => row.name);
  const softDelete = (id: string) => prisma.project.update({ where: { id }, data: { deletedAt: new Date() } });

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
    store = new InMemorySecretValueStore('bao');
    reader = new JobVariableReader(repository, new StaticSecretStoreRegistry([store], { LOW: 'bao' }));
    projectId = await createProject('one');
    otherProjectId = await createProject('two');
    repoId = await createRepo(projectId, 'app');
    siblingRepoId = await createRepo(projectId, 'sibling');
    otherRepoId = await createRepo(otherProjectId, 'other');
  });

  afterEach(async () => {
    await prisma?.secret.deleteMany();
    await prisma?.project.deleteMany();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('lists the enabled LOW job variables of the three scopes, ordered by name', async () => {
    await seedEveryKind();

    expect(await names({ projectId, repoId })).toEqual(['GLOBAL_ONE', 'PROJECT_ONE', 'REPO_ONE']);
    expect(await names({ projectId, repoId: null })).toEqual(['GLOBAL_ONE', 'PROJECT_ONE']);
  });

  const insertMasked = (name: string, overrides: Partial<NewSecret> = {}) =>
    insert(name, { level: 'STANDARD', deliveries: ['MASKED_VARIABLE'], maskHosts: ['api.example.com'], ...overrides });

  it('lists the enabled masked rows beside the LOW ones, and leaves them out of the variable names', async () => {
    await insert('LOW_ONE');
    await insertMasked('MASKED_ONE', { scope: 'REPO', projectId, repoId });
    const disabled = await insertMasked('MASKED_OFF');
    await repository.patch(disabled.id, { disabledAt: new Date() });
    const scope = { projectId, repoId };

    expect(await names(scope)).toEqual(['LOW_ONE', 'MASKED_ONE']);
    expect(await repository.listDeliverableNames([scope])).toEqual([{ scope, names: ['LOW_ONE'] }]);
  });

  it('does not count a scope holding only masked rows as having variables', async () => {
    await insertMasked('MASKED_ONE', { scope: 'REPO', projectId, repoId });

    expect(await reader.hasAny([{ projectId, repoId }])).toEqual(new Set());
  });

  it('answers whole rows, as findById does', async () => {
    const row = await insert('API_KEY', { scope: 'REPO', projectId, repoId });

    expect(await repository.listDeliverable({ projectId, repoId })).toEqual([await repository.findById(row.id)]);
  });

  it('lists nothing, GLOBAL rows included, for a soft-deleted or unknown project', async () => {
    await seedEveryKind();
    await softDelete(projectId);

    expect(await names({ projectId, repoId })).toEqual([]);
    expect(await names({ projectId: 'missing', repoId: null })).toEqual([]);
    expect(await names({ projectId: otherProjectId, repoId: null })).toEqual(['GLOBAL_ONE', 'OTHER_PROJECT']);
  });

  it('reads no more rows than its bound, in name order', async () => {
    await prisma.secret.createMany({
      data: Array.from({ length: DELIVERABLE_ROWS_MAX + 5 }, (_, index) => ({
        scope: 'GLOBAL',
        scopeKey: 'global',
        name: `V${String(index).padStart(4, '0')}`,
        level: 'LOW',
        deliveries: ['JOB_VARIABLE'],
        storeId: 'bao',
        storeKey: `low/many-${index}/1`,
        createdById: 'user-1',
        updatedById: 'user-1',
      })),
    });

    const listed = await names({ projectId, repoId: null });

    expect(listed).toHaveLength(DELIVERABLE_ROWS_MAX);
    expect(listed[0]).toBe('V0000');
  });

  it('lists the deliverable names of many scopes, leaving out a soft-deleted project', async () => {
    await seedEveryKind();
    await softDelete(otherProjectId);
    const scopes = [
      { projectId, repoId },
      { projectId, repoId: null },
      { projectId, repoId: siblingRepoId },
      { projectId: otherProjectId, repoId: otherRepoId },
    ];

    const listed = await repository.listDeliverableNames(scopes);

    expect(listed).toEqual([
      { scope: scopes[0], names: ['GLOBAL_ONE', 'PROJECT_ONE', 'REPO_ONE'] },
      { scope: scopes[1], names: ['GLOBAL_ONE', 'PROJECT_ONE'] },
      { scope: scopes[2], names: ['GLOBAL_ONE', 'PROJECT_ONE', 'SIBLING_REPO'] },
    ]);
  });

  it('answers hasAny only for the scopes holding a deliverable variable', async () => {
    await insert('REPO_ONE', { scope: 'REPO', projectId, repoId });
    await insert('NOT_DELIVERED', { scope: 'PROJECT', projectId: otherProjectId, level: 'STANDARD' });
    await insert('PATH', { scope: 'REPO', projectId, repoId: siblingRepoId });
    const scopes = [
      { projectId, repoId },
      { projectId, repoId: null },
      { projectId, repoId: siblingRepoId },
      { projectId: otherProjectId, repoId: otherRepoId },
    ];

    expect(await reader.hasAny(scopes)).toEqual(new Set([providerScopeLookupKey(scopes[0])]));
    expect(await reader.hasAny([])).toEqual(new Set());
  });

  it('resolves the values of the scope by precedence', async () => {
    await insert('SHARED');
    const project = await insert('SHARED', { scope: 'PROJECT', projectId });
    const own = await insert('OWN', { scope: 'REPO', projectId, repoId });

    expect(await reader.resolve({ projectId, repoId })).toEqual({
      ok: true,
      variables: [
        { secretId: own.id, name: 'OWN', version: 1, scope: 'REPO', value: `value-of-${own.id}` },
        { secretId: project.id, name: 'SHARED', version: 1, scope: 'PROJECT', value: `value-of-${project.id}` },
      ],
      masked: [],
    });
  });
});
