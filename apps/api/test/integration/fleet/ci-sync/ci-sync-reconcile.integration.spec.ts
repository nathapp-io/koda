/**
 * CI copies kept up to date through the outbox, on real Postgres: GitHub is an in-process HTTP server and
 * the store is the real adapter against an in-process OpenBao.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/ci-sync/ci-sync-reconcile.integration.spec.ts
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { NathApplication } from '@nathapp/nestjs-app';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { OutboxRelay } from '@nathapp/nestjs-outbox';
import { PrismaService } from '@nathapp/nestjs-prisma';
import sodium from 'libsodium-wrappers';
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { CiSyncSweeper } from '../../../../src/fleet/ci-sync/ci-sync.sweeper';
import { CiTargetQueue } from '../../../../src/fleet/ci-sync/ci-target.queue';
import { CiTargetReconciler } from '../../../../src/fleet/ci-sync/ci-target.reconciler';
import { GitHubCiSecretsClient } from '../../../../src/fleet/ci-sync/github-ci-secrets.client';
import { PrismaCiTargetRepository } from '../../../../src/fleet/ci-sync/prisma-ci-target.repository';
import { SecretTargetsService } from '../../../../src/fleet/ci-sync/secret-targets.service';
import { SecretsService } from '../../../../src/fleet/secrets/secrets.service';
import type { FakeOpenBao } from '../../../../src/fleet/secrets/store/test-helpers/fake-openbao';
import { asTestActor, fixtureDb, withTestActor } from '../../../helpers/action-context';
import { startFakeForge, type FakeForge } from '../../../helpers/fake-forge';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { resetDb } from '../../../helpers/reset-db';
import { bootSecretStoreApp, type SecretStoreApp } from '../../../helpers/secret-store-fixture';
import { canRunDbTests } from '../../../helpers/test-environment';
import { backendPid, waitForBlockedWrite } from '../../../helpers/wait-for-blocked-write';

const describeDb = canRunDbTests() ? describe : describe.skip;

const VALUE = 'sentinel-ci-value-0123456789';
const ROTATED = 'sentinel-ci-rotated-9876543210';
const MINTED = 'sentinel-minted-token';
const SECRETS = '/repos/acme/ci-app/actions/secrets';
const ELEVEN_MINUTES = 11 * 60_000;

describeDb('CI sync reconcile (PG)', () => {
  let app: NathApplication;
  let stores: SecretStoreApp;
  let bao: FakeOpenBao;
  let forge: FakeForge;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let repoId: string;
  let keys: { publicKey: Uint8Array; privateKey: Uint8Array };
  let sequence = 0;
  const logged: unknown[] = [];
  const copies = new Set<string>();
  const keyDir = mkdtempSync(join(tmpdir(), 'ci-sync-key-'));
  const previousEnv = { ...process.env };

  const system = <T>(fn: () => Promise<T>) => withTestActor({ type: 'SYSTEM', id: 'secret' }, fn);
  const tx = () => app.get<ITransactionManager>(TRANSACTION_MANAGER);
  const targetRow = (id: string) => db.secretCiTarget.findUniqueOrThrow({ where: { id } });
  const eventsOf = (targetId: string) =>
    db.outboxEvent.findMany({ where: { type: 'secret_ci_sync', eventId: targetId }, orderBy: { createdAt: 'asc' } });
  const activityOf = (secretId: string) =>
    db.fleetActivity.findMany({
      where: { entityId: secretId, action: { startsWith: 'secret.sync' } },
      orderBy: { createdAt: 'asc' },
    });
  const writes = (name: string) =>
    forge.requests.filter((r) => r.method === 'PUT' && r.path === `${SECRETS}/${name}`);
  const opened = (name: string): string => {
    const { encrypted_value: sealed } = writes(name)[writes(name).length - 1].body as { encrypted_value: string };
    const bytes = sodium.from_base64(sealed, sodium.base64_variants.ORIGINAL);
    return sodium.to_string(sodium.crypto_box_seal_open(bytes, keys.publicKey, keys.privateKey));
  };

  /** A STANDARD CI secret with one GitHub repository target, the way a route would leave them. */
  const addTarget = async () => {
    sequence += 1;
    const name = `DEPLOY_VALUE_${sequence}`;
    const secret = await asTestActor(app.get(SecretsService), { type: 'USER', id: world.ids.root })
      .createForProject(world.ids.root, world.projectId, {
        name, level: 'STANDARD', value: VALUE, deliveries: ['CI_SECRET'],
      });
    const target = await db.secretCiTarget.create({
      data: {
        secretId: secret.id, repoId, kind: 'GITHUB_REPO', name, nameLookup: name, createdById: world.ids.root,
      },
    });
    const url = `${SECRETS}/${name}`;
    forge.routes.set(`PUT ${url}`, () => { copies.add(name); return { status: 201 }; });
    forge.routes.set(`GET ${url}`, () => (copies.has(name)
      ? { status: 200, body: { name, updated_at: '2027-01-02T03:04:05Z' } }
      : { status: 404 }));
    forge.routes.set(`DELETE ${url}`, () => { copies.delete(name); return { status: 204 }; });
    return { id: target.id, name, secretId: secret.id };
  };
  const enqueue = (id: string) =>
    system(() => tx().run(() => app.get(CiTargetQueue).enqueue([{ id, repoId }])));
  /** One relay cycle with every waiting event due, as if its backoff had passed. */
  const relay = async () => {
    await db.outboxEvent.updateMany({ where: { status: 'pending' }, data: { nextAttemptAt: new Date(0) } });
    await app.get(OutboxRelay).dispatchPendingBatch();
  };

  beforeAll(async () => {
    await resetDb();
    await sodium.ready;
    keys = sodium.crypto_box_keypair();
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyFile = join(keyDir, 'app.pem');
    writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }));

    forge = await startFakeForge();
    process.env.GITHUB_API_URL = forge.url;
    process.env.GITHUB_APP_ID = '4242';
    process.env.GITHUB_APP_PRIVATE_KEY_FILE = keyFile;
    process.env.GITHUB_APP_SLUG = 'koda-fleet';
    stores = await bootSecretStoreApp();
    ({ app, fake: bao } = stores);
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), db);
    repoId = (await db.fleetRepo.create({
      data: {
        projectId: world.projectId, provider: 'github', owner: 'acme', name: 'ci-app', defaultBranch: 'main',
        githubInstallationId: BigInt(7), createdById: world.ids.root,
      },
    })).id;
  }, 90_000);

  beforeEach(() => {
    bao.setMode('ok');
    forge.routes.set('POST /app/installations/7/access_tokens', () =>
      ({ status: 201, body: { token: MINTED, expires_at: '2027-01-02T04:00:00Z' } }));
    forge.routes.set(`GET ${SECRETS}/public-key`, () => ({
      status: 200,
      body: { key_id: 'key-1', key: sodium.to_base64(keys.publicKey, sodium.base64_variants.ORIGINAL) },
    }));
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => { logged.push(args); });
    }
  });

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    await stores?.close();
    await forge?.close();
    rmSync(keyDir, { recursive: true, force: true });
    for (const key of ['GITHUB_API_URL', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY_FILE', 'GITHUB_APP_SLUG']) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  });

  it('writes the value to the forge from the event of a target', async () => {
    const target = await addTarget();
    await enqueue(target.id);

    await relay();

    expect(opened(target.name)).toBe(VALUE);
    expect(await targetRow(target.id)).toMatchObject({
      syncedVersion: 1, managed: true, lastError: null, leaseUntil: null,
    });
    expect((await eventsOf(target.id)).map((row) => [row.status, row.projectId])).toEqual([
      ['published', world.projectId],
    ]);
    expect((await activityOf(target.secretId)).map((row) => [row.action, row.actorType])).toEqual([
      ['secret.synced', 'SYSTEM'],
    ]);
    expect(await db.auditEntry.count({ where: { key: 'system.secret.ci-sync', resourceId: target.id } })).toBe(1);
  });

  it('catches up by the sweep after the store stayed locked longer than the retries', async () => {
    const target = await addTarget();
    await enqueue(target.id);
    bao.setMode('locked');

    for (let attempt = 0; attempt < 10; attempt += 1) await relay();

    expect((await eventsOf(target.id)).map((row) => row.status)).toEqual(['dead']);
    expect(await targetRow(target.id)).toMatchObject({ syncedVersion: null, lastError: 'store_unavailable' });
    expect((await activityOf(target.secretId)).map((row) => row.action)).toEqual(['secret.sync_failed']);
    expect(writes(target.name)).toHaveLength(0);

    bao.setMode('ok');
    // Too soon: the sweep leaves a recent failure to the retries.
    expect(await app.get(CiSyncSweeper).sweep(new Date())).toBe(0);
    expect(await app.get(CiSyncSweeper).sweep(new Date(Date.now() + ELEVEN_MINUTES))).toBeGreaterThanOrEqual(1);
    await relay();

    expect(opened(target.name)).toBe(VALUE);
    expect(await targetRow(target.id)).toMatchObject({ syncedVersion: 1, lastError: null, lastErrorAt: null });
    expect((await activityOf(target.secretId)).map((row) => row.action))
      .toEqual(['secret.sync_failed', 'secret.synced']);
  });

  it('stops retrying an outage after 2 minutes without filling the outbox, and recovers by the sweep', async () => {
    const target = await addTarget();
    await enqueue(target.id);
    bao.setMode('locked');
    await relay();
    expect((await eventsOf(target.id)).map((row) => row.status)).toEqual(['pending']);
    await db.secretCiTarget.update({
      where: { id: target.id }, data: { failingSince: new Date(Date.now() - 3 * 60_000) },
    });

    await relay();

    expect((await eventsOf(target.id)).map((row) => row.status)).toEqual(['published']);
    expect(await targetRow(target.id)).toMatchObject({ syncedVersion: null, lastError: 'store_unavailable' });
    // The outage goes on: the sweep makes one attempt, and its event is done with too.
    await app.get(CiSyncSweeper).sweep(new Date(Date.now() + ELEVEN_MINUTES));
    await relay();
    expect((await eventsOf(target.id)).map((row) => row.status)).toEqual(['published', 'published']);

    bao.setMode('ok');
    await app.get(CiSyncSweeper).sweep(new Date(Date.now() + ELEVEN_MINUTES));
    await relay();

    expect(opened(target.name)).toBe(VALUE);
    expect(await targetRow(target.id)).toMatchObject({ syncedVersion: 1, lastError: null, failingSince: null });
  });

  it('keeps a refusal as one fixed word, then removes its copy when the target is removed', async () => {
    const target = await addTarget();
    const url = `${SECRETS}/${target.name}`;
    const put = forge.routes.get(`PUT ${url}`) as () => { status: number };
    forge.routes.set(`PUT ${url}`, (req) => ({
      status: 403, body: { message: `refused ${req.headers.authorization} ${VALUE}` },
    }));
    await enqueue(target.id);
    await relay();

    expect(await targetRow(target.id)).toMatchObject({ lastError: 'permission_missing', syncedVersion: null });
    expect((await eventsOf(target.id)).map((row) => row.status)).toEqual(['published']);

    forge.routes.set(`PUT ${url}`, put);
    await enqueue(target.id);
    await relay();
    expect(copies.has(target.name)).toBe(true);

    await db.secretCiTarget.update({ where: { id: target.id }, data: { removing: true, revision: { increment: 1 } } });
    await enqueue(target.id);
    await relay();

    expect(copies.has(target.name)).toBe(false);
    expect(await db.secretCiTarget.findUnique({ where: { id: target.id } })).toBeNull();
    expect((await eventsOf(target.id)).map((row) => row.status)).toEqual(['published', 'published', 'published']);
  });

  it('keeps the forge in step through a rotation, a disable, an enable and a delete', async () => {
    const target = await addTarget();
    await enqueue(target.id);
    await relay();
    const secrets = asTestActor(app.get(SecretsService), { type: 'USER', id: world.ids.root });
    const change = (patch: { value?: string; disabled?: boolean }) =>
      secrets.updateForProject(world.ids.root, world.projectId, target.secretId, patch);

    await change({ value: ROTATED });
    // The write answers before anything reaches the forge.
    expect(writes(target.name)).toHaveLength(1);
    await relay();
    expect(opened(target.name)).toBe(ROTATED);
    expect(await targetRow(target.id)).toMatchObject({ revision: 2, syncedRevision: 2, syncedVersion: 2 });

    await change({ disabled: true });
    await relay();
    expect(copies.has(target.name)).toBe(false);
    expect(await targetRow(target.id)).toMatchObject({ revision: 3, managed: false, syncedRevision: null });

    await change({ disabled: false });
    await relay();
    expect(copies.has(target.name)).toBe(true);
    expect(opened(target.name)).toBe(ROTATED);
    expect(await targetRow(target.id)).toMatchObject({ revision: 4, syncedRevision: 4, syncedVersion: 2 });

    await secrets.removeForProject(world.ids.root, world.projectId, target.secretId);
    await relay();
    expect(copies.has(target.name)).toBe(false);
    expect(await db.secretCiTarget.findUnique({ where: { id: target.id } })).toBeNull();
  });

  it('records a first push that replaces a copy while a secret write holds the secret row', async () => {
    const target = await addTarget();
    await db.secretCiTarget.update({ where: { id: target.id }, data: { replaceExisting: true } });
    const gate = () => {
      let open: () => void = () => undefined;
      const opened = new Promise<void>((resolve) => { open = resolve; });
      return { open: () => open(), opened };
    };
    const atForge = gate();
    const forgeAnswers = gate();
    const holdsSecret = gate();
    const touchNow = gate();
    const client = app.get(GitHubCiSecretsClient);
    const put = client.put.bind(client);
    vi.spyOn(client, 'put').mockImplementation(async (...args) => {
      atForge.open();
      await forgeAnswers.opened;
      return put(...args);
    });
    const targets = app.get(SecretTargetsService, { strict: false });
    const touch = targets.touch.bind(targets);
    vi.spyOn(targets, 'touch').mockImplementation(async (secretId) => {
      holdsSecret.open();
      await touchNow.opened;
      return touch(secretId);
    });
    const secrets = asTestActor(app.get(SecretsService), { type: 'USER', id: world.ids.root });

    const recording = system(() => app.get(CiTargetReconciler).reconcile(target.id));
    await atForge.opened;
    const write = secrets.updateForProject(world.ids.root, world.projectId, target.secretId, { disabled: true });
    await holdsSecret.opened;
    forgeAnswers.open();
    // Long enough for the record to finish, or to get stuck behind the secret row.
    await Promise.race([recording.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 500))]);
    touchNow.open();

    expect((await Promise.allSettled([recording, write])).map((result) => result.status))
      .toEqual(['fulfilled', 'fulfilled']);
    expect(await targetRow(target.id)).toMatchObject({
      revision: 2, syncedRevision: 1, replaceExisting: false, lastError: null,
    });
  }, 30_000);

  it('lets one of two reconcilers work; the other throws and writes nothing', async () => {
    const target = await addTarget();
    const client = app.get(GitHubCiSecretsClient);
    const put = client.put.bind(client);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let enter: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const spy = vi.spyOn(client, 'put').mockImplementation(async (...args) => {
      enter();
      await gate;
      return put(...args);
    });
    const reconcile = () => system(() => app.get(CiTargetReconciler).reconcile(target.id));

    const runs = [reconcile(), reconcile()].map((run) => run.then(() => 'done', (error: Error) => error.message));
    // The winner is held at the forge, so the first to settle is the other one.
    expect(await Promise.race(runs)).toBe('ci target is busy');
    await entered;
    const held = await targetRow(target.id);
    release();

    expect((await Promise.all(runs)).sort()).toEqual(['ci target is busy', 'done']);
    expect(held).toMatchObject({ managed: true, syncedVersion: null, lastError: null });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(writes(target.name)).toHaveLength(1);
    expect((await activityOf(target.secretId)).map((row) => row.action)).toEqual(['secret.synced']);
    expect(await targetRow(target.id)).toMatchObject({ syncedVersion: 1, leaseUntil: null });
  });

  it('makes a second transaction wait in lockById until the first one ends', async () => {
    const target = await addTarget();
    const prisma = app.get<PrismaService<PrismaClient>>(PrismaService);
    const repository = new PrismaCiTargetRepository(tx(), prisma);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let holding: (pid: number) => void = () => undefined;
    const holderPid = new Promise<number>((resolve) => { holding = resolve; });

    const first = system(() => tx().run(async () => {
      await repository.lockById(target.id);
      holding(await backendPid(prisma.client));
      await gate;
      await repository.patch(target.id, { revision: 2 });
    }));
    const pid = await holderPid;
    const second = system(() => tx().run(() => repository.lockById(target.id)));
    try {
      await waitForBlockedWrite(db, pid, second, 'the second lockById');
    } finally {
      release();
    }

    await first;
    expect(await second).toMatchObject({ revision: 2 });
  });

  describe('a repo whose project is deleted', () => {
    const secrets = () => asTestActor(app.get(SecretsService), { type: 'USER', id: world.ids.root });

    const repoOf = async (name: string) => {
      sequence += 1;
      const project = await db.project.create({
        data: { name: `Gone ${sequence}`, slug: `gone-${sequence}`, key: `G${sequence}` },
      });
      const repo = await db.fleetRepo.create({
        data: {
          projectId: project.id, provider: 'github', owner: 'acme', name: `${name}-${sequence}`,
          defaultBranch: 'main', githubInstallationId: BigInt(7), createdById: world.ids.root,
        },
      });
      return { id: repo.id, projectId: project.id, path: `/repos/acme/${repo.name}/actions/secrets` };
    };
    const softDelete = (projectId: string) =>
      db.project.update({ where: { id: projectId }, data: { deletedAt: new Date() } });
    const forgeAt = (path: string, name: string) => {
      const url = `${path}/${name}`;
      forge.routes.set(`GET ${path}/public-key`, () => ({
        status: 200,
        body: { key_id: 'key-1', key: sodium.to_base64(keys.publicKey, sodium.base64_variants.ORIGINAL) },
      }));
      forge.routes.set(`PUT ${url}`, () => { copies.add(url); return { status: 201 }; });
      forge.routes.set(`GET ${url}`, () => (copies.has(url)
        ? { status: 200, body: { name, updated_at: '2027-01-02T03:04:05Z' } }
        : { status: 404 }));
      forge.routes.set(`DELETE ${url}`, () => { copies.delete(url); return { status: 204 }; });
    };
    const requestsAt = (url: string) => forge.requests.filter((r) => r.path === url).map((r) => r.method);

    /** A GLOBAL secret with one target in a live project's repo and one in another, both written. */
    const twoCopies = async () => {
      sequence += 1;
      const name = `SPREAD_VALUE_${sequence}`;
      const live = await repoOf('live');
      const gone = await repoOf('gone');
      const secret = await secrets().createGlobal(world.ids.root, {
        name, level: 'STANDARD', value: VALUE, deliveries: ['CI_SECRET'],
      });
      const add = async (repo: typeof live) => {
        forgeAt(repo.path, name);
        const { id } = await db.secretCiTarget.create({
          data: {
            secretId: secret.id, repoId: repo.id, kind: 'GITHUB_REPO', name, nameLookup: name,
            createdById: world.ids.root, globalSecret: true,
          },
        });
        await system(() => tx().run(() => app.get(CiTargetQueue).enqueue([{ id, repoId: repo.id }])));
        return { id, url: `${repo.path}/${name}`, projectId: repo.projectId };
      };
      const targets = { secretId: secret.id, live: await add(live), gone: await add(gone) };
      await relay();
      await relay();
      expect([copies.has(targets.live.url), copies.has(targets.gone.url)]).toEqual([true, true]);
      return targets;
    };
    const change = (secretId: string, patch: { value?: string; disabled?: boolean }) =>
      secrets().updateGlobal(world.ids.root, secretId, patch);

    it('writes a rotation to the live project only, flags the other once and never queues it again', async () => {
      const { secretId, live, gone } = await twoCopies();
      await softDelete(gone.projectId);
      const before = requestsAt(gone.url);

      await change(secretId, { value: ROTATED });
      await relay();
      await relay();

      expect(requestsAt(live.url).filter((method) => method === 'PUT')).toHaveLength(2);
      expect(requestsAt(gone.url)).toEqual(before);
      expect(await targetRow(live.id)).toMatchObject({ syncedVersion: 2, lastError: null });
      expect(await targetRow(gone.id)).toMatchObject({
        lastError: 'project_deleted', managed: true, syncedVersion: 1, syncedRevision: 1, leaseUntil: null,
      });
      expect((await activityOf(secretId)).filter((row) => row.action === 'secret.sync_failed')).toHaveLength(1);
      const queued = (await eventsOf(gone.id)).length;
      await app.get(CiSyncSweeper).sweep(new Date(Date.now() + ELEVEN_MINUTES));
      expect(await eventsOf(gone.id)).toHaveLength(queued);
    });

    it('leaves a copy that is up to date as it is', async () => {
      const { gone } = await twoCopies();
      await softDelete(gone.projectId);
      const before = requestsAt(gone.url);

      await system(() => app.get(CiTargetReconciler).reconcile(gone.id));

      expect(requestsAt(gone.url)).toEqual(before);
      expect(await targetRow(gone.id)).toMatchObject({ lastError: null, syncedVersion: 1 });
    });

    it.each([
      ['disabling', (id: string) => change(id, { disabled: true })],
      ['deleting', (id: string) => secrets().removeGlobal(world.ids.root, id)],
    ])('removes the copy there on %s the global secret', async (_case, withdraw) => {
      const { secretId, gone } = await twoCopies();
      await softDelete(gone.projectId);

      await withdraw(secretId);
      await relay();
      await relay();

      expect(copies.has(gone.url)).toBe(false);
    });

    it('stops retrying once the project is deleted between two attempts', async () => {
      const { secretId, gone } = await twoCopies();
      await change(secretId, { value: ROTATED });
      bao.setMode('locked');
      const reconcile = () => system(() => app.get(CiTargetReconciler).reconcile(gone.id));
      await expect(reconcile()).rejects.toThrow('store_unavailable');
      await softDelete(gone.projectId);
      bao.setMode('ok');
      const before = requestsAt(gone.url);

      await reconcile();

      expect(requestsAt(gone.url)).toEqual(before);
      expect(await targetRow(gone.id)).toMatchObject({ lastError: 'project_deleted' });
    });
  });

  it('keeps no value and no token in logs, outbox, targets, activity or audit', async () => {
    const [events, targets, activity, audit] = await Promise.all([
      db.outboxEvent.findMany(), db.secretCiTarget.findMany(), db.fleetActivity.findMany(), db.auditEntry.findMany(),
    ]);
    expect(events.length).toBeGreaterThan(0);
    expect(targets.length).toBeGreaterThan(0);
    expect(activity.length).toBeGreaterThan(0);
    expect(audit.length).toBeGreaterThan(0);
    expect(logged.length).toBeGreaterThan(0);

    const kept = JSON.stringify({ logged, events, targets, activity, audit }, (_key, value: unknown) =>
      (typeof value === 'bigint' ? String(value) : value));
    for (const sentinel of [VALUE, ROTATED, MINTED, bao.token]) expect(kept).not.toContain(sentinel);
  });
});
