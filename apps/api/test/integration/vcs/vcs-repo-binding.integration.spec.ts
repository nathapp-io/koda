import { randomUUID } from 'node:crypto';
import { PrismaService, PrismaTransactionManager } from '@nathapp/nestjs-prisma';
import { resetDb } from '../../helpers/reset-db';
import { seedVcsConnection } from '../../helpers/seed-vcs-connection';
import type { PrismaClient, Prisma } from '../../../src/generated/prisma/client';
import { PrismaVcsRepository } from '../../../src/vcs/prisma-vcs.repository';
import { PrismaCodeIntelRepository } from '../../../src/code-intel/prisma-code-intel.repository';
import { canRunDbTests } from '../../helpers/test-environment';
import { createTestPrismaClient } from '../../helpers/test-prisma';
import { applyMigration, scratchSchemaBefore, migrationStatements } from '../../helpers/migration-schema';

const migration = '20270111090000_vcs_connection_repo_binding';
const describeDb = canRunDbTests() ? describe : describe.skip;

// Other specs leave a github `acme/app` repo in the shared test database, and repo identity is unique there.
const OWNER = `binding-${randomUUID()}`;
/** The same owner as an import stores it: GitHub identity ignores case. */
const IMPORTED_OWNER = OWNER.toUpperCase();

