import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { grantKeys } from '../../src/approvals/test-helpers/approval-fixtures';
import type { RunnerCapabilities } from '../../src/fleet/common/protocol';
import { PermissionCache } from '../../src/permissions/permission-cache';
import { revokeProjectRoles } from '../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb } from '../helpers/action-context';
import { enrollRunner, FLEET_CAPS, seedFleetHttpWorld, type FleetHttpWorld } from '../helpers/fleet-fixtures';
import { bootHttpApp, data } from '../helpers/http-app';
import { resetDb } from '../helpers/reset-db';
import { canRunDbTests } from '../helpers/test-environment';

/**
 * Fleet model access US-002 — `GET /projects/:slug/fleet/model-providers` over HTTP.
 *
 * The route is `project.credential.read`, so a project member without the key is refused and a member
 * with it reads the projection: every known model provider, whether a runner login covers it, whether
 * koda's vault holds a key for it, and whether any model is usable at all. The vault must be on for the
 * stored-key case, which is why the encryption key is configured around the boot and restored after
 * (the same shape the credential board suite uses).
 *
 * Run: cd apps/api && bun run test:db:up && KODA_DB_TESTS=1 npx vitest run test/integration/model-providers-route.integration.spec.ts
 */
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const ENCRYPTION_KEY_ENV = 'PROVIDER_CREDENTIAL_ENCRYPTION_KEY';
const MASTER_KEY = 'abcdef0123456789'.repeat(4);
const MODELS = '/api/projects/web/fleet/model-providers';

interface ModelProviderRow {
  providerId: string;
  runnerLogin: boolean;
  kodaKey: boolean;
}

interface ModelProvidersAnswer {
  providers: ModelProviderRow[];
  vaultRunners: number;
  modelAvailable: unknown;
}

/** The vault's own ready capabilities (`providerVault`), so the route can count a usable vault runner. */
const VAULT_CAPS: RunnerCapabilities = { ...FLEET_CAPS, providerVault: true };

describeIntegration('project model providers route (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let previousKey: string | undefined;

  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const root = () => auth(world.tokens.root);
  const models = async (token: string): Promise<ModelProvidersAnswer> =>
    data<ModelProvidersAnswer>(await request(server()).get(MODELS).set(auth(token)).expect(200));
  const provider = (answer: ModelProvidersAnswer, providerId: string) =>
    answer.providers.find((row) => row.providerId === providerId);

  /** One active GLOBAL key, sealed elsewhere: this route reads the row's metadata, never the ciphertext. */
  const seedGlobalKey = (providerId: string) => db.providerCredential.create({ data: {
    scope: 'GLOBAL', scopeKey: 'global', projectId: null, repoId: null,
    providerId, name: 'fleet', encryptedKey: 'ciphertext', last4: '1234', fingerprint: 'abcdef012345',
    createdById: world.ids.root, updatedById: world.ids.root,
  } });

  beforeAll(async () => {
    previousKey = process.env[ENCRYPTION_KEY_ENV];
    process.env[ENCRYPTION_KEY_ENV] = MASTER_KEY;
    try {
      await resetDb();
      app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    } finally {
      if (previousKey === undefined) delete process.env[ENCRYPTION_KEY_ENV];
      else process.env[ENCRYPTION_KEY_ENV] = previousKey;
    }
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
  }, 90_000);

  afterAll(async () => { await app?.close(); });

  beforeEach(async () => {
    await db.providerCredentialIssue.deleteMany();
    await db.providerCredential.deleteMany();
    await db.runner.deleteMany();
  });

  it('AC-5: refuses a project member who holds project.read without project.credential.read', async () => {
    // `dev` is a member of `web` through role bindings; this narrows that membership to read-only.
    await revokeProjectRoles(db, { type: 'USER', id: world.ids.dev }, world.projectId);
    await grantKeys(db, { type: 'USER', id: world.ids.dev }, ['project.read'], world.projectId);
    await app.get(PermissionCache).invalidate();

    await request(server()).get(MODELS).set(auth(world.tokens.dev)).expect(403);
  });

  it('AC-6: answers a member holding project.credential.read with data.modelAvailable as a boolean', async () => {
    const answer = await models(world.tokens.viewer);

    expect(typeof answer.modelAvailable).toBe('boolean');
    expect(Array.isArray(answer.providers)).toBe(true);
    expect(Object.keys(answer).sort()).toEqual(['modelAvailable', 'providers', 'vaultRunners']);
  });

  it('AC-7: a stored GLOBAL deepseek key is listed as deepseek covered by a koda key', async () => {
    await seedGlobalKey('deepseek');

    const answer = await models(world.tokens.root);

    expect(provider(answer, 'deepseek')).toEqual({ providerId: 'deepseek', runnerLogin: false, kodaKey: true });
  });

  it('extra: counts a usable vault runner and lets the GLOBAL key make a model available', async () => {
    await enrollRunner(server(), world.tokens.root, 'models-runner', { capabilities: VAULT_CAPS });
    await seedGlobalKey('deepseek');

    const answer = await models(world.tokens.root);

    expect(answer.vaultRunners).toBe(1);
    expect(answer.modelAvailable).toBe(true);
  });

  it('extra: with no key stored and no runner, nothing is available and no provider claims a koda key', async () => {
    // The answer follows the vault's read: an empty answer leaves every koda column false.
    const answer = await models(world.tokens.root);

    expect(answer.providers).toEqual([]);
    expect(answer.vaultRunners).toBe(0);
    expect(answer.modelAvailable).toBe(false);
  });
});
