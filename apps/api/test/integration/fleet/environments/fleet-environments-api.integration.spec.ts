/**
 * Operator release watch (US-004): the environment routes (`/api/fleet/environments`) against a
 * started application and real PostgreSQL.
 *
 * An environment is a place where a repository's release runs, with an address that answers its
 * version. All four keys are global, the three writes are approval-gated, and the address is checked
 * twice: the body pipe refuses a malformed or credential-bearing address before the approval gate,
 * and `OutboundUrlGuard.checkUrl` refuses a private destination.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/environments/fleet-environments-api.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { grantKeys } from '../../../../src/approvals/test-helpers/approval-fixtures';
import {
  FLEET_ENVIRONMENT_REPOSITORY,
  type IFleetEnvironmentRepository,
} from '../../../../src/fleet/environments/domain/fleet-environment.domain';
import { PermissionCache } from '../../../../src/permissions/permission-cache';
import { fixtureDb } from '../../../helpers/action-context';
import { seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { bootHttpApp, data, resetThrottle } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 60_000 });

const ENVIRONMENTS = '/api/fleet/environments';
const READ_KEY = 'fleet.environment.read';
const CREATE_KEY = 'fleet.environment.create';
const UPDATE_KEY = 'fleet.environment.update';
const DELETE_KEY = 'fleet.environment.delete';

/** A public address, so the outbound guard accepts it with nothing allow-listed and no DNS lookup. */
const ALLOWED_URL = 'https://93.184.215.14/version';
const OTHER_ALLOWED_URL = 'https://93.184.215.15/version';
/** A private address the guard refuses: nothing is allow-listed for it. */
const BLOCKED_URL = 'https://10.0.0.5/health';
/** The 101st environment of the installation is refused (AC-10). */
const ENVIRONMENTS_MAX = 100;
/** The installation every fixture repo of this world carries (`seedFleetHttpWorld`). */
const INSTALLATION_ID = 77;

interface EnvironmentBody {
  id: string;
  repoId: string;
  repo: string;
  name: string;
  url: string;
  versionField: string;
  version: string | null;
  readAt: string | null;
  releaseTag: string | null;
  watching: boolean;
}

interface EnvironmentList { environments: EnvironmentBody[] }