describeDb('VCS repo binding', () => {
  let db: PrismaClient;
  let project: { id: string; slug: string };
  const projects: string[] = [];
  let tx: PrismaTransactionManager;
  const repo = () => new PrismaVcsRepository(tx, {
    get client() { return tx.getClient<PrismaClient>() ?? db; },
  } as PrismaService<PrismaClient>);
  const codeIntel = () => new PrismaCodeIntelRepository({ client: db } as PrismaService<PrismaClient>);
  const newProject = async () => {
    const p = await db.project.create({ data: { name: 'Binding', slug: randomUUID(), key: randomUUID() } });
    projects.push(p.id);
    return p;
  };
  const fleet = (data: Partial<Prisma.FleetRepoUncheckedCreateInput> = {}) => db.fleetRepo.create({ data: {
    projectId: project.id, provider: 'github', owner: OWNER, name: 'app', defaultBranch: 'main', createdById: 'fixture', ...data,
  } });
  const connection = (data: Partial<Prisma.VcsConnectionUncheckedCreateInput> = {}) => seedVcsConnection(db, {
    projectId: project.id, provider: 'github', repoOwner: IMPORTED_OWNER, repoName: 'App', encryptedToken: 'pat',
    webhookSecret: 'secret', syncMode: 'webhook', ...data,
  });
  const bind = async () => {
    const { VCS_REPO_BINDING_SQL } = await import('../../../src/vcs/vcs-repo-binding.sql');
    await db.$executeRawUnsafe(VCS_REPO_BINDING_SQL);
  };
  const bound = async () => {
    const r = await fleet();
    const c = await connection();
    await bind();
    return { r, c: await db.vcsConnection.findUniqueOrThrow({ where: { id: c.id } }) };
  };

  beforeAll(async () => {
    // The binding statement covers every connection in the database, the ones other specs left included.
    await resetDb();
    db = createTestPrismaClient();
    tx = new PrismaTransactionManager(db);
  });
  beforeEach(async () => { project = await newProject(); });
  afterEach(async () => {
    await db.project.deleteMany({ where: { id: { in: projects.splice(0) } } });
  });
  afterAll(async () => { await db.$disconnect(); });

  it('AC-1: binds GitHub identity case-insensitively in the same project', async () => {
    const { r, c } = await bound();
    expect(c.fleetRepoId).toBe(r.id);
  });
  it('AC-2: clears the bound PAT', async () => {
    expect((await bound()).c.encryptedToken).toBeNull();
  });
  it('AC-3: clears the bound webhook secret', async () => {
    expect((await bound()).c.webhookSecret).toBeNull();
  });
  it('AC-4: preserves imported identity casing', async () => {
    const { c } = await bound();
    expect(c.repoOwner).toBe(IMPORTED_OWNER);
    expect(c.repoName).toBe('App');
  });
  it('AC-5: switches bound webhooks to polling', async () => {
    expect((await bound()).c.syncMode).toBe('polling');
  });
  it('AC-6: does not case-fold GitLab identity', async () => {
    await fleet({ provider: 'gitlab', owner: 'group' });
    const c = await connection({ provider: 'gitlab', repoOwner: 'Group' });
    await bind();
    expect(await db.vcsConnection.findUnique({ where: { id: c.id } })).toEqual(c);
  });
  it('AC-7: never binds across projects', async () => {
    await fleet({ projectId: (await newProject()).id });
    const c = await connection();
    await bind();
    expect(await db.vcsConnection.findUnique({ where: { id: c.id } })).toEqual(c);
  });
  it('AC-8: picks the oldest matching repo', async () => {
    await fleet({ owner: IMPORTED_OWNER, name: 'App', createdAt: new Date('2026-02-01') });
    const oldest = await fleet({ createdAt: new Date('2026-01-01') });
    const c = await connection();
    await bind();
    expect((await db.vcsConnection.findUniqueOrThrow({ where: { id: c.id } })).fleetRepoId).toBe(oldest.id);
  });
  it('AC-9: applies the committed migration to the preceding schema', async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DB-mode setup must provide DATABASE_URL');
    const scratch = await scratchSchemaBefore(url, `vcs_binding_${randomUUID().replaceAll('-', '')}`, migration);
    try {
      await scratch.db.$executeRaw`INSERT INTO "Project" ("id", "name", "slug", "key", "updatedAt") VALUES ('p', 'p', 'p', 'P', NOW())`;
      await scratch.db.$executeRaw`INSERT INTO "FleetRepo" ("id", "projectId", "provider", "owner", "name", "defaultBranch", "createdById") VALUES ('r', 'p', 'github', 'acme', 'app', 'main', 'fixture')`;
      await scratch.db.$executeRaw`INSERT INTO "VcsConnection" ("id", "projectId", "provider", "repoOwner", "repoName", "encryptedToken", "updatedAt") VALUES ('c', 'p', 'github', 'ACME', 'App', 'pat', NOW())`;
      await applyMigration(scratch.db, migration);
      const rows = await scratch.db.$queryRaw<Array<{ fleetRepoId: string }>>`SELECT "fleetRepoId" FROM "VcsConnection" WHERE "id" = 'c'`;
      expect(rows).toEqual([{ fleetRepoId: 'r' }]);
      const { VCS_REPO_BINDING_SQL } = await import('../../../src/vcs/vcs-repo-binding.sql');
      expect(VCS_REPO_BINDING_SQL).not.toContain(';');
      expect(migrationStatements(migration)).toContain(VCS_REPO_BINDING_SQL);
    } finally { await scratch.drop(); }
  });
  it('AC-10: enforces one legacy record through the partial index', async () => {
    await connection();
    await expect(connection()).rejects.toMatchObject({ code: 'P2002' });
    const indexes = await db.$queryRaw<Array<{ indexdef: string }>>`SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'VcsConnection_legacy_project_key'`;
    expect(indexes[0]?.indexdef).toContain('WHERE ("fleetRepoId" IS NULL)');
  });
  it('AC-11: accepts two repo-bound records alongside one legacy record', async () => {
    await connection();
    for (const name of ['one', 'two']) {
      const r = await fleet({ name });
      await connection({ fleetRepoId: r.id, encryptedToken: null });
    }
    expect(await db.vcsConnection.count({ where: { projectId: project.id } })).toBe(3);
  });
  it('AC-12: cascades repo deletion to its connection', async () => {
    const r = await fleet();
    const c = await connection({ fleetRepoId: r.id });
    await db.fleetRepo.delete({ where: { id: r.id } });
    expect(await db.vcsConnection.findUnique({ where: { id: c.id } })).toBeNull();
  });
  const both = async () => {
    const r = await fleet();
    await connection({ fleetRepoId: r.id, createdAt: new Date('2026-01-01') });
    const legacy = await connection({ createdAt: new Date('2026-02-01') });
    return { r, legacy };
  };
  it('AC-13: project id lookup returns only legacy', async () => {
    const { legacy } = await both();
    expect(await repo().findVcsConnectionByProjectId(project.id)).toMatchObject({ id: legacy.id, fleetRepoId: null, fleetRepo: null });
  });
  it('AC-14: project slug lookup returns only legacy', async () => {
    const { legacy } = await both();
    expect(await repo().findVcsConnectionByProjectSlug(project.slug)).toMatchObject({ id: legacy.id, fleetRepoId: null, fleetRepo: null });
  });
  it('AC-15: code-intel ignores repo-bound records', async () => {
    const r = await fleet();
    await connection({ fleetRepoId: r.id });
    expect(await codeIntel().findVcsConnectionByProjectId(project.id)).toBeNull();
  });

  it('breaks equal-date ties by id, folds provider case, and preserves non-webhook modes', async () => {
    const createdAt = new Date('2026-01-01');
    await fleet({ id: 'binding-z', createdAt });
    await fleet({ id: 'binding-a', owner: IMPORTED_OWNER, createdAt });
    const c = await connection({ provider: 'GitHub', syncMode: 'off' });
    await bind();
    expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({
      fleetRepoId: 'binding-a', syncMode: 'off', repoOwner: IMPORTED_OWNER, repoName: 'App',
    });
  });
  it('binds exact GitLab identity regardless of host and keeps unmatched providers unchanged', async () => {
    const r = await fleet({ provider: 'GitLab', owner: 'Group', name: 'App', host: 'https://self-hosted.example' });
    const c = await connection({ provider: 'gitlab', repoOwner: 'Group', syncMode: 'polling' });
    const other = await connection({ projectId: (await newProject()).id, provider: 'bitbucket' });
    await bind();
    expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ fleetRepoId: r.id, syncMode: 'polling' });
    expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: other.id } })).toEqual(other);
  });
  it('fills only the bound repo domain on create, by-id, polling and by-id update reads', async () => {
    const r = await fleet({ githubInstallationId: 42n });
    const c = await repo().createVcsConnection({
      projectId: project.id, fleetRepoId: r.id, provider: 'github', repoOwner: IMPORTED_OWNER, repoName: 'App',
      encryptedToken: null, syncMode: 'polling', allowedAuthors: '[]', pollingIntervalMs: 60000, webhookSecret: null, isActive: true,
    });
    const expected = { id: r.id, provider: r.provider, owner: r.owner, name: r.name, host: r.host, githubInstallationId: 42n };
    expect(c.fleetRepo).toEqual(expected);
    expect((await repo().findVcsConnectionById(c.id))?.fleetRepo).toEqual(expected);
    expect((await repo().findPollingConnections()).find((row) => row.id === c.id)?.fleetRepo).toEqual(expected);
    expect((await repo().updateVcsConnectionById(c.id, project.id, { syncMode: 'off' }))?.fleetRepo).toEqual(expected);
    await expect(connection({ fleetRepoId: r.id })).rejects.toMatchObject({ code: 'P2002' });
  });
  it('legacy update, delete and locking never target an earlier repo-bound record', async () => {
    const { r, legacy } = await both();
    await expect(repo().findVcsConnectionByProjectId(project.id, { lock: true })).rejects.toThrow('active transaction');
    await tx.run(async () => {
      expect(await repo().findVcsConnectionByProjectId(project.id, { lock: true })).toMatchObject({ id: legacy.id, fleetRepo: null });
      expect(await repo().updateVcsConnection(project.id, { syncMode: 'off' })).toMatchObject({ id: legacy.id, syncMode: 'off', fleetRepo: null });
    });
    expect(await db.vcsConnection.findUniqueOrThrow({ where: { fleetRepoId: r.id } })).toMatchObject({ syncMode: 'webhook' });
    await repo().deleteVcsConnection(project.id);
    expect(await repo().findVcsConnectionByProjectId(project.id)).toBeNull();
    expect(await repo().findVcsConnectionByProjectSlug(project.slug)).toBeNull();
    expect(await db.vcsConnection.count({ where: { fleetRepoId: r.id } })).toBe(1);
    await tx.run(async () => {
      expect(await repo().findVcsConnectionByProjectId(project.id, { lock: true })).toBeNull();
    });
    await expect(repo().updateVcsConnection(project.id, { syncMode: 'off' })).rejects.toMatchObject({ prefix: 'vcs' });
  });
});
