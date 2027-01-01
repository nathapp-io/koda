import { canRunDbTests } from '../../helpers/test-environment';
/**
 * The `PATCH /api/fleet/repos/:id/ci-rerun` route (operator-ci-rerun US-002): the repo-level,
 * default-off, audited switch that lets koda rerun this repository's timed-out pull-request CI
 * runs. It follows the mission-merge route — a global critical key, an approval-gated write, its
 * audit in the same transaction — and adds the permission check the switch needs: enabling mints a
 * rerun token for the repo's App installation before anything is written, so the request against a
 * fake GitHub proves the route reaches the forge.
 *
 * Run: cd apps/api && bun run test:db:up && KODA_DB_TESTS=1 bunx vitest run test/integration/fleet/fleet-repo-ci-rerun-route.integration.spec.ts
 */
import request from 'supertest';
import { generateKeyPairSync } from 'crypto';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { NathApplication } from '@nathapp/nestjs-app';
import { grantKeys } from '../../../src/approvals/test-helpers/approval-fixtures';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { FakeForge, startFakeForge } from '../../helpers/fake-forge';
import { seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const KEY = 'fleet.repo.ci.rerun';
const ENV_KEYS = ['GITHUB_API_URL', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY_FILE', 'GITHUB_APP_SLUG'] as const;
/** The installation every fixture repo of this world carries (`seedFleetHttpWorld`). */
const INSTALLATION_ID = 77;
const MINT_ROUTE = `POST /app/installations/${INSTALLATION_ID}/access_tokens`;

interface RepoBody { id: string; ciRerun: boolean }
interface Pending { id: string; permissionKey: string; projectId: string | null }

describeIntegration('fleet repo ci-rerun route (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let forge: FakeForge;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  let seq = 0;
  const saved: Record<string, string | undefined> = {};
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const patch = (id: string, body: object, token?: string) =>
    request(server()).patch(`/api/fleet/repos/${id}/ci-rerun`).set(auth(token ?? world.tokens.root)).send(body);

  /** A fresh repo on the seeded project, so no case reads a row another case wrote. */
  const repo = (over: Record<string, unknown> = {}) => db.fleetRepo.create({
    data: {
      projectId: world.projectId, provider: 'github', owner: 'acme', name: `rerun-${++seq}`,
      defaultBranch: 'main', githubInstallationId: BigInt(INSTALLATION_ID), createdById: world.ids.root, ...over,
    },
  });

  const stored = (id: string) => db.fleetRepo.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    forge = await startFakeForge();
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyFile = join(mkdtempSync(join(tmpdir(), 'gh-app-')), 'app.pem');
    writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }));
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    Object.assign(process.env, {
      GITHUB_API_URL: forge.url, GITHUB_APP_ID: '4242',
      GITHUB_APP_PRIVATE_KEY_FILE: keyFile, GITHUB_APP_SLUG: 'koda-fleet',
    });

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

  afterAll(async () => {
    await app?.close();
    await forge?.close();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  beforeEach(async () => {
    resetThrottle(app);
    forge.requests.length = 0;
    forge.routes.clear();
    forge.routes.set(MINT_ROUTE, () => ({ status: 201, body: { token: 'ghs_rerun', expires_at: '2099-01-01T00:00:00Z' } }));
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.approvalPolicy.deleteMany();
  });

  it('AC-1: a user holding the key globally enables CI rerun and the answer carries ciRerun true', async () => {
    const target = await repo();
    const body = data<RepoBody>(await patch(target.id, { enabled: true }).expect(200));
    expect(body).toMatchObject({ id: target.id, ciRerun: true });
  });

  it('AC-2: the request stores ciRerun true, ciRerunEnabledAt set and ciCheckedAt cleared', async () => {
    // A row that was already looked at, so the assertion says the switch cleared the mark.
    const target = await repo({ ciCheckedAt: new Date('2026-01-01T00:00:00.000Z') });
    await patch(target.id, { enabled: true }).expect(200);
    const row = await stored(target.id);
    expect(row.ciRerun).toBe(true);
    expect(row.ciRerunEnabledAt).toBeInstanceOf(Date);
    expect(row.ciCheckedAt).toBeNull();
  });

  it('enabling mints a rerun token for the repo installation before the write', async () => {
    const target = await repo();
    await patch(target.id, { enabled: true }).expect(200);
    expect(forge.requests.filter((entry) => `${entry.method} ${entry.path}` === MINT_ROUTE)).toHaveLength(1);
  });

  it('enabling records an audit entry with the key and the allowed summary', async () => {
    const target = await repo();
    await patch(target.id, { enabled: true }).expect(200);
    expect(await db.auditEntry.findFirst({
      where: { key: KEY, resourceId: target.id, summary: 'CI rerun allowed' },
    })).toMatchObject({ resourceType: 'fleet-repo', projectId: world.projectId });
  });

  it('AC-3: { enabled: false } stores ciRerun false and ciRerunEnabledAt null', async () => {
    const target = await repo({ ciRerun: true, ciRerunEnabledAt: new Date('2026-01-01T00:00:00.000Z') });
    const body = data<RepoBody>(await patch(target.id, { enabled: false }).expect(200));
    expect(body).toMatchObject({ id: target.id, ciRerun: false });
    const row = await stored(target.id);
    expect(row.ciRerun).toBe(false);
    expect(row.ciRerunEnabledAt).toBeNull();
    expect(await db.auditEntry.findFirst({
      where: { key: KEY, resourceId: target.id, summary: 'CI rerun disallowed' },
    })).toMatchObject({ resourceType: 'fleet-repo', projectId: world.projectId });
  });

  it('disabling a GitLab repository is allowed and never mints a token', async () => {
    const target = await repo({
      provider: 'gitlab', githubInstallationId: null, ciRerun: true, ciRerunEnabledAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    const body = data<RepoBody>(await patch(target.id, { enabled: false }).expect(200));
    expect(body).toMatchObject({ id: target.id, ciRerun: false });
    expect(forge.requests.filter((entry) => entry.path === `/app/installations/${INSTALLATION_ID}/access_tokens`)).toEqual([]);
  });

  it('AC-4: a user without the key is refused with 403 and the row is unchanged', async () => {
    const target = await repo();
    await patch(target.id, { enabled: true }, world.tokens.dev).expect(403);
    expect((await stored(target.id)).ciRerun).toBe(false);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-5: an agent holding the key waits with 202 and ciRerun stays false', async () => {
    const target = await repo();
    const summary = data<Pending>(await patch(target.id, { enabled: true }, agent.apiKey).expect(202));
    expect(summary).toMatchObject({ permissionKey: KEY, projectId: null });
    expect((await stored(target.id)).ciRerun).toBe(false);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: summary.id } })).status).toBe('pending');
    expect(forge.requests.filter((entry) => entry.path === `/app/installations/${INSTALLATION_ID}/access_tokens`)).toEqual([]);
  });

  it('a body without enabled answers 400 and leaves the row unchanged', async () => {
    const target = await repo();
    await patch(target.id, {}).expect(400);
    expect((await stored(target.id)).ciRerun).toBe(false);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('a non-boolean enabled answers 400 and leaves the row unchanged', async () => {
    const target = await repo();
    await patch(target.id, { enabled: 'yes' }).expect(400);
    expect((await stored(target.id)).ciRerun).toBe(false);
  });

  it('enabling a GitHub repository without an installation answers 422 with the github app reason', async () => {
    const target = await repo({ githubInstallationId: null });
    const res = await patch(target.id, { enabled: true }).expect(422);
    expect(String(res.body.message)).toContain('Rerunning CI cannot be allowed: github app required');
    expect((await stored(target.id)).ciRerun).toBe(false);
  });

  it('enabling a GitLab repository answers 422: the switch is GitHub only', async () => {
    const target = await repo({ provider: 'gitlab', githubInstallationId: null });
    const res = await patch(target.id, { enabled: true }).expect(422);
    expect(String(res.body.message)).toContain('Rerunning CI cannot be allowed: github app required');
    expect((await stored(target.id)).ciRerun).toBe(false);
  });

  it('an unknown repo id answers 404 from the repo lookup, not from a missing route', async () => {
    const res = await patch('no-such-repo', { enabled: true }).expect(404);
    expect(JSON.stringify(res.body)).toContain('Fleet repository not found');
  });

  it('a row created without the setting is stored false and listed with ciRerun false', async () => {
    const created = await repo();
    const enabled = await repo({ ciRerun: true, ciRerunEnabledAt: new Date('2026-01-01T00:00:00.000Z') });
    expect((await stored(created.id)).ciRerun).toBe(false);

    const page = data<{ records: RepoBody[] }>(
      await request(server()).get('/api/fleet/repos').set(auth(world.tokens.root)).expect(200),
    );
    expect(page.records.find((record) => record.id === created.id)).toMatchObject({ ciRerun: false });
    expect(page.records.find((record) => record.id === enabled.id)).toMatchObject({ ciRerun: true });
  });
});
