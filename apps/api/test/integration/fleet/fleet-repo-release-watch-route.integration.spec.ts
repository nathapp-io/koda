import { canRunDbTests } from '../../helpers/test-environment';
/**
 * The `PATCH /api/fleet/repos/:id/release-watch` route (operator release watch US-003): the
 * repo-level, default-off, audited switch that makes koda report this repository's unreleased work
 * and its environments that run an older release. It follows the CI rerun route — a global key, an
 * approval-gated write, its audit in the transaction that locks the row — and adds the number of
 * days the repository's checks wait, and the forgetting of everything an earlier watch saw.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/fleet-repo-release-watch-route.integration.spec.ts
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
const KEY = 'fleet.repo.release.watch';
/** The installation every fixture repo of this world carries (`seedFleetHttpWorld`). */
const INSTALLATION_ID = 77;

interface RepoBody { id: string; releaseWatch: boolean; releaseWatchDays: number }
interface Pending { id: string; permissionKey: string; projectId: string | null }

describeIntegration('fleet repo release-watch route (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  let seq = 0;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const patch = (id: string, body: object, token?: string) =>
    request(server()).patch(`/api/fleet/repos/${id}/release-watch`).set(auth(token ?? world.tokens.root)).send(body);

  /** A fresh repo on the seeded project, so no case reads a row another case wrote. */
  const repo = (over: Record<string, unknown> = {}) => db.fleetRepo.create({
    data: {
      projectId: world.projectId, provider: 'github', owner: 'acme', name: `watch-${++seq}`,
      defaultBranch: 'main', githubInstallationId: BigInt(INSTALLATION_ID), createdById: world.ids.root, ...over,
    },
  });
  const stored = (id: string) => db.fleetRepo.findUniqueOrThrow({ where: { id } });

  /** A stored release row, the way the poller of US-006 leaves it. */
  const release = (repoId: string) => db.fleetRepoRelease.create({
    data: {
      repoId, tag: 'v0.7.0', taggedAt: new Date('2026-01-01T00:00:00.000Z'), unreleasedCommits: 3,
      oldestUnreleasedAt: new Date('2026-01-02T00:00:00.000Z'), checkedAt: new Date('2026-01-03T00:00:00.000Z'),
    },
  });

  /** An environment of a repo that was read and is behind the latest release. */
  const environment = (repoId: string, name = 'prod') => db.fleetEnvironment.create({
    data: {
      repoId, name, url: 'https://prod.example.com/version', watchedFrom: new Date('2026-01-01T00:00:00.000Z'),
      version: '0.6.0', readAt: new Date('2026-01-02T00:00:00.000Z'), behindSince: new Date('2026-01-03T00:00:00.000Z'),
    },
  });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    agent = await seedFleetHttpAgent(server(), world.tokens.root);
    // The agent holds the global route key so it reaches the handler; the key is high risk, so an
    // agent's request waits for an approval and changes nothing while it does.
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

  it('AC-1: a user holding the key globally enables the watch and the answer carries releaseWatch true and 7 days', async () => {
    const target = await repo();
    const body = data<RepoBody>(await patch(target.id, { enabled: true }).expect(200));
    expect(body).toMatchObject({ id: target.id, releaseWatch: true, releaseWatchDays: 7 });
  });

  it('AC-2: that request stores releaseWatchEnabledAt', async () => {
    const target = await repo();
    await patch(target.id, { enabled: true }).expect(200);
    const row = await stored(target.id);
    expect(row.releaseWatch).toBe(true);
    expect(row.releaseWatchEnabledAt).toBeInstanceOf(Date);
  });

  it('AC-3: switching on deletes the stored release of the repository and keeps another repository\'s', async () => {
    const target = await repo();
    const other = await repo();
    await release(target.id);
    await release(other.id);

    await patch(target.id, { enabled: true }).expect(200);

    expect(await db.fleetRepoRelease.findUnique({ where: { repoId: target.id } })).toBeNull();
    expect(await db.fleetRepoRelease.findUnique({ where: { repoId: other.id } })).not.toBeNull();
  });

  it('AC-4: { enabled: true, days: 14 } on a repository already on stores 14 and keeps releaseWatchEnabledAt', async () => {
    const since = new Date('2026-02-01T10:00:00.000Z');
    const target = await repo({ releaseWatch: true, releaseWatchDays: 7, releaseWatchEnabledAt: since });

    const body = data<RepoBody>(await patch(target.id, { enabled: true, days: 14 }).expect(200));

    expect(body).toMatchObject({ id: target.id, releaseWatch: true, releaseWatchDays: 14 });
    const row = await stored(target.id);
    expect(row.releaseWatchDays).toBe(14);
    expect(row.releaseWatchEnabledAt?.toISOString()).toBe(since.toISOString());
  });

  it('AC-5: { enabled: false } stores the switch off with releaseWatchEnabledAt null and keeps releaseWatchDays', async () => {
    const target = await repo({
      releaseWatch: true, releaseWatchDays: 30, releaseWatchEnabledAt: new Date('2026-02-01T10:00:00.000Z'),
    });

    const body = data<RepoBody>(await patch(target.id, { enabled: false }).expect(200));

    expect(body).toMatchObject({ id: target.id, releaseWatch: false, releaseWatchDays: 30 });
    const row = await stored(target.id);
    expect(row.releaseWatch).toBe(false);
    expect(row.releaseWatchEnabledAt).toBeNull();
    expect(row.releaseWatchDays).toBe(30);
  });

  it('AC-5: a disable that carries days checks them and otherwise ignores them', async () => {
    const target = await repo({
      releaseWatch: true, releaseWatchDays: 30, releaseWatchEnabledAt: new Date('2026-02-01T10:00:00.000Z'),
    });

    const body = data<RepoBody>(await patch(target.id, { enabled: false, days: 30 }).expect(200));

    expect(body).toMatchObject({ releaseWatch: false, releaseWatchDays: 30 });
    expect((await stored(target.id)).releaseWatchDays).toBe(30);
    // The number is still checked while the switch is turned off.
    await patch(target.id, { enabled: false, days: 0 }).expect(400);
  });

  it('AC-6: days of 0, 91 and 1.5 each answer 400 and leave the row unchanged', async () => {
    const target = await repo();

    for (const days of [0, 91, 1.5]) {
      await patch(target.id, { enabled: true, days }).expect(400);
    }

    const row = await stored(target.id);
    expect(row.releaseWatch).toBe(false);
    expect(row.releaseWatchDays).toBe(7);
    expect(await db.auditEntry.count({ where: { key: KEY, resourceId: target.id } })).toBe(0);
  });

  it('AC-7: a user without the key is refused with 403 and the row is unchanged', async () => {
    const target = await repo();
    await patch(target.id, { enabled: true }, world.tokens.dev).expect(403);
    expect((await stored(target.id)).releaseWatch).toBe(false);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-8: enabling a GitLab repository answers 422 with the github app reason', async () => {
    const target = await repo({ provider: 'gitlab', githubInstallationId: null });
    const res = await patch(target.id, { enabled: true }).expect(422);
    // The refusal names the reason through the `fleet.releaseWatch` message, in the caller's language.
    expect(res.body.message).toBe('Watching releases cannot be allowed: github app required.');
    expect((await stored(target.id)).releaseWatch).toBe(false);
  });

  it('AC-9: enabling a GitHub repository without an installation answers 422 with the same reason', async () => {
    const target = await repo({ githubInstallationId: null });
    const res = await patch(target.id, { enabled: true }).expect(422);
    expect(res.body.message).toBe('Watching releases cannot be allowed: github app required.');
    expect((await stored(target.id)).releaseWatch).toBe(false);
  });

  it('AC-10: enabling writes one audit entry with the key, the repository\'s project and the summary', async () => {
    const target = await repo();
    await patch(target.id, { enabled: true }).expect(200);
    const entries = await db.auditEntry.findMany({ where: { key: KEY, resourceId: target.id } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      resourceType: 'fleet-repo', projectId: world.projectId, summary: 'release watch on, 7 days',
    });
  });

  it('switching off writes one audit entry with the off summary', async () => {
    const target = await repo({
      releaseWatch: true, releaseWatchEnabledAt: new Date('2026-02-01T10:00:00.000Z'),
    });
    await patch(target.id, { enabled: false }).expect(200);
    const entries = await db.auditEntry.findMany({ where: { key: KEY, resourceId: target.id } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      resourceType: 'fleet-repo', projectId: world.projectId, summary: 'release watch off',
    });
  });

  it('AC-11: a request that changes nothing writes nothing and records no audit entry', async () => {
    const since = new Date('2026-02-01T10:00:00.000Z');
    const target = await repo({ releaseWatch: true, releaseWatchDays: 7, releaseWatchEnabledAt: since });
    await release(target.id);

    const body = data<RepoBody>(await patch(target.id, { enabled: true }).expect(200));

    expect(body).toMatchObject({ id: target.id, releaseWatch: true, releaseWatchDays: 7 });
    const row = await stored(target.id);
    expect(row.releaseWatchEnabledAt?.toISOString()).toBe(since.toISOString());
    expect(await db.auditEntry.count({ where: { key: KEY, resourceId: target.id } })).toBe(0);
    // A switch that was already on is not a switch-on, so the stored release stays.
    expect(await db.fleetRepoRelease.findUnique({ where: { repoId: target.id } })).not.toBeNull();
  });

  it('AC-12: with a policy that requires an approval the request answers 202 and the repository stays as it was', async () => {
    await db.approvalPolicy.create({
      data: {
        selector: `*|${KEY}|type:AGENT`, projectId: null, permissionPattern: KEY, principalType: 'AGENT',
        mode: 'human', updatedByType: 'SYSTEM', updatedById: 'test',
      },
    });
    const target = await repo();

    const summary = data<Pending>(await patch(target.id, { enabled: true }, agent.apiKey).expect(202));

    expect(summary).toMatchObject({ permissionKey: KEY, projectId: null });
    const row = await stored(target.id);
    expect(row.releaseWatch).toBe(false);
    expect(row.releaseWatchEnabledAt).toBeNull();
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: summary.id } })).status).toBe('pending');
  });

  it('AC-13: switching on clears the version, the read time and the behind-since of the environments', async () => {
    const target = await repo();
    const other = await repo();
    const prod = await environment(target.id, 'prod');
    const staging = await environment(target.id, 'staging');
    const foreign = await environment(other.id, 'prod');

    await patch(target.id, { enabled: true }).expect(200);

    for (const id of [prod.id, staging.id]) {
      const after = await db.fleetEnvironment.findUniqueOrThrow({ where: { id } });
      expect(after.version).toBeNull();
      expect(after.readAt).toBeNull();
      expect(after.behindSince).toBeNull();
      // The environment itself stays, with what it is watched by.
      expect(after.name).toBe(id === prod.id ? 'prod' : 'staging');
      expect(after.watchedFrom).toBeInstanceOf(Date);
    }
    const untouched = await db.fleetEnvironment.findUniqueOrThrow({ where: { id: foreign.id } });
    expect(untouched.version).toBe('0.6.0');
    expect(untouched.behindSince).toBeInstanceOf(Date);
  });

  it('disabling a GitLab repository is allowed and keeps the environments', async () => {
    const target = await repo({
      provider: 'gitlab', githubInstallationId: null, releaseWatch: true,
      releaseWatchEnabledAt: new Date('2026-02-01T10:00:00.000Z'),
    });
    const prod = await environment(target.id, 'prod');

    const body = data<RepoBody>(await patch(target.id, { enabled: false }).expect(200));

    expect(body).toMatchObject({ id: target.id, releaseWatch: false });
    const after = await db.fleetEnvironment.findUniqueOrThrow({ where: { id: prod.id } });
    expect(after.version).toBe('0.6.0');
  });

  it('an unknown repo id answers 404 from the repo lookup, not from a missing route', async () => {
    const res = await patch('no-such-repo', { enabled: true }).expect(404);
    expect(JSON.stringify(res.body)).toContain('Fleet repository not found');
  });

  it('a body without enabled answers 400 and leaves the row unchanged', async () => {
    const target = await repo();
    await patch(target.id, {}).expect(400);
    expect((await stored(target.id)).releaseWatch).toBe(false);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('the repo listing carries releaseWatch and releaseWatchDays, off and 7 for a repo never switched on', async () => {
    const created = await repo();
    const enabled = await repo({
      releaseWatch: true, releaseWatchDays: 14, releaseWatchEnabledAt: new Date('2026-02-01T10:00:00.000Z'),
    });

    const page = data<{ records: RepoBody[] }>(
      await request(server()).get('/api/fleet/repos').set(auth(world.tokens.root)).expect(200),
    );

    expect(page.records.find((record) => record.id === created.id))
      .toMatchObject({ releaseWatch: false, releaseWatchDays: 7 });
    expect(page.records.find((record) => record.id === enabled.id))
      .toMatchObject({ releaseWatch: true, releaseWatchDays: 14 });
  });
});
