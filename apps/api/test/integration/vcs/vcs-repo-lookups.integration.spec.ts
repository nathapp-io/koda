import { randomUUID } from 'node:crypto';
import { PrismaService, PrismaTransactionManager } from '@nathapp/nestjs-prisma';
import type { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { PrismaVcsRepository } from '../../../src/vcs/prisma-vcs.repository';
import { seedVcsConnection } from '../../helpers/seed-vcs-connection';
import { canRunDbTests } from '../../helpers/test-environment';
import { createTestPrismaClient } from '../../helpers/test-prisma';

const describeDb = canRunDbTests() ? describe : describe.skip;

describeDb('VCS repo lookups', () => {
  let db: PrismaClient;
  let tx: PrismaTransactionManager;
  let projectId: string;
  const projectIds: string[] = [];
  /**
   * `FleetRepo` is unique on `(provider, host, owner, name)` across the whole database, and every DB spec in
   * a batch shares one database: another file's fixture already holds `github/acme/app` (the `web` project
   * the HTTP worlds seed). Each repository here therefore gets its own name, so these lookups never collide
   * with a row another file left behind.
   */
  const repoNameToken = randomUUID().slice(0, 8);
  let repoSequence = 0;
  const repo = () => new PrismaVcsRepository(tx, {
    get client() { return tx.getClient<PrismaClient>() ?? db; },
  } as PrismaService<PrismaClient>);
  const newProject = async () => {
    const project = await db.project.create({ data: { name: 'VCS lookup', slug: randomUUID(), key: randomUUID() } });
    projectIds.push(project.id);
    return project;
  };
  const fleetRepo = (data: Partial<Prisma.FleetRepoUncheckedCreateInput> = {}) => db.fleetRepo.create({ data: {
    projectId, provider: 'github', owner: 'acme', name: `app-${repoNameToken}-${++repoSequence}`, defaultBranch: 'main', createdById: 'fixture', ...data,
  } });
  const connection = (data: Partial<Prisma.VcsConnectionUncheckedCreateInput> = {}) => seedVcsConnection(db, {
    projectId, provider: 'github', repoOwner: 'acme', repoName: 'app', encryptedToken: 'pat',
    syncMode: 'polling', allowedAuthors: '[]', pollingIntervalMs: 60000, webhookSecret: null, isActive: true, ...data,
  });

  beforeAll(() => { db = createTestPrismaClient(); tx = new PrismaTransactionManager(db); });
  beforeEach(async () => { projectId = (await newProject()).id; });
  afterEach(async () => { await db.project.deleteMany({ where: { id: { in: projectIds.splice(0) } } }); });
  afterAll(async () => { await db.$disconnect(); });

  it('AC-1: returns the repo-bound connection with complete FleetRepo metadata and bigint installation id', async () => {
    const fleet = await fleetRepo({ githubInstallationId: 9876543210123n, host: 'https://github.com' });
    const conn = await connection({ fleetRepoId: fleet.id, encryptedToken: null });
    expect(await repo().findVcsConnectionByRepoId(fleet.id)).toMatchObject({
      id: conn.id, fleetRepo: { id: fleet.id, provider: 'github', owner: 'acme', name: fleet.name, host: 'https://github.com', githubInstallationId: 9876543210123n },
    });
  });

  it('AC-2: answers null when the repo has no connection', async () => {
    const fleet = await fleetRepo();
    expect(await repo().findVcsConnectionByRepoId(fleet.id)).toBeNull();
  });

  it('AC-3: supports a repo connection lookup under a caller-owned transaction lock', async () => {
    const fleet = await fleetRepo();
    const conn = await connection({ fleetRepoId: fleet.id, encryptedToken: null });
    await tx.run(async () => expect(await repo().findVcsConnectionByRepoId(fleet.id, { lock: true })).toMatchObject({ id: conn.id, fleetRepoId: fleet.id }));
  });

  it('AC-4: compares GitHub repo identity case-insensitively', async () => {
    await connection({ repoOwner: 'acme', repoName: 'app' });
    expect(await repo().findVcsConnectionForRepo(projectId, 'ACME', 'APP')).toMatchObject({ provider: 'github' });
  });

  it('AC-5: compares GitLab repo identity exactly', async () => {
    await connection({ provider: 'gitlab', repoOwner: 'group', repoName: 'app' });
    expect(await repo().findVcsConnectionForRepo(projectId, 'Group', 'App')).toBeNull();
  });

  it('AC-6: prefers repo-bound identity over a matching legacy connection', async () => {
    const legacy = await connection();
    const fleet = await fleetRepo();
    const bound = await connection({ fleetRepoId: fleet.id, encryptedToken: null });
    expect(legacy.id).not.toBe(bound.id);
    expect(await repo().findVcsConnectionForRepo(projectId, 'acme', 'app')).toMatchObject({ id: bound.id, fleetRepoId: fleet.id });
  });

  it('AC-7: lists all project connections ordered by createdAt then id', async () => {
    const later = await connection({ createdAt: new Date('2026-02-01T00:00:00Z') });
    const fleet = await fleetRepo();
    const earlier = await connection({ fleetRepoId: fleet.id, encryptedToken: null, createdAt: new Date('2026-01-01T00:00:00Z') });
    expect((await repo().findVcsConnectionsByProjectId(projectId)).map((row) => row.id)).toEqual([earlier.id, later.id]);
  });

  it('AC-8: returns no connections for a soft-deleted project', async () => {
    await connection();
    await db.project.update({ where: { id: projectId }, data: { deletedAt: new Date() } });
    expect(await repo().findVcsConnectionsByProjectId(projectId)).toEqual([]);
  });

  it('AC-9: resolves a repo only within its project', async () => {
    const fleet = await fleetRepo({ githubInstallationId: 123n, host: 'https://github.com' });
    expect(await repo().findProjectRepo(projectId, fleet.id)).toEqual({ id: fleet.id, provider: 'github', owner: 'acme', name: fleet.name, host: 'https://github.com', githubInstallationId: 123n });
  });

  it('AC-10: returns null when the repo belongs to a different project', async () => {
    const fleet = await fleetRepo({ projectId: (await newProject()).id });
    expect(await repo().findProjectRepo(projectId, fleet.id)).toBeNull();
  });

  it('AC-11: returns only the latest sync log for each requested connection', async () => {
    const a = await connection();
    const otherRepo = await fleetRepo();
    const b = await connection({ fleetRepoId: otherRepo.id, encryptedToken: null });
    const start = (vcsConnectionId: string, date: string) => db.vcsSyncLog.create({ data: {
      vcsConnectionId, syncType: 'polling', issuesSynced: 0, issuesSkipped: 0, startedAt: new Date(date), completedAt: new Date(date),
    } });
    await start(a.id, '2026-01-01T00:00:00Z');
    const latestA = await start(a.id, '2026-01-03T00:00:00Z');
    const latestB = await start(b.id, '2026-01-02T00:00:00Z');
    expect(await repo().findLatestSyncLogs([a.id, b.id])).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: latestA.id, vcsConnectionId: a.id }),
      expect.objectContaining({ id: latestB.id, vcsConnectionId: b.id }),
    ]));
    expect(await repo().findLatestSyncLogs([a.id, b.id])).toHaveLength(2);
  });

  it('AC-12: does not delete another project connection', async () => {
    const conn = await connection();
    expect(await repo().deleteVcsConnectionById(conn.id, randomUUID())).toBe(false);
    expect(await db.vcsConnection.findUnique({ where: { id: conn.id } })).not.toBeNull();
  });

  it('AC-13: project update remains legacy-only', async () => {
    const fleet = await fleetRepo();
    const bound = await connection({ fleetRepoId: fleet.id, encryptedToken: null });
    const legacy = await connection();
    await expect(repo().updateVcsConnection(projectId, { syncMode: 'off' })).resolves.toMatchObject({ id: legacy.id, syncMode: 'off' });
    expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: bound.id } })).toMatchObject({ syncMode: 'polling' });
    expect(await repo().findVcsConnectionByRepoId(fleet.id)).toMatchObject({ id: bound.id, syncMode: 'polling' });
  });
});
