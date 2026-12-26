/**
 * The routes that manage CI targets and GitLab sync tokens, over HTTP on real Postgres. GitHub is an
 * in-process HTTP server, the store is the real adapter against an in-process OpenBao and the GitLab token
 * check is stubbed: no forge is called.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/ci-sync/ci-targets-routes.integration.spec.ts
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { Logger } from '@nestjs/common';
import type { NathApplication } from '@nathapp/nestjs-app';
import { OutboxRelay } from '@nathapp/nestjs-outbox';
import sodium from 'libsodium-wrappers';
import { grantKeys } from '../../../../src/approvals/test-helpers/approval-fixtures';
import { AuditRecorder } from '../../../../src/audit/audit-recorder.service';
import { CiSyncError } from '../../../../src/fleet/ci-sync/ci-forge';
import { CiTargetQueue } from '../../../../src/fleet/ci-sync/ci-target.queue';
import { GitLabCiVariablesClient } from '../../../../src/fleet/ci-sync/gitlab-ci-variables.client';
import { PrismaCiTargetRepository } from '../../../../src/fleet/ci-sync/prisma-ci-target.repository';
import { PermissionCache } from '../../../../src/permissions/permission-cache';
import { grantRole } from '../../../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb } from '../../../helpers/action-context';
import { apiSentence } from '../../../helpers/api-sentence';
import { startFakeForge, type FakeForge } from '../../../helpers/fake-forge';
import { rosterFleetAgent, seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { data, resetThrottle, TEST_PASSWORD } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { bootSecretStoreApp, type SecretStoreApp } from '../../../helpers/secret-store-fixture';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeDb = canRunDbTests() ? describe : describe.skip;

const VALUE = 'sentinel-target-value-0123456789';
const SYNC_TOKEN = 'sentinel-route-sync-token';
const MINTED = 'sentinel-route-minted-token';
const PROJECT = '/api/projects/web/secrets';
const GLOBAL = '/api/fleet/secrets';
const PUSHED = '2027-01-02T03:04:05Z';

interface Target {
  id: string;
  repoId: string;
  repo: string;
  kind: string;
  environment: string;
  name: string;
  protected: boolean;
  replaceExisting: boolean;
  state: string;
  version: number | null;
  failure: string | null;
  failureTemporary: boolean | null;
  changedOutside: boolean | null;
}

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

const proof = { password: TEST_PASSWORD };

describeDb('CI target and sync token routes (PG)', () => {
  let app: NathApplication;
  let stores: SecretStoreApp;
  let forge: FakeForge;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let gitlabRepoId: string;
  let secondRepoId: string;
  let keys: { publicKey: Uint8Array; privateKey: Uint8Array };
  let sequence = 0;
  const answered: unknown[] = [];
  const logged: unknown[] = [];
  const keyDir = mkdtempSync(join(tmpdir(), 'ci-routes-key-'));
  const previousEnv = { ...process.env };

  const call = async (method: Method, url: string, body?: object, token = world.tokens.root) => {
    resetThrottle(app);
    const pending = request(app.getHttpServer())[method](url).set({ Authorization: `Bearer ${token}` });
    const response = await (body ? pending.send(body) : pending);
    answered.push(response.body);
    return response;
  };
  /** `viewer` also holds the project-admin role on `web`. */
  const asAdmin = (method: Method, url: string, body?: object) => call(method, url, body, world.tokens.viewer);

  const createSecret = async (over: Record<string, unknown> = {}, base = PROJECT) => {
    sequence += 1;
    const response = await call('post', base, {
      name: `TARGET_VALUE_${sequence}`, level: 'STANDARD', value: VALUE, deliveries: ['CI_SECRET'], ...proof, ...over,
    });
    expect(response.status).toBe(201);
    return data<{ id: string; name: string }>(response);
  };
  const add = (secretId: string, over: Record<string, unknown> = {}, base = PROJECT) =>
    call('post', `${base}/${secretId}/targets`, { repoId: world.repoId, kind: 'GITHUB_REPO', ...proof, ...over });
  const added = async (secretId: string, over: Record<string, unknown> = {}, base = PROJECT) => {
    const response = await add(secretId, over, base);
    expect(response.status).toBe(201);
    return data<Target>(response);
  };
  const targetsOf = async (secretId: string, base = PROJECT) =>
    data<Target[]>(await call('get', `${base}/${secretId}/targets`));
  const removeTarget = (secretId: string, targetId: string, over: Record<string, unknown> = {}, base = PROJECT) =>
    call('delete', `${base}/${secretId}/targets/${targetId}`, { ...proof, ...over });
  const tokenUrl = (repoId: string, slug = 'web') => `/api/projects/${slug}/fleet/repos/${repoId}/ci-token`;
  const eventsOf = (targetId: string) => db.outboxEvent.count({ where: { type: 'secret_ci_sync', eventId: targetId } });
  const relay = async () => {
    await db.outboxEvent.updateMany({ where: { status: 'pending' }, data: { nextAttemptAt: new Date(0) } });
    await app.get(OutboxRelay).dispatchPendingBatch();
  };
  const message = (path: string[]) => apiSentence('fleet', path);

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
    app = stores.app;
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), db);
    await grantRole(db, { type: 'USER', id: world.ids.viewer }, 'project-admin', world.projectId);

    const repo = { projectId: world.projectId, defaultBranch: 'main', createdById: world.ids.root };
    secondRepoId = (await db.fleetRepo.create({
      data: { ...repo, provider: 'github', owner: 'acme', name: 'second', githubInstallationId: BigInt(77) },
    })).id;
    gitlabRepoId = (await db.fleetRepo.create({
      data: { ...repo, provider: 'gitlab', host: 'https://gitlab.example.com', owner: 'group', name: 'lab' },
    })).id;
    await db.fleetRepoGitlabCredential.create({
      data: {
        repoId: gitlabRepoId, gitlabProjectId: 41, encryptedReadToken: 'opaque', encryptedWriteToken: 'opaque',
        readTokenUserId: 1, readTokenUsername: 'reader', writeTokenUserId: 2, writeTokenUsername: 'writer',
        writeTokenIsBot: true,
      },
    });
  }, 90_000);

  beforeEach(() => {
    stores.fake.setMode('ok');
    forge.routes.clear();
    forge.routes.set('POST /app/installations/77/access_tokens', () =>
      ({ status: 201, body: { token: MINTED, expires_at: '2027-01-02T04:00:00Z' } }));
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

  describe('who may use each route', () => {
    let secretId: string;
    let globalId: string;
    let targetId: string;
    let globalTargetId: string;
    let agentKey: string;
    let grantedAgentKey: string;

    /** Every route of the table, with the person who lacks its permission. */
    const routes = () => {
      const { dev, outsider, viewer } = world.tokens;
      const target = { repoId: world.repoId, kind: 'GITHUB_REPO' };
      return [
        { method: 'get', url: `${PROJECT}/${secretId}/targets`, lacking: outsider, proof: false },
        { method: 'post', url: `${PROJECT}/${secretId}/targets`, lacking: dev, proof: true, body: target },
        { method: 'delete', url: `${PROJECT}/${secretId}/targets/${targetId}`, lacking: dev, proof: true, body: {} },
        { method: 'post', url: `${PROJECT}/${secretId}/sync`, lacking: dev, proof: false },
        { method: 'get', url: tokenUrl(gitlabRepoId), lacking: outsider, proof: false },
        { method: 'put', url: tokenUrl(gitlabRepoId), lacking: dev, proof: true, body: { token: SYNC_TOKEN } },
        { method: 'delete', url: tokenUrl(gitlabRepoId), lacking: dev, proof: true, body: {} },
        // The GLOBAL routes are refused to a project admin.
        { method: 'get', url: `${GLOBAL}/${globalId}/targets`, lacking: viewer, proof: false },
        { method: 'post', url: `${GLOBAL}/${globalId}/targets`, lacking: viewer, proof: true, body: target },
        { method: 'delete', url: `${GLOBAL}/${globalId}/targets/${globalTargetId}`, lacking: viewer, proof: true, body: {} },
        { method: 'post', url: `${GLOBAL}/${globalId}/sync`, lacking: viewer, proof: false },
      ] as const;
    };
    const untouched = async () => {
      expect(await db.secretCiTarget.count({ where: { removing: false } })).toBe(2);
      expect(await db.fleetRepoCiCredential.count()).toBe(0);
    };

    beforeAll(async () => {
      await db.secretCiTarget.deleteMany();
      secretId = (await createSecret()).id;
      globalId = (await createSecret({}, GLOBAL)).id;
      targetId = (await added(secretId)).id;
      globalTargetId = (await added(globalId, {}, GLOBAL)).id;
      agentKey = (await seedFleetHttpAgent(app.getHttpServer(), world.tokens.root)).apiKey;
      const granted = await seedFleetHttpAgent(app.getHttpServer(), world.tokens.root);
      grantedAgentKey = granted.apiKey;
      await rosterFleetAgent(db, granted.id, world.projectId);
      const principal = { type: 'AGENT', id: granted.id } as const;
      await grantKeys(db, principal, ['project.secret.read', 'project.secret.update'], world.projectId);
      await grantKeys(db, principal, ['fleet.secret.read', 'fleet.secret.update'], null);
      // A member of the project whose role does not read secrets.
      await grantKeys(db, { type: 'USER', id: world.ids.outsider }, ['project.read'], world.projectId);
      await app.get(PermissionCache).invalidate();
      expect((await call('get', '/api/projects/web', undefined, world.tokens.outsider)).status).toBe(200);
    });
    afterAll(async () => { await db.secretCiTarget.deleteMany(); });

    it('refuses a member lacking the permission, before asking for a proof', async () => {
      for (const route of routes()) {
        const response = await call(route.method, route.url, 'body' in route ? route.body : undefined, route.lacking);

        expect([route.method, route.url, response.status]).toEqual([route.method, route.url, 403]);
        expect(response.body.message).not.toBe(apiSentence('auth', ['identityProofRequired', '40003']));
      }
      await untouched();
    });

    it('refuses an agent key without the permission', async () => {
      for (const route of routes()) {
        const response = await call(route.method, route.url, 'body' in route ? { ...route.body, ...proof } : undefined, agentKey);

        expect([route.method, route.url, response.status]).toEqual([route.method, route.url, 403]);
      }
      await untouched();
    });

    it('refuses an agent key that holds the permission wherever a proof is needed', async () => {
      for (const route of routes().filter((r) => r.proof)) {
        const response = await call(route.method, route.url, { ...('body' in route ? route.body : {}), ...proof }, grantedAgentKey);

        expect([route.method, route.url, response.status]).toEqual([route.method, route.url, 401]);
      }
      await untouched();
    });

    it('records a requested sync under the kind of caller, on both routes', async () => {
      for (const url of [`${PROJECT}/${secretId}/sync`, `${GLOBAL}/${globalId}/sync`]) {
        expect((await call('post', url, undefined, grantedAgentKey)).status).toBe(200);
      }

      const rows = await db.fleetActivity.findMany({
        where: { action: 'secret.sync_requested', entityId: { in: [secretId, globalId] } },
      });
      expect(rows.map((row) => row.actorType)).toEqual(['AGENT', 'AGENT']);
    });

    it('refuses every change without a proof', async () => {
      for (const route of routes().filter((r) => r.proof)) {
        const response = await call(route.method, route.url, 'body' in route ? route.body : {});

        expect([route.method, route.url, response.status]).toEqual([route.method, route.url, 403]);
        expect(response.body.message).toBe(apiSentence('auth', ['identityProofRequired', '40003']));
      }
      await untouched();
    });
  });

  describe('adding a target', () => {
    beforeEach(async () => { await db.secretCiTarget.deleteMany(); });

    it('takes the name of the secret, queues the target and records it', async () => {
      const secret = await createSecret();

      const target = await added(secret.id);

      expect(target).toMatchObject({
        repoId: world.repoId, repo: 'acme/app', kind: 'GITHUB_REPO', environment: '', name: secret.name,
        protected: false, replaceExisting: false, state: 'pending', version: null, failure: null,
        failureTemporary: null, changedOutside: null,
      });
      expect(await eventsOf(target.id)).toBe(1);
      expect(await db.fleetActivity.count({ where: { action: 'secret.target_added', entityId: secret.id } })).toBe(1);
      expect(await db.auditEntry.count({ where: { key: 'project.secret.update', resourceId: target.id } })).toBe(1);
      expect((await targetsOf(secret.id)).map(({ id }) => id)).toEqual([target.id]);
    });

    it('takes a GitHub environment, and a protected GitLab variable', async () => {
      const secret = await createSecret();

      const inEnvironment = await added(secret.id, { kind: 'GITHUB_ENVIRONMENT', environment: 'Production', name: 'OTHER' });
      const gitlab = await added(secret.id, {
        repoId: gitlabRepoId, kind: 'GITLAB_PROJECT', protected: true, replaceExisting: true,
      });

      expect(inEnvironment).toMatchObject({ environment: 'Production', name: 'OTHER', protected: false });
      expect(gitlab).toMatchObject({ environment: '*', protected: true, replaceExisting: true });
    });

    it('records on a GLOBAL route under the fleet key, and keeps a disabled secret off', async () => {
      const secret = await createSecret({}, GLOBAL);
      expect((await call('patch', `${GLOBAL}/${secret.id}`, { disabled: true, ...proof })).status).toBe(200);

      const target = await added(secret.id, { repoId: world.foreignRepoId }, GLOBAL);

      expect(target.state).toBe('off');
      expect(await db.auditEntry.count({ where: { key: 'fleet.secret.update', resourceId: target.id } })).toBe(1);
    });

    it('refuses a secret that is not delivered to CI', async () => {
      const secret = await createSecret({ deliveries: [] });
      const low = await createSecret({ level: 'LOW', deliveries: ['JOB_VARIABLE'] });

      for (const id of [secret.id, low.id]) {
        const response = await add(id);

        expect(response.status).toBe(409);
        expect(response.body.message).toBe(message(['secrets', 'notDeliverable', '409']));
      }
    });

    it('answers one 404 for a repo that is unknown, of another project or outside the scope', async () => {
      const inProject = await createSecret();
      const inRepo = await createSecret({ repoId: world.repoId });

      const unknown = await add(inProject.id, { repoId: 'no-such-repo' });
      const foreign = await add(inProject.id, { repoId: world.foreignRepoId });
      const outside = await add(inRepo.id, { repoId: secondRepoId });

      expect(unknown.status).toBe(404);
      expect(unknown.body.message).toBe(message(['repos', '404']));
      expect([foreign.status, foreign.body]).toEqual([404, unknown.body]);
      expect([outside.status, outside.body]).toEqual([404, unknown.body]);
      expect(await db.secretCiTarget.count()).toBe(0);
    });

    it('lets a GLOBAL secret reach any repo, and answers the same 404 for an unknown one', async () => {
      const secret = await createSecret({}, GLOBAL);

      expect((await add(secret.id, { repoId: world.foreignRepoId }, GLOBAL)).status).toBe(201);
      expect((await add(secret.id, { repoId: 'no-such-repo' }, GLOBAL)).status).toBe(404);
    });

    it("does not show a GLOBAL secret, or another project's, on a project route", async () => {
      const global = await createSecret({}, GLOBAL);
      const own = await createSecret();

      expect((await add(global.id)).status).toBe(404);
      expect((await call('get', `${PROJECT}/${global.id}/targets`)).status).toBe(404);
      expect((await call('post', `${PROJECT}/${global.id}/sync`)).status).toBe(404);
      expect((await call('get', `/api/projects/ops/secrets/${own.id}/targets`)).status).toBe(404);
      expect((await call('get', `${GLOBAL}/${own.id}/targets`)).status).toBe(404);
    });

    it.each([
      ['a GitLab kind on a GitHub repo', { kind: 'GITLAB_PROJECT' }],
      ['an environment kind with no environment', { kind: 'GITHUB_ENVIRONMENT' }],
      ['an empty environment', { kind: 'GITHUB_ENVIRONMENT', environment: '' }],
      ['an environment over 255 characters', { kind: 'GITHUB_ENVIRONMENT', environment: 'e'.repeat(256) }],
      ['an environment that is a dot', { kind: 'GITHUB_ENVIRONMENT', environment: '.' }],
      ['an environment that is two dots', { kind: 'GITHUB_ENVIRONMENT', environment: '..' }],
      ['an environment on a repository secret', { environment: 'production' }],
      ['a name of another shape', { name: 'not-a-name' }],
      ['a name GitHub reserves', { name: 'github_value' }],
      ['a null name', { name: null }],
      ['an unknown kind', { kind: 'OTHER' }],
    ])('refuses %s', async (_label, over) => {
      const secret = await createSecret();

      expect((await add(secret.id, over)).status).toBe(400);
      expect(await db.secretCiTarget.count()).toBe(0);
    });

    it.each([
      ['a given name', {}, { name: 'node_options' }],
      ['the secret\'s own name', { name: 'NODE_OPTIONS' }, {}],
    ])('refuses on GitLab a name that changes how CI jobs run: %s', async (_label, own, over) => {
      const secret = await createSecret(own);

      const response = await add(secret.id, { repoId: gitlabRepoId, kind: 'GITLAB_PROJECT', ...over });

      expect([response.status, response.body.message])
        .toEqual([400, message(['secrets', 'targetNameReserved', '-2']).replace('{property}', 'name')]);
      expect(await db.secretCiTarget.count()).toBe(0);
    });

    it('refuses a GitHub kind on a GitLab repo', async () => {
      const secret = await createSecret();

      expect((await add(secret.id, { repoId: gitlabRepoId })).status).toBe(400);
    });

    it('takes at most 50 targets that are not being removed', async () => {
      const secret = await createSecret();
      await db.secretCiTarget.createMany({
        data: Array.from({ length: 50 }, (_, index) => ({
          secretId: secret.id, repoId: secondRepoId, kind: 'GITHUB_REPO', name: `N${index}`, nameLookup: `N${index}`,
          createdById: world.ids.root,
        })),
      });

      const full = await add(secret.id);
      await db.secretCiTarget.updateMany({ where: { name: 'N0' }, data: { removing: true } });
      const roomAgain = await add(secret.id);

      expect(full.status).toBe(409);
      expect(full.body.message).toBe(message(['secrets', 'tooManyTargets', '409']));
      expect(roomAgain.status).toBe(201);
    });

    it('gives the last place under the limit to one of two adds at once', async () => {
      const secret = await createSecret();
      await db.secretCiTarget.createMany({
        data: Array.from({ length: 49 }, (_, index) => ({
          secretId: secret.id, repoId: secondRepoId, kind: 'GITHUB_REPO', name: `N${index}`, nameLookup: `N${index}`,
          createdById: world.ids.root,
        })),
      });
      // Both would count 49 if the second did not wait for the first.
      const count = PrismaCiTargetRepository.prototype.countLiveBySecret;
      vi.spyOn(PrismaCiTargetRepository.prototype, 'countLiveBySecret').mockImplementation(async function slow(
        this: PrismaCiTargetRepository, ...args: Parameters<typeof count>
      ) {
        const counted = await count.apply(this, args);
        await new Promise((resolve) => setTimeout(resolve, 300));
        return counted;
      });

      const responses = await Promise.all([add(secret.id, { name: 'LAST_A' }), add(secret.id, { name: 'LAST_B' })]);

      expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(responses.find((r) => r.status === 409)?.body.message)
        .toBe(message(['secrets', 'tooManyTargets', '409']));
      expect(await db.secretCiTarget.count({ where: { secretId: secret.id } })).toBe(50);
    });

    it.each([
      ['queueing', () => vi.spyOn(CiTargetQueue.prototype, 'enqueue').mockRejectedValue(new Error('queue down'))],
      ['the audit write', () => vi.spyOn(AuditRecorder.prototype, 'record').mockRejectedValue(new Error('audit down'))],
    ])('leaves no target and no event when %s fails', async (_label, breakIt) => {
      const secret = await createSecret();
      const events = await db.outboxEvent.count({ where: { type: 'secret_ci_sync' } });
      breakIt();

      const response = await add(secret.id);

      expect(response.status).toBe(500);
      expect(await db.secretCiTarget.count()).toBe(0);
      expect(await db.outboxEvent.count({ where: { type: 'secret_ci_sync' } })).toBe(events);
    });

    it('refuses a taken destination without saying who holds it', async () => {
      const holder = await createSecret({ name: 'HELD_VALUE' }, GLOBAL);
      await added(holder.id, {}, GLOBAL);
      const other = await createSecret();

      // GitHub names are case-insensitive.
      const response = await add(other.id, { name: 'held_value' });

      expect(response.status).toBe(409);
      expect(response.body.message).toBe(message(['secrets', 'targetTaken', '409']));
      expect(JSON.stringify(response.body)).not.toContain(holder.id);
      expect(JSON.stringify(response.body)).not.toContain('HELD_VALUE');
    });

    /** A row of `secretId` whose removal is pending, with a copy of koda's on the forge when `managed`. */
    const leaving = (id: string, data: Record<string, unknown> = {}) => db.secretCiTarget.update({
      where: { id },
      data: {
        managed: true, removing: true, syncedVersion: 1, syncedRevision: 1, lastError: 'provider_error',
        lastErrorAt: new Date(), failedRevision: 1, ...data,
      },
    });
    const takeOver = (secretId: string) => asAdmin('post', `${PROJECT}/${secretId}/targets`, {
      repoId: world.repoId, kind: 'GITHUB_REPO', name: 'reused_value', replaceExisting: true, ...proof,
    });
    const reused = async (response: Awaited<ReturnType<typeof takeOver>>, rowId: string, secretId: string, managed: boolean) => {
      expect(response.status).toBe(201);
      expect(data<Target>(response))
        .toMatchObject({ id: rowId, name: 'reused_value', state: 'pending', failure: null, version: null });
      expect(await db.secretCiTarget.findUniqueOrThrow({ where: { id: rowId } })).toMatchObject({
        secretId, removing: false, managed, replaceExisting: true, revision: 2,
        createdById: world.ids.viewer, lastError: null, lastErrorAt: null, failedRevision: null,
      });
      expect(await db.secretCiTarget.count()).toBe(1);
    };

    it('takes over a row being removed that holds no copy of koda\'s', async () => {
      const first = await createSecret({}, GLOBAL);
      const row = await added(first.id, { name: 'REUSED_VALUE' }, GLOBAL);
      await leaving(row.id, { managed: false });
      const second = await createSecret();

      await reused(await takeOver(second.id), row.id, second.id, false);
    });

    it('revives the row of the same secret that is still removing its copy', async () => {
      const secret = await createSecret();
      const row = await added(secret.id, { name: 'REUSED_VALUE' });
      await leaving(row.id);

      await reused(await takeOver(secret.id), row.id, secret.id, true);
    });

    it.each(['another secret', 'a deleted secret'])('refuses a row still removing the copy of %s', async (owner) => {
      const first = await createSecret({}, GLOBAL);
      const row = await added(first.id, { name: 'REUSED_VALUE' }, GLOBAL);
      await leaving(row.id, owner === 'a deleted secret' ? { secretId: null } : {});
      const before = await db.secretCiTarget.findUniqueOrThrow({ where: { id: row.id } });
      const second = await createSecret();

      const response = await takeOver(second.id);

      expect(response.status).toBe(409);
      expect(response.body.message).toBe(message(['secrets', 'targetStillRemoving', '409']));
      expect(JSON.stringify(response.body)).not.toContain(first.id);
      expect(await db.secretCiTarget.findUniqueOrThrow({ where: { id: row.id } })).toEqual(before);
    });

    it('gives one of two adds of one secret the destination and the other a 409', async () => {
      const secret = await createSecret();

      const responses = await Promise.all([add(secret.id), add(secret.id)]);

      expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await db.secretCiTarget.count()).toBe(1);
    });

    it('answers 409, not 500, when two secrets reach for a free destination at once', async () => {
      const first = await createSecret();
      const second = await createSecret();
      // Both look before either inserts.
      const find = PrismaCiTargetRepository.prototype.findByDestination;
      let arrived = 0;
      let open: () => void = () => undefined;
      const both = new Promise<void>((resolve) => { open = resolve; });
      vi.spyOn(PrismaCiTargetRepository.prototype, 'findByDestination').mockImplementation(async function paired(
        this: PrismaCiTargetRepository, ...args: Parameters<typeof find>
      ) {
        const found = await find.apply(this, args);
        arrived += 1;
        if (arrived === 2) open();
        await both;
        return found;
      });

      const responses = await Promise.all([add(first.id, { name: 'RACED' }), add(second.id, { name: 'RACED' })]);

      expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(responses.find((r) => r.status === 409)?.body.message).toBe(message(['secrets', 'targetTaken', '409']));
    });
  });

  describe('a repo of a deleted project', () => {
    let projectId: string;
    let repoId: string;

    beforeEach(async () => {
      await db.secretCiTarget.deleteMany();
      sequence += 1;
      projectId = (await db.project.create({
        data: { name: `Gone ${sequence}`, slug: `gone-${sequence}`, key: `G${sequence}` },
      })).id;
      repoId = (await db.fleetRepo.create({
        data: {
          projectId, provider: 'github', owner: 'acme', name: `gone-${sequence}`, defaultBranch: 'main',
          githubInstallationId: BigInt(77), createdById: world.ids.root,
        },
      })).id;
    });

    const softDelete = () => db.project.update({ where: { id: projectId }, data: { deletedAt: new Date() } });
    const rows = () => db.secretCiTarget.findMany();

    it.each([
      ['adding a target', null, {}],
      ['taking over a row being removed', { removing: true }, {}],
      ['replacing a copy', { lastError: 'already_exists' }, { replaceExisting: true }],
    ])('answers the 404 of an unknown repo to %s', async (_case, row, over) => {
      const secret = await createSecret({}, GLOBAL);
      if (row) {
        const target = await added(secret.id, { repoId }, GLOBAL);
        await db.secretCiTarget.update({ where: { id: target.id }, data: row });
      }
      await softDelete();
      const before = await rows();

      const unknown = await add(secret.id, { repoId: 'no-such-repo', ...over }, GLOBAL);
      const response = await add(secret.id, { repoId, ...over }, GLOBAL);

      expect(unknown.status).toBe(404);
      expect([response.status, response.body]).toEqual([404, unknown.body]);
      expect(await rows()).toEqual(before);
    });

    it('still lists and removes a target there', async () => {
      const secret = await createSecret({}, GLOBAL);
      const target = await added(secret.id, { repoId }, GLOBAL);
      await softDelete();

      expect((await targetsOf(secret.id, GLOBAL)).map(({ id }) => id)).toEqual([target.id]);
      expect((await removeTarget(secret.id, target.id, {}, GLOBAL)).status).toBe(200);
    });
  });

  describe('replacing a copy the forge already holds', () => {
    beforeEach(async () => { await db.secretCiTarget.deleteMany(); });

    const lab = () => ({ repoId: gitlabRepoId, kind: 'GITLAB_PROJECT' });
    const refusedCopy = async (secretId: string) => {
      const target = await added(secretId, lab());
      await db.secretCiTarget.update({
        where: { id: target.id }, data: { lastError: 'already_exists', lastErrorAt: new Date(), failedRevision: 1 },
      });
      return target;
    };
    const replace = (secretId: string, over: Record<string, unknown> = {}) =>
      add(secretId, { ...lab(), replaceExisting: true, ...over });

    it('takes consent on the row that failed, also at the limit, and records it as an add', async () => {
      const secret = await createSecret();
      const target = await refusedCopy(secret.id);
      await db.secretCiTarget.createMany({
        data: Array.from({ length: 49 }, (_, index) => ({
          secretId: secret.id, repoId: secondRepoId, kind: 'GITHUB_REPO', name: `R${index}`, nameLookup: `R${index}`,
          createdById: world.ids.root,
        })),
      });
      await db.outboxEvent.deleteMany();

      const response = await replace(secret.id, { protected: true });

      expect(response.status).toBe(201);
      expect(data<Target>(response)).toMatchObject({ id: target.id, replaceExisting: true, protected: true });
      expect(await db.secretCiTarget.findUniqueOrThrow({ where: { id: target.id } }))
        .toMatchObject({ replaceExisting: true, protected: true, revision: 2, managed: false });
      expect(await db.secretCiTarget.count()).toBe(50);
      expect(await eventsOf(target.id)).toBe(1);
      expect(await db.outboxEvent.count({ where: { type: 'fleet_ci_target_added' } })).toBe(1);
      expect(await db.fleetActivity.count({ where: { action: 'secret.target_added', entityId: secret.id } })).toBe(2);
      expect(await db.auditEntry.count({ where: { key: 'project.secret.update', resourceId: target.id } })).toBe(2);
    });

    it.each([
      ['consent is not given', {}, { replaceExisting: false }],
      ['the copy did not fail', { lastError: null }, {}],
      ['it failed for another reason', { lastError: 'token_invalid' }, {}],
      ['the copy is koda\'s', { managed: true }, {}],
    ])('answers 409 when %s', async (_case, row, body) => {
      const secret = await createSecret();
      const target = await refusedCopy(secret.id);
      await db.secretCiTarget.update({ where: { id: target.id }, data: row });

      const response = await replace(secret.id, body);

      expect(response.status).toBe(409);
      expect(response.body.message).toBe(message(['secrets', 'targetTaken', '409']));
      expect(await db.secretCiTarget.findUniqueOrThrow({ where: { id: target.id } }))
        .toMatchObject({ replaceExisting: false, revision: 1 });
    });

    it('answers 409 to another secret', async () => {
      const holder = await createSecret();
      await refusedCopy(holder.id);
      const other = await createSecret();

      expect((await replace(other.id, { name: holder.name })).status).toBe(409);
    });
  });

  describe('the CI state on the secrets list', () => {
    beforeEach(async () => { await db.secretCiTarget.deleteMany(); });

    interface Listed { id: string; ciTargets: Record<string, number> }

    it.each([PROJECT, GLOBAL])('counts each state as GET targets names it, on %s, with one read', async (base) => {
      const secret = await createSecret({}, base);
      const ids: string[] = [];
      for (const name of ['S1', 'S2', 'F', 'P', 'R']) ids.push((await added(secret.id, { name }, base)).id);
      const synced = { managed: true, syncedVersion: 1, syncedRevision: 1, syncedAt: new Date(PUSHED) };
      await db.secretCiTarget.updateMany({ where: { id: { in: [ids[0], ids[1]] } }, data: synced });
      await db.secretCiTarget.update({ where: { id: ids[2] }, data: { ...synced, lastError: 'already_exists' } });
      await db.secretCiTarget.update({ where: { id: ids[4] }, data: { removing: true } });
      const empty = await createSecret({}, base);
      const grouped = vi.spyOn(PrismaCiTargetRepository.prototype, 'groupStatesBySecrets');
      const listed = async () =>
        data<{ records: Listed[] }>(await call('get', `${base}?size=100`)).records;
      const statesOf = async () => {
        const states = (await targetsOf(secret.id, base)).map((target) => target.state);
        const count = (state: string) => states.filter((s) => s === state).length;
        return Object.fromEntries(['synced', 'pending', 'failed', 'off', 'removing'].map((s) => [s, count(s)]));
      };

      const records = await listed();

      expect(grouped).toHaveBeenCalledTimes(1);
      expect(records.find((r) => r.id === secret.id)?.ciTargets)
        .toEqual({ synced: 2, pending: 1, failed: 1, off: 0, removing: 1 });
      expect(records.find((r) => r.id === secret.id)?.ciTargets).toEqual(await statesOf());
      expect(records.find((r) => r.id === empty.id)?.ciTargets)
        .toEqual({ synced: 0, pending: 0, failed: 0, off: 0, removing: 0 });

      const disabled = await call('patch', `${base}/${secret.id}`, { disabled: true, ...proof });

      expect(data<Listed>(disabled).ciTargets).toEqual(await statesOf());
      expect((await listed()).find((r) => r.id === secret.id)?.ciTargets).toEqual(await statesOf());
    });
  });

  describe('removing a target', () => {
    beforeEach(async () => { await db.secretCiTarget.deleteMany(); });

    it('marks it for removal and queues it, and keepForgeCopy then drops it', async () => {
      const secret = await createSecret();
      const target = await added(secret.id);

      expect((await removeTarget(secret.id, target.id)).status).toBe(200);
      expect(await db.secretCiTarget.findUniqueOrThrow({ where: { id: target.id } }))
        .toMatchObject({ removing: true, revision: 2 });
      expect((await targetsOf(secret.id))[0].state).toBe('removing');
      expect(await eventsOf(target.id)).toBe(2);

      expect((await removeTarget(secret.id, target.id, { keepForgeCopy: true })).status).toBe(200);
      expect(await db.secretCiTarget.count()).toBe(0);
      expect(await db.fleetActivity.count({ where: { action: 'secret.target_removed', entityId: secret.id } })).toBe(2);
      expect(await db.auditEntry.count({ where: { resourceType: 'secret-ci-target', resourceId: target.id } })).toBe(3);
    });

    it('answers 404 for a target of another secret', async () => {
      const secret = await createSecret();
      const other = await createSecret();
      const target = await added(other.id);

      const response = await removeTarget(secret.id, target.id, { keepForgeCopy: true });

      expect(response.status).toBe(404);
      expect(response.body.message).toBe(message(['secrets', 'targetNotFound', '404']));
      expect(await db.secretCiTarget.count()).toBe(1);
    });

    it('drops a row koda wrote nothing to without a DELETE, keepForgeCopy or not', async () => {
      const secret = await createSecret();
      const target = await added(secret.id, { name: 'NEVER_WRITTEN' });
      await db.secretCiTarget.update({
        where: { id: target.id }, data: { lastError: 'already_exists', lastErrorAt: new Date(), failedRevision: 1 },
      });
      forge.requests.length = 0;
      // Only the removal's event is left, so that one relay cycle reaches it.
      await db.outboxEvent.deleteMany();

      expect((await removeTarget(secret.id, target.id, { keepForgeCopy: false })).status).toBe(200);
      await relay();

      expect(await db.secretCiTarget.count({ where: { id: target.id } })).toBe(0);
      expect(forge.requests.filter((r) => r.method === 'DELETE' || r.method === 'PUT')).toEqual([]);
    });

    it('refuses a null keepForgeCopy', async () => {
      const secret = await createSecret();
      const target = await added(secret.id);

      expect((await removeTarget(secret.id, target.id, { keepForgeCopy: null })).status).toBe(400);
    });
  });

  describe('state and changes made outside', () => {
    beforeEach(async () => { await db.secretCiTarget.deleteMany(); });

    const synced = { managed: true, syncedVersion: 1, syncedRevision: 1, syncedAt: new Date(PUSHED) };

    it('names each state, and says whether a failure is retried', async () => {
      const secret = await createSecret();
      const ids: string[] = [];
      for (const name of ['SYNCED', 'TEMPORARY', 'PERMANENT', 'PENDING']) ids.push((await added(secret.id, { name })).id);
      await db.secretCiTarget.update({ where: { id: ids[0] }, data: synced });
      await db.secretCiTarget.update({ where: { id: ids[1] }, data: { lastError: 'provider_error' } });
      await db.secretCiTarget.update({ where: { id: ids[2] }, data: { ...synced, lastError: 'already_exists' } });

      const listed = await targetsOf(secret.id);

      expect(listed.map((t) => [t.name, t.state, t.failureTemporary])).toEqual([
        ['SYNCED', 'synced', null], ['TEMPORARY', 'failed', true], ['PERMANENT', 'failed', false],
        ['PENDING', 'pending', null],
      ]);
      expect(JSON.stringify(listed)).not.toMatch(/leaseUntil|storeKey|storeId|managed/);
    });

    it("compares GitHub's time of change with koda's, for synced copies only", async () => {
      const secret = await createSecret();
      const written = { ...synced, forgeUpdatedAt: new Date(PUSHED) };
      for (const name of ['SAME', 'CHANGED', 'GONE', 'UNREADABLE', 'STALE']) {
        const { id } = await added(secret.id, { name });
        // STALE was written, and something has raised its revision since.
        await db.secretCiTarget.update({ where: { id }, data: { ...written, ...(name === 'STALE' && { revision: 2 }) } });
      }
      const gitlab = await added(secret.id, { repoId: gitlabRepoId, kind: 'GITLAB_PROJECT' });
      await db.secretCiTarget.update({ where: { id: gitlab.id }, data: synced });
      const secretsUrl = '/repos/acme/app/actions/secrets';
      forge.routes.set(`GET ${secretsUrl}/SAME`, () => ({ status: 200, body: { updated_at: PUSHED } }));
      forge.routes.set(`GET ${secretsUrl}/CHANGED`, () => ({ status: 200, body: { updated_at: '2027-01-03T00:00:00Z' } }));
      forge.routes.set(`GET ${secretsUrl}/UNREADABLE`, () => ({ status: 500 }));
      forge.routes.set(`GET ${secretsUrl}/STALE`, () => ({ status: 200, body: { updated_at: '2027-01-03T00:00:00Z' } }));
      const before = forge.requests.length;
      const reads = () => forge.requests.slice(before).filter((r) => r.method === 'GET').length;

      const listed = await targetsOf(secret.id);
      const readOnce = reads();
      const again = await targetsOf(secret.id);

      expect(listed.map((t) => t.changedOutside)).toEqual([false, true, true, null, null, null]);
      expect(readOnce).toBe(4);
      // Answered from memory: no second token or read.
      expect(again.map((t) => t.changedOutside)).toEqual(listed.map((t) => t.changedOutside));
      expect(reads()).toBe(readOnce);
    });

    it('answers within its time budget when GitHub does not', async () => {
      const secret = await createSecret();
      const { id } = await added(secret.id, { name: 'SLOW' });
      await db.secretCiTarget.update({ where: { id }, data: { ...synced, forgeUpdatedAt: new Date(PUSHED) } });
      forge.routes.set('GET /repos/acme/app/actions/secrets/SLOW', () =>
        ({ status: 200, body: { updated_at: PUSHED }, delayMs: 6_000 }));
      const started = Date.now();

      const [listed] = await targetsOf(secret.id);

      expect(listed).toMatchObject({ state: 'synced', changedOutside: null });
      expect(Date.now() - started).toBeLessThan(5_000);
    }, 20_000);
  });

  describe('sync', () => {
    beforeEach(async () => { await db.secretCiTarget.deleteMany(); });

    /** A repository secret on the fake GitHub: what was last sealed to it, and when. */
    const forgeCopy = (name: string) => {
      const url = '/repos/acme/app/actions/secrets';
      let held: { value: string; updatedAt: string } | null = null;
      forge.routes.set(`GET ${url}/public-key`, () => ({
        status: 200,
        body: { key_id: 'key-1', key: sodium.to_base64(keys.publicKey, sodium.base64_variants.ORIGINAL) },
      }));
      forge.routes.set(`GET ${url}/${name}`, () => (held
        ? { status: 200, body: { updated_at: held.updatedAt } }
        : { status: 404 }));
      forge.routes.set(`PUT ${url}/${name}`, (req) => {
        const { encrypted_value: sealed } = req.body as { encrypted_value: string };
        const bytes = sodium.from_base64(sealed, sodium.base64_variants.ORIGINAL);
        const value = sodium.to_string(sodium.crypto_box_seal_open(bytes, keys.publicKey, keys.privateKey));
        held = { value, updatedAt: PUSHED };
        return { status: 201 };
      });
      return {
        value: () => held?.value ?? null,
        editByHand: () => { held = { value: 'edited-by-hand', updatedAt: '2027-01-03T00:00:00Z' }; },
        deleteByHand: () => { held = null; },
      };
    };

    it.each([
      ['changed', 'editByHand'],
      ['deleted', 'deleteByHand'],
    ] as const)('writes a synced copy again after it was %s on the forge', async (label, byHand) => {
      const name = `BY_HAND_${label}`;
      const copy = forgeCopy(name);
      await db.outboxEvent.deleteMany();
      const secret = await createSecret();
      await added(secret.id, { name });
      await relay();
      expect(copy.value()).toBe(VALUE);

      copy[byHand]();
      expect((await targetsOf(secret.id))[0]).toMatchObject({ state: 'synced', changedOutside: true });
      expect((await call('post', `${PROJECT}/${secret.id}/sync`)).status).toBe(200);
      await relay();

      expect(copy.value()).toBe(VALUE);
      expect((await targetsOf(secret.id))[0]).toMatchObject({ state: 'synced', changedOutside: false, version: 1 });
    });

    it('raises the revision of live targets only, queues every target, and once in 30 seconds', async () => {
      const secret = await createSecret();
      const first = await added(secret.id);
      const leaving = await added(secret.id, { name: 'SECOND' });
      expect((await removeTarget(secret.id, leaving.id)).status).toBe(200);

      const response = await call('post', `${PROJECT}/${secret.id}/sync`);
      const again = await call('post', `${PROJECT}/${secret.id}/sync`);

      expect([response.status, data(response)]).toEqual([200, { queued: 2 }]);
      expect(again.status).toBe(429);
      expect(again.body.message).toBe(message(['secrets', 'syncTooSoon', '429']));
      expect(await eventsOf(first.id)).toBe(2);
      const revisionOf = async (id: string) => (await db.secretCiTarget.findUniqueOrThrow({ where: { id } })).revision;
      // The removal raised the second one; the sync did not.
      expect([await revisionOf(first.id), await revisionOf(leaving.id)]).toEqual([2, 2]);
      expect(await eventsOf(leaving.id)).toBe(3);
      expect(await db.fleetActivity.count({ where: { action: 'secret.sync_requested', entityId: secret.id } })).toBe(1);
      expect(await db.auditEntry.count({ where: { resourceType: 'secret', resourceId: secret.id, summary: { contains: 'CI sync' } } })).toBe(1);
    });

    it('leaves no trace of a global secret where a member of the repo\'s project looks', async () => {
      // The role of a plain member; `viewer` holds the project-admin role beside it.
      await grantRole(db, { type: 'USER', id: world.ids.outsider }, 'viewer', world.projectId);
      await app.get(PermissionCache).invalidate();
      await db.outboxEvent.deleteMany();
      await db.fleetActivity.deleteMany();
      await db.auditEntry.deleteMany();
      const control = await createSecret();
      await added(control.id, { name: 'CONTROL_COPY' });
      forgeCopy('HIDDEN_COPY');
      const secret = await createSecret({}, GLOBAL);
      const target = await added(secret.id, { name: 'HIDDEN_COPY' }, GLOBAL);
      await relay();
      expect((await call('post', `${GLOBAL}/${secret.id}/sync`)).status).toBe(200);
      await relay();
      forge.routes.set('PUT /repos/acme/app/actions/secrets/HIDDEN_COPY', () => ({ status: 403 }));
      expect((await call('patch', `${GLOBAL}/${secret.id}`, { value: `${VALUE}-2`, ...proof })).status).toBe(200);
      await relay();

      const seen = async (token: string) => {
        const activity = await call('get', '/api/fleet/activity?size=100', undefined, token);
        const dashboard = await call('get', '/api/projects/web/fleet/dashboard', undefined, token);
        expect([activity.status, dashboard.status]).toEqual([200, 200]);
        return JSON.stringify([activity.body, dashboard.body]);
      };
      const expectNoTrace = async () => {
        for (const token of [world.tokens.outsider, world.tokens.viewer]) {
          const text = await seen(token);
          expect(text).toContain(control.id);
          for (const trace of [secret.id, secret.name, target.id, 'HIDDEN_COPY']) expect(text).not.toContain(trace);
          // The audit view is the instance's only.
          expect((await call('get', '/api/audit', undefined, token)).status).toBe(403);
        }
      };
      await expectNoTrace();

      expect((await call('patch', `${GLOBAL}/${secret.id}`, { disabled: true, ...proof })).status).toBe(200);
      forge.routes.set('DELETE /repos/acme/app/actions/secrets/HIDDEN_COPY', () => ({ status: 204 }));
      await relay();
      expect((await removeTarget(secret.id, target.id, {}, GLOBAL)).status).toBe(200);
      await relay();
      expect(await db.secretCiTarget.count({ where: { id: target.id } })).toBe(0);
      await expectNoTrace();

      const activity = await db.fleetActivity.findMany({ where: { entityId: secret.id } });
      expect(activity.map((row) => row.action)).toEqual(expect.arrayContaining([
        'secret.target_added', 'secret.sync_requested', 'secret.synced', 'secret.sync_failed', 'secret.target_removed',
      ]));
      expect(activity.filter((row) => row.projectId !== null)).toEqual([]);
      const audit = await db.auditEntry.findMany({ where: { resourceId: { in: [secret.id, target.id] } } });
      expect(audit.length).toBeGreaterThanOrEqual(8);
      expect(audit.filter((row) => row.projectId !== null)).toEqual([]);
    });

    it('queues none for a secret without targets', async () => {
      const secret = await createSecret({}, GLOBAL);

      const response = await call('post', `${GLOBAL}/${secret.id}/sync`);

      expect([response.status, data(response)]).toEqual([200, { queued: 0 }]);
    });

    it('has a target with a permanent failure written again, though the value did not change', async () => {
      const secret = await createSecret();
      const { id } = await added(secret.id, { name: 'RETRIED' });
      await db.outboxEvent.deleteMany();
      await db.secretCiTarget.update({
        where: { id },
        data: { lastError: 'permission_missing', lastErrorAt: new Date(), failedRevision: 1 },
      });
      const url = '/repos/acme/app/actions/secrets';
      forge.routes.set(`GET ${url}/public-key`, () => ({
        status: 200,
        body: { key_id: 'key-1', key: sodium.to_base64(keys.publicKey, sodium.base64_variants.ORIGINAL) },
      }));
      let written = false;
      forge.routes.set(`GET ${url}/RETRIED`, () => (written
        ? { status: 200, body: { updated_at: PUSHED } }
        : { status: 404 }));
      forge.routes.set(`PUT ${url}/RETRIED`, () => { written = true; return { status: 201 }; });

      expect((await call('post', `${PROJECT}/${secret.id}/sync`)).status).toBe(200);
      await relay();

      expect((await targetsOf(secret.id))[0]).toMatchObject({ state: 'synced', failure: null, version: 1 });
    });
  });

  describe('GitLab sync token', () => {
    const accepted = () => vi.spyOn(GitLabCiVariablesClient.prototype, 'checkAccess')
      .mockResolvedValue({ username: 'sync-bot', expiresAt: null });
    const save = (repoId = gitlabRepoId, slug = 'web') =>
      asAdmin('put', tokenUrl(repoId, slug), { token: SYNC_TOKEN, ...proof });

    beforeEach(async () => { await db.secretCiTarget.deleteMany(); });

    it('saves it, answers metadata only, and removes it', async () => {
      accepted();
      const none = data(await asAdmin('get', tokenUrl(gitlabRepoId)));

      const saved = await save();
      const read = data(await asAdmin('get', tokenUrl(gitlabRepoId)));
      const removed = await asAdmin('delete', tokenUrl(gitlabRepoId), proof);

      expect(none).toEqual({ configured: false, username: null, expiresAt: null, invalid: false, savedAt: null });
      expect(saved.status).toBe(200);
      expect(read).toEqual({
        configured: true, username: 'sync-bot', expiresAt: null, invalid: false, savedAt: expect.any(String),
      });
      expect(data(saved)).toEqual(read);
      expect(removed.status).toBe(200);
      expect(await db.fleetRepoCiCredential.count()).toBe(0);
      expect((await db.fleetActivity.findMany({ where: { entityId: gitlabRepoId, action: { startsWith: 'repo.ci_token' } } }))
        .map((row) => row.action).sort()).toEqual(['repo.ci_token_removed', 'repo.ci_token_saved']);
      expect(await db.auditEntry.count({ where: { resourceType: 'fleet-repo-ci-token', resourceId: gitlabRepoId } })).toBe(2);
    });

    it('queues the targets of the repo that failed for want of access', async () => {
      accepted();
      const secret = await createSecret();
      const ids: string[] = [];
      for (const failure of ['token_missing', 'token_invalid', 'permission_missing', 'value_not_maskable']) {
        const target = await added(secret.id, { repoId: gitlabRepoId, kind: 'GITLAB_PROJECT', name: `AFTER_${failure}` });
        await db.secretCiTarget.update({ where: { id: target.id }, data: { lastError: failure } });
        ids.push(target.id);
      }
      await db.outboxEvent.deleteMany();

      expect((await save()).status).toBe(200);

      expect(await Promise.all(ids.map(eventsOf))).toEqual([1, 1, 1, 0]);
    });

    it('queues every failed target of the repo, past one batch', async () => {
      accepted();
      const secret = await createSecret();
      await db.secretCiTarget.createMany({
        data: Array.from({ length: 205 }, (_, index) => ({
          secretId: secret.id, repoId: gitlabRepoId, kind: 'GITLAB_PROJECT', environment: '*', environmentLookup: '*',
          name: `B${index}`, nameLookup: `B${index}`, lastError: 'token_missing', createdById: world.ids.root,
        })),
      });
      await db.outboxEvent.deleteMany();

      expect((await save()).status).toBe(200);

      const events = await db.outboxEvent.findMany({ where: { type: 'secret_ci_sync' }, select: { eventId: true } });
      expect(new Set(events.map((event) => event.eventId)).size).toBe(205);
    }, 60_000);

    it.each([
      'token_invalid', 'permission_missing', 'destination_missing', 'provider_unreachable', 'provider_error',
    ] as const)('answers 422 in words when GitLab does not take it: %s', async (failure) => {
      await db.fleetRepoCiCredential.deleteMany();
      vi.spyOn(GitLabCiVariablesClient.prototype, 'checkAccess').mockRejectedValue(new CiSyncError(failure));

      const response = await save();

      expect(response.status).toBe(422);
      expect(response.body.message).toBe(message(['ciToken', failure, '422']));
      expect(response.body.message).not.toContain(failure);
      expect(await db.fleetRepoCiCredential.count()).toBe(0);
    });

    it('answers 422 naming the api scope for a token that cannot write, and keeps nothing', async () => {
      await db.fleetRepoCiCredential.deleteMany();
      vi.spyOn(GitLabCiVariablesClient.prototype, 'checkAccess').mockRejectedValue(new CiSyncError('token_scope_missing'));
      const asked = stores.fake.requests.length;

      const response = await save();

      expect(response.status).toBe(422);
      expect(response.body.message).toBe(message(['ciToken', 'token_scope_missing', '422']));
      expect(response.body.message).toContain('api scope');
      expect(response.body.message).not.toContain('token_scope_missing');
      expect(stores.fake.requests.slice(asked)).toEqual([]);
      expect(await db.fleetRepoCiCredential.count()).toBe(0);
    });

    it('answers 422 for a GitHub repo', async () => {
      accepted();

      expect((await save(world.repoId)).status).toBe(422);
    });

    it('answers one 404 for an unknown repo and one of another project', async () => {
      accepted();

      for (const method of ['get', 'put', 'delete'] as const) {
        const body = method === 'get' ? undefined : { token: SYNC_TOKEN, ...proof };
        const unknown = await asAdmin(method, tokenUrl('no-such-repo'), body);
        const foreign = await asAdmin(method, tokenUrl(world.foreignRepoId), body);

        expect([unknown.status, unknown.body.message]).toEqual([404, message(['repos', '404'])]);
        expect([foreign.status, foreign.body]).toEqual([404, unknown.body]);
      }
    });

    it('refuses a token with a space without repeating it', async () => {
      const response = await asAdmin('put', tokenUrl(gitlabRepoId), { token: `${SYNC_TOKEN} x`, ...proof });

      expect(response.status).toBe(400);
    });
  });

  it('keeps the value and the tokens out of every answer, activity, audit, event and log line', async () => {
    const kept = JSON.stringify([
      answered, logged,
      await db.fleetActivity.findMany(),
      await db.auditEntry.findMany(),
      (await db.outboxEvent.findMany()).map((row) => [row.payload, row.headers, row.lastError]),
    ]);

    expect(answered.length).toBeGreaterThan(50);
    for (const sentinel of [VALUE, SYNC_TOKEN, MINTED]) expect(kept).not.toContain(sentinel);
  });
});
