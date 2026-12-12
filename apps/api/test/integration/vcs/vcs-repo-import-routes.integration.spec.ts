import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { grantKeys, seedWaitPolicy } from '../../../src/approvals/test-helpers/approval-fixtures';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { VCS_CFG, type IVcsConfig } from '../../../src/config/vcs.config';
import type { RepoImportDto } from '../../../src/vcs/dto/repo-import.dto';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { seedVcsConnection } from '../../helpers/seed-vcs-connection';
import { canRunDbTests } from '../../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface Pending { id: string; permissionKey: string; projectId: string }

/**
 * US-006: the per-repo issue-import list and create routes.
 *
 * Every case works on a project and a GitHub repo it creates for itself, so a record one case creates
 * never collides with another's (`VcsConnection.fleetRepoId` is unique).
 */
describeIntegration('per-repo issue import routes', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  /**
   * The human member of each case's project, holding project.read, vcs.connection.read and
   * vcs.connection.create. A direct human satisfies every approval mode, so its create executes
   * (`vcs.connection.create` is high risk: an agent waits for approval by default).
   */
  let human: string;
  /** An agent holding the same three keys — the caller a policy makes wait. */
  let member: { id: string; apiKey: string };
  /** An agent holding project.read and vcs.connection.read only. */
  let reader: { id: string; apiKey: string };
  let project: { id: string; slug: string };
  let repoId: string;
  let sequence = 0;

  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const root = () => auth(world.tokens.root);
  const base = () => `/api/projects/${project.slug}/vcs/repo-imports`;
  const list = (token = human) => request(server()).get(base()).set(auth(token));
  const create = (body: Record<string, unknown> = {}, id = repoId, token = human) =>
    request(server()).post(`${base()}/${id}`).set(auth(token)).send(body);
  const defaultPollingIntervalMs = () => app.get<IVcsConfig>(VCS_CFG).defaultPollingIntervalMs;
  const records = () => db.vcsConnection.findMany({ where: { projectId: project.id, fleetRepoId: { not: null } } });

  const boundRecord = (fleetRepoId: string, over: Record<string, unknown> = {}) => seedVcsConnection(db, {
    projectId: project.id, provider: 'github', repoOwner: 'acme', repoName: 'app', encryptedToken: null,
    fleetRepoId, syncMode: 'polling', allowedAuthors: '[]', pollingIntervalMs: 60000, webhookSecret: null,
    isActive: true, ...over,
  });
  const legacyRecord = (over: Record<string, unknown> = {}) => seedVcsConnection(db, {
    projectId: project.id, provider: 'github', repoOwner: 'acme', repoName: 'legacy', encryptedToken: 'pat',
    syncMode: 'polling', allowedAuthors: '[]', pollingIntervalMs: 60000, webhookSecret: null, isActive: true, ...over,
  });
  const secondRepo = async (name: string) => db.fleetRepo.create({
    data: {
      projectId: project.id, provider: 'github', owner: 'acme', name: `${name}-${sequence}`, defaultBranch: 'main',
      githubInstallationId: 77n, createdById: world.ids.root,
    },
  });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    human = world.tokens.dev;
    member = await seedFleetHttpAgent(server(), world.tokens.root);
    reader = await seedFleetHttpAgent(server(), world.tokens.root);
  }, 60000);
  beforeEach(async () => {
    resetThrottle(app);
    sequence++;
    project = data(await request(server()).post('/api/projects').set(root())
      .send({ slug: `repo-import-${sequence}`, key: `RI${String.fromCharCode(64 + sequence)}`, name: 'Repo import' })
      .expect(201));
    repoId = (await db.fleetRepo.create({
      data: {
        projectId: project.id, provider: 'github', owner: 'acme', name: `app-${sequence}`, defaultBranch: 'main',
        githubInstallationId: 77n, createdById: world.ids.root,
      },
    })).id;
    await grantKeys(db, { type: 'USER', id: world.ids.dev }, ['project.read', 'vcs.connection.read', 'vcs.connection.create'], project.id);
    await grantKeys(db, { type: 'AGENT', id: member.id }, ['project.read', 'vcs.connection.read', 'vcs.connection.create'], project.id);
    await grantKeys(db, { type: 'AGENT', id: reader.id }, ['project.read', 'vcs.connection.read'], project.id);
    await app.get(PermissionCache).invalidate();
  });
  afterAll(async () => { await app?.close(); });

  it('AC-1: answers exactly the ids of the project\'s repo-bound records', async () => {
    await legacyRecord();
    const first = await boundRecord(repoId, { createdAt: new Date('2026-01-01T00:00:00Z') });
    const other = await secondRepo('other');
    const second = await boundRecord(other.id, { createdAt: new Date('2026-02-01T00:00:00Z') });
    // A record of another project is never read through this project's route.
    const foreign = await seedVcsConnection(db, {
      projectId: world.opsProjectId, provider: 'github', repoOwner: 'acme', repoName: 'ops',
      encryptedToken: null, fleetRepoId: world.foreignRepoId, syncMode: 'polling', allowedAuthors: '[]',
      pollingIntervalMs: 60000, webhookSecret: null, isActive: true,
    });

    const answer = data<RepoImportDto[]>(await list().expect(200));

    expect(answer.map((entry) => entry.id)).toEqual([first.id, second.id]);
    expect(answer.map((entry) => entry.fleetRepoId)).toEqual([repoId, other.id]);
    expect(answer.map((entry) => entry.id)).not.toContain(foreign.id);
  });

  it('AC-2: projects the newest sync log, with non-null timestamps as ISO 8601 strings', async () => {
    const record = await boundRecord(repoId, { lastSyncedAt: new Date('2026-03-02T00:00:09Z') });
    const older = await db.vcsSyncLog.create({ data: {
      vcsConnectionId: record.id, syncType: 'polling', issuesSynced: 1, issuesSkipped: 0,
      startedAt: new Date('2026-03-01T00:00:00Z'), completedAt: new Date('2026-03-01T00:00:05Z'),
    } });
    const newest = await db.vcsSyncLog.create({ data: {
      vcsConnectionId: record.id, syncType: 'polling', issuesSynced: 3, issuesSkipped: 2,
      errorMessage: 'app_permissions_insufficient',
      startedAt: new Date('2026-03-02T00:00:00Z'), completedAt: new Date('2026-03-02T00:00:09Z'),
    } });
    const noLogs = await secondRepo('no-logs');
    const untried = await boundRecord(noLogs.id);

    const answer = data<RepoImportDto[]>(await list().expect(200));

    const expected = {
      startedAt: '2026-03-02T00:00:00.000Z',
      completedAt: '2026-03-02T00:00:09.000Z',
      issuesSynced: 3,
      issuesSkipped: 2,
      errorMessage: 'app_permissions_insufficient',
    };
    expect(answer.find((entry) => entry.id === record.id)?.lastSync).toEqual(expected);
    expect(answer.find((entry) => entry.id === record.id)?.lastSyncedAt).toBe('2026-03-02T00:00:09.000Z');
    expect(answer.find((entry) => entry.id === untried.id)?.lastSync).toBeNull();
    expect(older.id).not.toBe(newest.id);
  });

  it('AC-3: answers 201 when no approval policy requires approval', async () => {
    const response = await create({}).expect(201);
    expect(data<RepoImportDto>(response)).toMatchObject({ fleetRepoId: repoId });
    expect(await db.approvalRequest.count({ where: { projectId: project.id } })).toBe(0);
  });

  it('AC-4: stores a record whose fleetRepoId is the repoId', async () => {
    const created = data<RepoImportDto>(await create({}).expect(201));
    const stored = await db.vcsConnection.findUniqueOrThrow({ where: { id: created.id } });
    expect(stored).toMatchObject({
      id: created.id, projectId: project.id, fleetRepoId: repoId, provider: 'github', isActive: true,
      // No legacy record names this repo, so the identity is the repository's own.
      repoOwner: 'acme', repoName: `app-${sequence}`, webhookSecret: null,
    });
  });

  it('AC-5: stores a record with a null encryptedToken', async () => {
    const created = data<RepoImportDto>(await create({}).expect(201));
    expect((await db.vcsConnection.findUniqueOrThrow({ where: { id: created.id } })).encryptedToken).toBeNull();
  });

  it('AC-6: copies the legacy record\'s casing when it names the same repo', async () => {
    await legacyRecord({ repoOwner: 'ACME', repoName: `App-${sequence}` });

    const created = data<RepoImportDto>(await create({}).expect(201));

    const stored = await db.vcsConnection.findUniqueOrThrow({ where: { id: created.id } });
    expect(stored).toMatchObject({ repoOwner: 'ACME', repoName: `App-${sequence}` });
  });

  it('AC-7: defaults the sync mode to polling', async () => {
    const created = data<RepoImportDto>(await create({}).expect(201));
    expect(created.syncMode).toBe('polling');
    expect((await db.vcsConnection.findUniqueOrThrow({ where: { id: created.id } })).syncMode).toBe('polling');
  });

  it('AC-8: defaults the polling interval to the deployment default', async () => {
    const created = data<RepoImportDto>(await create({}).expect(201));
    expect(created.pollingIntervalMs).toBe(defaultPollingIntervalMs());
    expect((await db.vcsConnection.findUniqueOrThrow({ where: { id: created.id } })).pollingIntervalMs)
      .toBe(defaultPollingIntervalMs());
  });

  /**
   * B4 (branch fix): an explicit null is not "absent". `@IsOptional()` skipped it, so `allowedAuthors:
   * null` was stored as the string `"null"` (read back as "everyone", lifting the author restriction) and
   * a null interval reached a NOT NULL column instead of answering 400.
   */
  it.each([['allowedAuthors', null], ['pollingIntervalMs', null], ['syncMode', null]])(
    'B4: refuses an explicit null for %s with 400 and creates no record',
    async (property, value) => {
      await create({ [property]: value }).expect(400);

      expect(await records()).toEqual([]);
    },
  );

  it('AC-9: answers 202 when a policy requires approval', async () => {
    await seedWaitPolicy(db, 'vcs.connection.create', project.id);

    const pending = data<Pending>(await create({}, repoId, member.apiKey).expect(202));

    expect(pending).toMatchObject({ permissionKey: 'vcs.connection.create', projectId: project.id });
    expect(await records()).toEqual([]);
  });

  it('AC-10: refuses a repo of another project or a nonexistent repo with 404, not 202', async () => {
    await seedWaitPolicy(db, 'vcs.connection.create', project.id);

    await create({}, world.foreignRepoId, member.apiKey).expect(404);
    await create({}, '00000000-0000-0000-0000-000000000000', member.apiKey).expect(404);

    expect(await db.approvalRequest.count({ where: { projectId: project.id } })).toBe(0);

    // Control: the same call for this project's own repo does wait, so the policy is in force here.
    await create({}, repoId, member.apiKey).expect(202);
    expect(await db.approvalRequest.count({ where: { projectId: project.id } })).toBe(1);
    expect(await records()).toEqual([]);
  });

  it('AC-11: answers 409 for a repo that already has a record', async () => {
    const existing = await boundRecord(repoId);

    await create({}).expect(409);

    expect((await records()).map((row) => row.id)).toEqual([existing.id]);
  });

  it.each([['webhook'], ['daily'], [42]])('AC-12: refuses the sync mode %s with 400', async (syncMode) => {
    await create({ syncMode }).expect(400);
    expect(await records()).toEqual([]);
  });

  it.each([[86400001], [59999]])('AC-13: refuses the polling interval %s with 400', async (pollingIntervalMs) => {
    await create({ pollingIntervalMs }).expect(400);
    expect(await records()).toEqual([]);
  });

  it('AC-14: refuses a caller holding vcs.connection.read but not vcs.connection.create with 403', async () => {
    await list(reader.apiKey).expect(200);

    await create({}, repoId, reader.apiKey).expect(403);

    expect(await records()).toEqual([]);
  });

  it('AC-15: records a vcs.connection.create audit entry for the new record', async () => {
    const created = data<RepoImportDto>(await create({}).expect(201));

    const entries = await db.auditEntry.findMany({ where: { key: 'vcs.connection.create', resourceId: created.id } });

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      resourceType: 'vcs-connection', projectId: project.id, actorType: 'USER', actorId: world.ids.dev,
    });
    expect(entries[0].summary).toContain('github acme/app');
  });
});
