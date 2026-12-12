import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { grantKeys } from '../../../src/approvals/test-helpers/approval-fixtures';
import { encryptToken } from '../../../src/common/utils/encryption.util';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { seedVcsConnection } from '../../helpers/seed-vcs-connection';
import { canRunDbTests } from '../../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

/**
 * US-012: the legacy project-scoped VCS routes that outlive the removed PAT create and update.
 *
 * `POST` and `PATCH /projects/:slug/vcs` are gone, so every fixture here seeds its record through
 * `seedVcsConnection`. `GET` and `DELETE` keep serving the project's **legacy** record — the one with
 * no `fleetRepoId` — and never the repo-bound records the issue-import routes own.
 */
describeIntegration('legacy VCS record routes', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  /** A human member holding project.read, vcs.connection.read and vcs.connection.delete. */
  let member: string;
  /** A human member holding project.read and vcs.connection.read only. */
  let reader: string;
  let project: { id: string; slug: string };
  let sequence = 0;

  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const root = () => auth(world.tokens.root);
  const base = () => `/api/projects/${project.slug}/vcs`;

  const legacyRecord = (over: Record<string, unknown> = {}) => seedVcsConnection(db, {
    projectId: project.id, provider: 'github', repoOwner: 'acme', repoName: `legacy-${sequence}`,
    encryptedToken: encryptToken(`pat-${sequence}`, 'ab'.repeat(32)), syncMode: 'polling', allowedAuthors: '[]', pollingIntervalMs: 60000,
    webhookSecret: null, isActive: true, ...over,
  });
  const projectRepo = () => db.fleetRepo.create({
    data: {
      projectId: project.id, provider: 'github', owner: 'acme', name: `app-${sequence}`, defaultBranch: 'main',
      githubInstallationId: 77n, createdById: world.ids.root,
    },
  });
  const boundRecord = (fleetRepoId: string, over: Record<string, unknown> = {}) => seedVcsConnection(db, {
    projectId: project.id, provider: 'github', repoOwner: 'acme', repoName: `app-${sequence}`,
    encryptedToken: null, fleetRepoId, syncMode: 'polling', allowedAuthors: '[]', pollingIntervalMs: 60000,
    webhookSecret: null, isActive: true, ...over,
  });
  const records = () => db.vcsConnection.findMany({ where: { projectId: project.id }, orderBy: { id: 'asc' } });

  beforeAll(async () => {
    // The removed routes refused early with a 400 when the deployment key was unset; a configured key
    // keeps the pre-removal statuses about the routing and the record, not about the environment.
    vi.stubEnv('VCS_ENCRYPTION_KEY', 'ab'.repeat(32));
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
  }, 60000);

  beforeEach(async () => {
    resetThrottle(app);
    sequence++;
    project = data(await request(server()).post('/api/projects').set(root())
      .send({ slug: `legacy-routes-${sequence}`, key: `LR${String.fromCharCode(64 + sequence)}`, name: 'Legacy routes' })
      .expect(201));
    await grantKeys(db, { type: 'USER', id: world.ids.dev }, [
      'project.read', 'vcs.connection.read', 'vcs.connection.create', 'vcs.connection.update',
      'vcs.connection.delete',
    ], project.id);
    await grantKeys(db, { type: 'USER', id: world.ids.viewer }, [
      'project.read', 'vcs.connection.read',
    ], project.id);
    await app.get(PermissionCache).invalidate();
    member = world.tokens.dev;
    reader = world.tokens.viewer;
  });

  afterAll(async () => { await app?.close(); vi.unstubAllEnvs(); });

  it('AC-1: DELETE /projects/:slug/vcs deletes a legacy record seeded through seedVcsConnection', async () => {
    const legacy = await legacyRecord();
    const repoBound = await boundRecord((await projectRepo()).id);

    await request(server()).delete(base()).set(auth(member)).expect(204);

    // The legacy record is gone; the repo-bound record of the same project is not what this route owns.
    expect(await records()).toEqual([expect.objectContaining({ id: repoBound.id })]);
    expect(await db.vcsConnection.findUnique({ where: { id: legacy.id } })).toBeNull();
  });

  it('AC-2: GET /projects/:slug/vcs answers the legacy record seeded through seedVcsConnection, without its token', async () => {
    const legacy = await legacyRecord({ encryptedToken: encryptToken('pat-value', 'ab'.repeat(32)) });
    // A repo-bound record of the same project is never the answer of the legacy route.
    await boundRecord((await projectRepo()).id);

    const body = data<Record<string, unknown>>(await request(server()).get(base()).set(auth(reader)).expect(200));

    expect(body).toMatchObject({
      id: legacy.id,
      projectId: project.id,
      provider: 'github',
      repoOwner: 'acme',
      repoName: `legacy-${sequence}`,
      syncMode: 'polling',
    });
    expect(body).not.toHaveProperty('token');
    expect(body).not.toHaveProperty('encryptedToken');
    expect(body).not.toHaveProperty('webhookSecret');
    expect(JSON.stringify(body)).not.toContain('pat-value');
  });

  it('AC-3: GET /projects/:slug/vcs by a member holding vcs.connection.read answers 404 when the project has only repo-bound records', async () => {
    await boundRecord((await projectRepo()).id);

    await request(server()).get(base()).set(auth(reader)).expect(404);

    // Control: the same caller and route answer 200 once the project has a legacy record.
    await legacyRecord();
    await request(server()).get(base()).set(auth(reader)).expect(200);
  });

  it('removes the PAT create and update routes: POST and PATCH /projects/:slug/vcs answer 404', async () => {
    const legacy = await legacyRecord();
    // Before the removal these answered 409 (the project already has a record) and 200 (the patch
    // applied); a caller holding both keys is what makes the 404 mean "no such route".
    await request(server()).post(base()).set(auth(member))
      .send({ provider: 'github', repoOwner: 'acme', repoName: 'widgets', token: 'fixture-token', syncMode: 'off' })
      .expect(404);
    await request(server()).patch(base()).set(auth(member)).send({ syncMode: 'webhook' }).expect(404);

    expect(await records()).toEqual([expect.objectContaining({ id: legacy.id, syncMode: 'polling' })]);
  });
});
