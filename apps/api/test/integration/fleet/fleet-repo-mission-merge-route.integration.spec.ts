import { canRunDbTests } from '../../helpers/test-environment';
/**
 * The `PATCH /api/fleet/repos/:id/mission-merge` route (missions merge US-002): the repo-level,
 * default-off, audited switch that allows a mission's checkpoint to be merged. It follows the
 * fix-unprotected route — a global critical key, an approval-gated write, its audit in the same
 * transaction — except that missions are GitHub only, so enabling is refused for every repo that is
 * not a GitHub repo with an App installation.
 *
 * Run: cd apps/api && bun run test:db:up && KODA_DB_TESTS=1 bunx vitest run test/integration/fleet/fleet-repo-mission-merge-route.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { grantKeys } from '../../../src/approvals/test-helpers/approval-fixtures';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const KEY = 'fleet.repo.mission.merge';

interface RepoBody { id: string; missionMerge: boolean }
interface Pending { id: string; permissionKey: string; projectId: string | null }
interface Decided { status: string; result: unknown }

describeIntegration('fleet repo mission-merge route (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  let seq = 0;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const patch = (id: string, body: object, token?: string) =>
    request(server()).patch(`/api/fleet/repos/${id}/mission-merge`).set(auth(token ?? world.tokens.root)).send(body);

  /** A fresh repo on the seeded project, so no case reads a row another case wrote. */
  const repo = (over: Record<string, unknown> = {}) => db.fleetRepo.create({
    data: {
      projectId: world.projectId, provider: 'github', owner: 'acme', name: `merge-${++seq}`,
      defaultBranch: 'main', githubInstallationId: BigInt(77), createdById: world.ids.root, ...over,
    },
  });

  const stored = (id: string) => db.fleetRepo.findUniqueOrThrow({ where: { id } });
  const approve = async (id: string) => data<Decided>(
    await request(server()).post(`/api/approvals/${id}/decisions`).set(auth(world.tokens.root))
      .send({ decision: 'approve' }).expect(200),
  );

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    agent = await seedFleetHttpAgent(server(), world.tokens.root);
    // The agent holds the global route key so it reaches the handler; the key is critical, so its
    // request waits for a person whatever policy the agent has.
    await grantKeys(db, { type: 'AGENT', id: agent.id }, [KEY], null);
    await app.get(PermissionCache).invalidate();
  }, 90_000);

  afterAll(async () => { await app?.close(); });

  beforeEach(async () => {
    resetThrottle(app);
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.approvalPolicy.deleteMany();
  });

  it('AC-1: a user holding the key globally enables mission merge and the answer carries missionMerge true', async () => {
    const target = await repo();
    const body = data<RepoBody>(await patch(target.id, { enabled: true }).expect(200));
    expect(body).toMatchObject({ id: target.id, missionMerge: true });
  });

  it('AC-2: the request stores missionMerge true on the FleetRepo row', async () => {
    const target = await repo();
    await patch(target.id, { enabled: true }).expect(200);
    expect((await stored(target.id)).missionMerge).toBe(true);
  });

  it('AC-3: the request records an audit entry with the key and the allowed summary', async () => {
    const target = await repo();
    await patch(target.id, { enabled: true }).expect(200);
    expect(await db.auditEntry.findFirst({
      where: { key: KEY, resourceId: target.id, summary: 'mission merge allowed' },
    })).toMatchObject({ resourceType: 'fleet-repo', projectId: world.projectId });
  });

  it('AC-4: { enabled: false } stores missionMerge false and audits the disallowed summary', async () => {
    const target = await repo({ missionMerge: true });
    const body = data<RepoBody>(await patch(target.id, { enabled: false }).expect(200));
    expect(body).toMatchObject({ id: target.id, missionMerge: false });
    expect((await stored(target.id)).missionMerge).toBe(false);
    expect(await db.auditEntry.findFirst({
      where: { key: KEY, resourceId: target.id, summary: 'mission merge disallowed' },
    })).toMatchObject({ resourceType: 'fleet-repo', projectId: world.projectId });
  });

  it('AC-5: an agent holding the key waits with 202 and a pending approval request', async () => {
    const target = await repo();
    const summary = data<Pending>(await patch(target.id, { enabled: true }, agent.apiKey).expect(202));
    expect(summary).toMatchObject({ permissionKey: KEY, projectId: null });
    expect((await stored(target.id)).missionMerge).toBe(false);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: summary.id } })).status).toBe('pending');
  });

  it('AC-6: a person approving that request stores missionMerge true', async () => {
    const target = await repo();
    const summary = data<Pending>(await patch(target.id, { enabled: true }, agent.apiKey).expect(202));
    expect((await approve(summary.id)).status).toBe('executed');
    expect((await stored(target.id)).missionMerge).toBe(true);
    expect(await db.auditEntry.findFirst({
      where: { key: KEY, resourceId: target.id, summary: 'mission merge allowed' },
    })).toMatchObject({ resourceType: 'fleet-repo' });
  });

  it('AC-7: a user without the global key is refused with 403 and the row is unchanged', async () => {
    const target = await repo();
    await patch(target.id, { enabled: true }, world.tokens.dev).expect(403);
    expect((await stored(target.id)).missionMerge).toBe(false);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-8: a body without enabled answers 400 and leaves the row unchanged', async () => {
    const target = await repo();
    await patch(target.id, {}).expect(400);
    expect((await stored(target.id)).missionMerge).toBe(false);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('a non-boolean enabled answers 400 and leaves the row unchanged', async () => {
    const target = await repo();
    await patch(target.id, { enabled: 'yes' }).expect(400);
    expect((await stored(target.id)).missionMerge).toBe(false);
  });

  it('AC-9: enabling a GitHub repository without an installation answers 422 with the github app reason', async () => {
    const target = await repo({ githubInstallationId: null });
    const res = await patch(target.id, { enabled: true }).expect(422);
    // The refusal is worded by the module's own 422 message with the reason filled in, not a bare code.
    expect(String(res.body.message)).toContain("Merging a mission's checkpoint cannot be allowed: github app required");
    expect((await stored(target.id)).missionMerge).toBe(false);
  });

  it('enabling a GitLab repository answers 422: missions are GitHub only', async () => {
    const target = await repo({ provider: 'gitlab', githubInstallationId: null });
    const res = await patch(target.id, { enabled: true }).expect(422);
    expect(String(res.body.message)).toContain("Merging a mission's checkpoint cannot be allowed: github app required");
    expect((await stored(target.id)).missionMerge).toBe(false);
  });

  it('disabling a GitLab repository answers 200 with missionMerge false', async () => {
    const target = await repo({ provider: 'gitlab', githubInstallationId: null, missionMerge: true });
    const body = data<RepoBody>(await patch(target.id, { enabled: false }).expect(200));
    expect(body).toMatchObject({ id: target.id, missionMerge: false });
    expect((await stored(target.id)).missionMerge).toBe(false);
  });

  it('an unknown repo id answers 404 from the repo lookup, not from a missing route', async () => {
    const res = await patch('no-such-repo', { enabled: true }).expect(404);
    expect(JSON.stringify(res.body)).toContain('Fleet repository not found');
  });

  it('a row created without the setting is stored false and listed with missionMerge false', async () => {
    const created = await repo();
    const enabled = await repo({ missionMerge: true });
    expect((await stored(created.id)).missionMerge).toBe(false);

    const page = data<{ records: RepoBody[] }>(
      await request(server()).get('/api/fleet/repos').set(auth(world.tokens.root)).expect(200),
    );
    expect(page.records.find((record) => record.id === created.id)).toMatchObject({ missionMerge: false });
    expect(page.records.find((record) => record.id === enabled.id)).toMatchObject({ missionMerge: true });
  });
});