describeIntegration('fleet environment routes (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  let seq = 0;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const list = (token = world.tokens.root) => request(server()).get(ENVIRONMENTS).set(auth(token));
  const create = (body: object, token = world.tokens.root) =>
    request(server()).post(ENVIRONMENTS).set(auth(token)).send(body);
  const patch = (id: string, body: object, token = world.tokens.root) =>
    request(server()).patch(`${ENVIRONMENTS}/${id}`).set(auth(token)).send(body);
  const remove = (id: string, token = world.tokens.root) =>
    request(server()).delete(`${ENVIRONMENTS}/${id}`).set(auth(token));

  /** A fresh repo on the seeded project, so no case reads a row another case wrote. */
  const repo = (over: Record<string, unknown> = {}) => db.fleetRepo.create({
    data: {
      projectId: world.projectId, provider: 'github', owner: 'acme', name: `app-${++seq}`,
      defaultBranch: 'main', githubInstallationId: BigInt(INSTALLATION_ID), createdById: world.ids.root, ...over,
    },
  });

  /** The `POST` body of one environment, with a name no other case uses. */
  const bodyOf = (repoId: string, over: Record<string, unknown> = {}) => ({
    repoId, name: `env-${++seq}`, url: ALLOWED_URL, ...over,
  });

  /** One environment created through the route, with the repository it belongs to. */
  const createEnv = async (over: Record<string, unknown> = {}) => {
    const target = await repo();
    const body = data<EnvironmentBody>(await create(bodyOf(target.id, over)).expect(201));
    return { target, body };
  };

  /** A stored environment with a version read and a behind-since, the way the poller of US-007 leaves it. */
  const readEnvironment = (id: string) => db.fleetEnvironment.update({
    where: { id },
    data: {
      version: '0.6.0',
      readAt: new Date('2026-01-02T00:00:00.000Z'),
      behindSince: new Date('2026-01-03T00:00:00.000Z'),
    },
  });

  const stored = (id: string) => db.fleetEnvironment.findUnique({ where: { id: id } });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    agent = await seedFleetHttpAgent(server(), world.tokens.root);
    // The agent holds the two write keys so it reaches the handler and the body pipe; they are
    // medium risk, so only a policy that asks opens a request — and a refused body opens none.
    await grantKeys(db, { type: 'AGENT', id: agent.id }, [CREATE_KEY, UPDATE_KEY], null);
    await app.get(PermissionCache).invalidate();
  });

  afterAll(async () => { await app?.close(); });

  beforeEach(async () => {
    resetThrottle(app);
    await db.auditEntry.deleteMany();
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.approvalPolicy.deleteMany();
    await db.fleetEnvironment.deleteMany();
  });

  it('AC-1: POST answers 201 with the environment, versionField version and version null', async () => {
    const target = await repo();

    const body = data<EnvironmentBody>(await create(bodyOf(target.id, { name: 'prod' })).expect(201));

    expect(body).toMatchObject({
      repoId: target.id, repo: `acme/${target.name}`, name: 'prod', url: ALLOWED_URL,
      versionField: 'version', version: null, readAt: null, releaseTag: null, watching: false,
    });
    expect(body.id).toEqual(expect.any(String));
  });

  it('AC-2: GET answers the environments by repo and then name, each with watching and releaseTag', async () => {
    const alpha = await repo({ owner: 'acme', name: 'alpha' });
    const zed = await repo({ owner: 'other', name: 'zed' });
    await db.fleetRepo.update({ where: { id: zed.id }, data: { releaseWatch: true } });
    await db.fleetRepoRelease.create({
      data: {
        repoId: zed.id, tag: 'v1.2.3', taggedAt: new Date('2026-01-01T00:00:00.000Z'),
        unreleasedCommits: 0, checkedAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    });
    await create(bodyOf(zed.id, { name: 'prod' })).expect(201);
    await create(bodyOf(alpha.id, { name: 'zebra' })).expect(201);
    await create(bodyOf(alpha.id, { name: 'alpha' })).expect(201);

    const body = data<EnvironmentList>(await list().expect(200));

    expect(body.environments.map((environment) => `${environment.repo} ${environment.name}`)).toEqual([
      'acme/alpha alpha',
      'acme/alpha zebra',
      'other/zed prod',
    ]);
    const watched = body.environments.find((environment) => environment.repo === 'other/zed');
    expect(watched).toMatchObject({ watching: true, releaseTag: 'v1.2.3' });
    const unwatched = body.environments.find((environment) => environment.repo === 'acme/alpha');
    expect(unwatched).toMatchObject({ watching: false, releaseTag: null });
  });

  it('AC-3: GET leaves out an environment of a deleted project', async () => {
    const deleted = await db.project.create({
      data: { name: 'gone', slug: `gone-${++seq}`, key: `G${seq}`, deletedAt: new Date() },
    });
    const goneRepo = await repo({ projectId: deleted.id, name: 'gone-app' });
    const kept = await createEnv();
    await db.fleetEnvironment.create({
      data: { repoId: goneRepo.id, name: 'prod', url: ALLOWED_URL, watchedFrom: new Date() },
    });

    const body = data<EnvironmentList>(await list().expect(200));

    expect(body.environments.map((environment) => environment.id)).toEqual([kept.body.id]);
  });

  it('AC-4: each of the four routes answers 403 to a user without its key', async () => {
    const { body: existing } = await createEnv();
    const target = await repo();

    await list(world.tokens.viewer).expect(403);
    await create(bodyOf(target.id), world.tokens.viewer).expect(403);
    await patch(existing.id, { name: 'renamed' }, world.tokens.viewer).expect(403);
    await remove(existing.id, world.tokens.viewer).expect(403);

    expect(await db.fleetEnvironment.count()).toBe(1);
    const after = data<EnvironmentList>(await list().expect(200));
    expect(after.environments.map((environment) => environment.name)).toEqual([existing.name]);
  });

  it('AC-5: POST with a private address answers 400 blocked_destination and stores nothing', async () => {
    const target = await repo();

    const res = await create(bodyOf(target.id, { url: BLOCKED_URL })).expect(400);

    expect(String(res.body.message)).toContain('blocked_destination');
    expect(await db.fleetEnvironment.count()).toBe(0);
  });

  it('AC-5: PATCH with a private address answers 400 blocked_destination and the stored address stays', async () => {
    const { body: existing } = await createEnv();

    const res = await patch(existing.id, { url: BLOCKED_URL }).expect(400);

    expect(String(res.body.message)).toContain('blocked_destination');
    expect((await stored(existing.id))?.url).toBe(ALLOWED_URL);
  });

  it('AC-6: PATCH and DELETE with an unknown id answer 404', async () => {
    const res = await patch('no-such-environment', { name: 'renamed' }).expect(404);
    expect(String(res.body.message)).toContain('Environment not found');

    await remove('no-such-environment').expect(404);
  });

  it('AC-7: under an approval policy a credential-bearing address answers 400 and stores no request', async () => {
    for (const key of [CREATE_KEY, UPDATE_KEY]) {
      await db.approvalPolicy.create({
        data: {
          selector: `*|${key}|type:AGENT`, projectId: null, permissionPattern: key, principalType: 'AGENT',
          mode: 'human', updatedByType: 'SYSTEM', updatedById: 'test',
        },
      });
    }
    const target = await repo();
    const { body: existing } = await createEnv();

    for (const url of ['https://user:secret@app.example.com/', 'user:secret@app.example.com']) {
      await create(bodyOf(target.id, { url }), agent.apiKey).expect(400);
    }
    await patch(existing.id, { url: 'https://user:secret@app.example.com/' }, agent.apiKey).expect(400);

    expect(await db.approvalRequest.count()).toBe(0);
    expect(await db.fleetEnvironment.count()).toBe(1);
    expect((await stored(existing.id))?.url).toBe(ALLOWED_URL);
  });

  it('AC-8: POST answers 400 for versionField a..b and for one with six names', async () => {
    const target = await repo();

    const emptySegment = await create(bodyOf(target.id, { versionField: 'a..b' })).expect(400);
    await create(bodyOf(target.id, { versionField: 'a.b.c.d.e.f' })).expect(400);

    // The message is the translated `fleet.environment.versionField` text, not the key itself.
    expect(String(emptySegment.body.message)).toContain('one to five names');
    expect(await db.fleetEnvironment.count()).toBe(0);
  });

  it('AC-9: POST answers 409 for a name the repository already has', async () => {
    const target = await repo();
    await create(bodyOf(target.id, { name: 'prod' })).expect(201);

    await create(bodyOf(target.id, { name: 'prod' })).expect(409);

    expect(await db.fleetEnvironment.count({ where: { repoId: target.id } })).toBe(1);
  });

  it('AC-10: POST answers 409 when 100 environments exist', async () => {
    const seeded = await repo();
    const target = await repo();
    await db.fleetEnvironment.createMany({
      data: Array.from({ length: ENVIRONMENTS_MAX }, (_, index) => ({
        repoId: seeded.id,
        name: `seeded-${String(index).padStart(3, '0')}`,
        url: ALLOWED_URL,
        watchedFrom: new Date('2027-03-01T00:00:00.000Z'),
      })),
    });

    await create(bodyOf(target.id, { name: 'one-too-many' })).expect(409);

    expect(await db.fleetEnvironment.count()).toBe(ENVIRONMENTS_MAX);
  });

  it('environments of a deleted project use up no quota, and its repository takes no new one', async () => {
    const deleted = await db.project.create({
      data: { name: 'gone', slug: `gone-${++seq}`, key: `G${seq}`, deletedAt: new Date() },
    });
    const goneRepo = await repo({ projectId: deleted.id, name: 'gone-quota-app' });
    const target = await repo();
    await db.fleetEnvironment.createMany({
      data: Array.from({ length: ENVIRONMENTS_MAX }, (_, index) => ({
        repoId: goneRepo.id, name: `gone-${index}`, url: ALLOWED_URL, watchedFrom: new Date(),
      })),
    });

    await create(bodyOf(target.id)).expect(201);
    await create(bodyOf(goneRepo.id, { name: 'hidden' })).expect(404);
  });

  it('AC-11: POST answers 422 with the reason github app required for a GitLab repository', async () => {
    const target = await repo({ provider: 'gitlab', githubInstallationId: null });

    const res = await create(bodyOf(target.id)).expect(422);

    expect(String(res.body.message)).toContain('github app required');
    expect(await db.fleetEnvironment.count()).toBe(0);
  });

  it('answers 404 for a repository that does not exist', async () => {
    const res = await create({ repoId: 'no-such-repo', name: 'prod', url: ALLOWED_URL }).expect(404);
    expect(String(res.body.message)).toContain('Fleet repository not found');
    expect(await db.fleetEnvironment.count()).toBe(0);
  });

  it('AC-12: PATCH with a new url clears version, readAt and behindSince and moves watchedFrom to now', async () => {
    const { body: existing } = await createEnv();
    await readEnvironment(existing.id);
    const watchedFrom = (await db.fleetEnvironment.findUniqueOrThrow({ where: { id: existing.id } })).watchedFrom;

    const before = Date.now();
    const body = data<EnvironmentBody>(await patch(existing.id, { url: OTHER_ALLOWED_URL }).expect(200));
    const after = Date.now();

    expect(body).toMatchObject({ url: OTHER_ALLOWED_URL, version: null, readAt: null });
    const row = await db.fleetEnvironment.findUniqueOrThrow({ where: { id: existing.id } });
    expect(row.version).toBeNull();
    expect(row.readAt).toBeNull();
    expect(row.behindSince).toBeNull();
    expect(row.watchedFrom.getTime()).toBeGreaterThanOrEqual(before);
    expect(row.watchedFrom.getTime()).toBeLessThanOrEqual(after);
    expect(row.watchedFrom.getTime()).not.toBe(watchedFrom.getTime());
  });

  it('AC-13: PATCH with a new name only keeps version, readAt, behindSince and watchedFrom', async () => {
    const { body: existing } = await createEnv();
    await readEnvironment(existing.id);
    const before = await db.fleetEnvironment.findUniqueOrThrow({ where: { id: existing.id } });

    const body = data<EnvironmentBody>(await patch(existing.id, { name: 'renamed' }).expect(200));

    expect(body).toMatchObject({ name: 'renamed', url: ALLOWED_URL, version: '0.6.0' });
    const row = await db.fleetEnvironment.findUniqueOrThrow({ where: { id: existing.id } });
    expect(row.version).toBe('0.6.0');
    expect(row.readAt?.toISOString()).toBe(before.readAt?.toISOString());
    expect(row.behindSince?.toISOString()).toBe(before.behindSince?.toISOString());
    expect(row.watchedFrom.toISOString()).toBe(before.watchedFrom.toISOString());
  });

  it('AC-14: DELETE answers 204 and the environment is gone', async () => {
    const { body: existing } = await createEnv();

    await remove(existing.id).expect(204);

    expect(await stored(existing.id)).toBeNull();
  });

  it('AC-15: each write records one audit entry with its key and no address in the summary', async () => {
    const target = await repo();
    const created = data<EnvironmentBody>(await create(bodyOf(target.id, { name: 'prod' })).expect(201));
    await patch(created.id, { url: OTHER_ALLOWED_URL, name: 'renamed' }).expect(200);
    await remove(created.id).expect(204);

    for (const key of [CREATE_KEY, UPDATE_KEY, DELETE_KEY]) {
      const entries = await db.auditEntry.findMany({ where: { key, resourceId: created.id } });
      expect(entries, key).toHaveLength(1);
      expect(entries[0]).toMatchObject({ resourceType: 'fleet-environment', projectId: world.projectId });
      const serialised = JSON.stringify(entries[0]);
      expect(serialised).not.toContain('93.184.215');
    }
  });

  it('a versionField of five dotted names is accepted and stored', async () => {
    const target = await repo();

    const body = data<EnvironmentBody>(
      await create(bodyOf(target.id, { versionField: 'app.release-1_build.dot.name' })).expect(201),
    );

    expect(body.versionField).toBe('app.release-1_build.dot.name');
  });

  it('refuses a name or an address PostgreSQL cannot store, and stores nothing', async () => {
    const target = await repo();
    const { body: existing } = await createEnv();

    const nulName = await create(bodyOf(target.id, { name: 'pro\u0000d' })).expect(400);
    const nulUrl = await create(bodyOf(target.id, { url: 'https://93.184.215.14/version\u0000' })).expect(400);
    const badUnicode = await create(bodyOf(target.id, { name: 'pro\uD800d' })).expect(400);
    await patch(existing.id, { name: 'stag\u0000ing' }).expect(400);
    await patch(existing.id, { url: 'https://93.184.215.14/ver\u0000sion' }).expect(400);

    const message = 'Must not contain null characters or invalid Unicode';
    expect(String(nulName.body.message)).toContain(message);
    expect(String(nulUrl.body.message)).toContain(message);
    expect(String(badUnicode.body.message)).toContain(message);
    expect(await db.fleetEnvironment.count()).toBe(1);
    expect(await stored(existing.id)).toMatchObject({ name: existing.name, url: ALLOWED_URL });
  });

  it('trims the name and refuses one that is empty or longer than 80 characters', async () => {
    const target = await repo();

    const body = data<EnvironmentBody>(await create(bodyOf(target.id, { name: '  prod  ' })).expect(201));
    expect(body.name).toBe('prod');

    await create(bodyOf(target.id, { name: '   ' })).expect(400);
    await create(bodyOf(target.id, { name: 'x'.repeat(81) })).expect(400);
  });

  it('refuses an address longer than 500 characters and one that is not an http url', async () => {
    const target = await repo();

    await create(bodyOf(target.id, { url: `https://example.com/${'x'.repeat(500)}` })).expect(400);
    const notHttp = await create(bodyOf(target.id, { url: 'ftp://93.184.215.14/version' })).expect(400);

    // The message is the translated `fleet.environment.url` text, not the key itself.
    expect(String(notHttp.body.message)).toContain('http or https URL');
  });

  it('refuses a PATCH that sends null for a field, and stores nothing', async () => {
    const { body: existing } = await createEnv();

    await patch(existing.id, { name: null }).expect(400);
    await patch(existing.id, { url: null }).expect(400);

    expect((await stored(existing.id))?.name).toBe(existing.name);
  });

  it('a PATCH that changes nothing writes nothing and records no audit entry', async () => {
    const { body: existing } = await createEnv();

    const body = data<EnvironmentBody>(await patch(existing.id, { name: existing.name }).expect(200));

    expect(body).toMatchObject({ name: existing.name, url: ALLOWED_URL });
    expect(await db.auditEntry.count({ where: { key: UPDATE_KEY, resourceId: existing.id } })).toBe(0);
  });

  it('two concurrent PATCHes keep the address the first request named, whatever the second one wrote', async () => {
    const { body: existing } = await createEnv();
    const repository = app.get<IFleetEnvironmentRepository>(FLEET_ENVIRONMENT_REPOSITORY, { strict: false });
    let atSnapshot!: () => void;
    const snapshotRead = new Promise<void>((resolve) => { atSnapshot = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const find = repository.find.bind(repository);
    // The first request reads the row, then waits while a second one changes the address.
    const spy = vi.spyOn(repository, 'find').mockImplementationOnce(async (id) => {
      const found = await find(id);
      atSnapshot();
      await gate;
      return found;
    });
    try {
      const first = patch(existing.id, { name: 'production', url: ALLOWED_URL }).then((res) => res);
      await snapshotRead;
      await patch(existing.id, { url: OTHER_ALLOWED_URL }).expect(200);
      release();

      const res = await first;

      // The address the first request named is written again: its patch was recomputed from the
      // locked row, so the other request's address is not left in place silently.
      expect(res.status).toBe(200);
      expect(data<EnvironmentBody>(res)).toMatchObject({ name: 'production', url: ALLOWED_URL });
      expect(await stored(existing.id)).toMatchObject({ name: 'production', url: ALLOWED_URL });
    } finally {
      spy.mockRestore();
    }
  });

  it('a PATCH of versionField alone clears the read version and moves watchedFrom', async () => {
    const { body: existing } = await createEnv();
    await readEnvironment(existing.id);

    const body = data<EnvironmentBody>(await patch(existing.id, { versionField: 'build.version' }).expect(200));

    expect(body).toMatchObject({ versionField: 'build.version', version: null, readAt: null });
    const row = await db.fleetEnvironment.findUniqueOrThrow({ where: { id: existing.id } });
    expect(row.behindSince).toBeNull();
  });

  it('a PATCH onto a name another environment of the repository has answers 409', async () => {
    const target = await repo();
    await create(bodyOf(target.id, { name: 'prod' })).expect(201);
    const other = data<EnvironmentBody>(await create(bodyOf(target.id, { name: 'staging' })).expect(201));

    await patch(other.id, { name: 'prod' }).expect(409);

    expect((await stored(other.id))?.name).toBe('staging');
  });

  it('an approved request for an agent writes the environment once root approves it', async () => {
    const target = await repo();
    await db.approvalPolicy.create({
      data: {
        selector: `*|${CREATE_KEY}|type:AGENT`, projectId: null, permissionPattern: CREATE_KEY,
        principalType: 'AGENT', mode: 'human', updatedByType: 'SYSTEM', updatedById: 'test',
      },
    });

    const held = data<{ id: string; permissionKey: string; projectId: string | null }>(
      await create(bodyOf(target.id, { name: 'held' }), agent.apiKey).expect(202),
    );
    expect(held).toMatchObject({ permissionKey: CREATE_KEY, projectId: null });

    await request(server()).post(`/api/approvals/${held.id}/decisions`).set(auth(world.tokens.root))
      .send({ decision: 'approve' }).expect(200);

    expect(await db.fleetEnvironment.count({ where: { name: 'held' } })).toBe(1);
  });
});
