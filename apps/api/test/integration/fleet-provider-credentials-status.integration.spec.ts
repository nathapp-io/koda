import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { grantKeys } from '../../src/approvals/test-helpers/approval-fixtures';
import { PermissionCache } from '../../src/permissions/permission-cache';
import { revokeProjectRoles } from '../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb } from '../helpers/action-context';
import { bootHttpApp, data } from '../helpers/http-app';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../helpers/fleet-fixtures';
import { resetDb } from '../helpers/reset-db';
import { canRunDbTests } from '../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const ENCRYPTION_KEY_ENV = 'PROVIDER_CREDENTIAL_ENCRYPTION_KEY';
const MASTER_KEY = 'abcdef0123456789'.repeat(4);
const STATUS = (slug: string, providerId = 'tavily') => `/api/projects/${slug}/provider-credentials/status/${providerId}`;

interface StatusResponse { status: 'available' | 'missing' | 'vault_off'; }

describeIntegration('project provider credential status API (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const root = () => auth(world.tokens.root);
  const credentials = () => db.providerCredential;

  const seedCredential = async (scope: 'GLOBAL' | 'PROJECT' | 'REPO', options: { disabled?: boolean } = {}) => {
    const repoId = scope === 'REPO' ? world.repoId : null;
    return credentials().create({ data: {
      scope,
      scopeKey: scope === 'GLOBAL' ? 'global' : scope === 'PROJECT' ? `project:${world.projectId}` : `repo:${repoId}`,
      projectId: scope === 'GLOBAL' ? null : world.projectId,
      repoId,
      providerId: 'tavily', name: 'search', encryptedKey: 'ciphertext', last4: '1234',
      fingerprint: 'abcdef012345', createdById: world.ids.root, updatedById: world.ids.root,
      ...(options.disabled ? { disabledAt: new Date() } : {}),
    } });
  };

  beforeAll(async () => {
    const previousKey = process.env[ENCRYPTION_KEY_ENV];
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
    await credentials().deleteMany();
  });

  it('AC-1: answers available for an active PROJECT key', async () => {
    await seedCredential('PROJECT');

    const response = await request(server()).get(STATUS('web')).set(root()).expect(200);

    expect(data<StatusResponse>(response)).toEqual({ status: 'available' });
  });

  it('AC-2: answers available for an active GLOBAL key', async () => {
    await seedCredential('GLOBAL');

    const response = await request(server()).get(STATUS('web')).set(root()).expect(200);

    expect(data<StatusResponse>(response)).toEqual({ status: 'available' });
  });

  it('US-006 AC-5: answers missing for a GLOBAL mcp credential', async () => {
    await credentials().create({ data: {
      scope: 'GLOBAL', scopeKey: 'global', projectId: null, repoId: null,
      providerId: 'mcp-docs', name: 'docs', encryptedKey: 'ciphertext', last4: '1234',
      fingerprint: 'abcdef012345', createdById: world.ids.root, updatedById: world.ids.root,
    } });

    const response = await request(server()).get(STATUS('web', 'mcp-docs')).set(root()).expect(200);

    expect(data<StatusResponse>(response)).toEqual({ status: 'missing' });
  });

  it('R5-mcp: answers available for a REPO-scoped mcp credential of a repo in the project', async () => {
    await credentials().create({ data: {
      scope: 'REPO', scopeKey: `repo:${world.repoId}`, projectId: world.projectId, repoId: world.repoId,
      providerId: 'mcp-docs', name: 'docs', encryptedKey: 'ciphertext', last4: '1234',
      fingerprint: 'abcdef012345', createdById: world.ids.root, updatedById: world.ids.root,
    } });

    const response = await request(server()).get(STATUS('web', 'mcp-docs')).set(root()).expect(200);

    // REPO threads of that repo receive this key, so the settings card must not call it missing.
    expect(data<StatusResponse>(response)).toEqual({ status: 'available' });
  });

  it('R5-mcp: a disabled REPO-scoped mcp credential is still missing', async () => {
    await credentials().create({ data: {
      scope: 'REPO', scopeKey: `repo:${world.repoId}`, projectId: world.projectId, repoId: world.repoId,
      providerId: 'mcp-docs', name: 'docs', encryptedKey: 'ciphertext', last4: '1234', disabledAt: new Date(),
      fingerprint: 'abcdef012345', createdById: world.ids.root, updatedById: world.ids.root,
    } });

    const response = await request(server()).get(STATUS('web', 'mcp-docs')).set(root()).expect(200);

    expect(data<StatusResponse>(response)).toEqual({ status: 'missing' });
  });

  it('AC-3: answers missing when no matching key exists', async () => {
    const response = await request(server()).get(STATUS('web')).set(root()).expect(200);

    expect(data<StatusResponse>(response)).toEqual({ status: 'missing' });
  });

  it('AC-4: answers missing for a disabled PROJECT key', async () => {
    await seedCredential('PROJECT', { disabled: true });

    const response = await request(server()).get(STATUS('web')).set(root()).expect(200);

    expect(data<StatusResponse>(response)).toEqual({ status: 'missing' });
  });

  it('AC-5: does not count a REPO-scoped key', async () => {
    await seedCredential('REPO');

    const response = await request(server()).get(STATUS('web')).set(root()).expect(200);

    expect(data<StatusResponse>(response)).toEqual({ status: 'missing' });
  });

  it('AC-7: rejects an invalid provider id with 400', async () => {
    await request(server()).get(STATUS('web', 'Bad%20Id')).set(root()).expect(400);
  });

  it('AC-8: refuses a project member without project.credential.read', async () => {
    await revokeProjectRoles(db, { type: 'USER', id: world.ids.viewer }, world.projectId);
    await grantKeys(db, { type: 'USER', id: world.ids.viewer }, ['project.read'], world.projectId);
    await app.get(PermissionCache).invalidate();

    await request(server()).get(STATUS('web')).set(auth(world.tokens.viewer)).expect(403);
  });

  it('AC-9: returns exactly status in the data object', async () => {
    const response = await request(server()).get(STATUS('web')).set(root()).expect(200);

    expect(Object.keys(response.body.data).sort()).toEqual(['status']);
    expect(response.body.data.status).toBe('missing');
  });
});
