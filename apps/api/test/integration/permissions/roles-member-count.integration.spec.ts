import { canRunDbTests } from '../../helpers/test-environment';
/**
 * US-005 (R3-54) — `GET /roles` answers each role with the number of distinct principals that hold
 * it, counted across every scope. Create and update keep the narrower `RoleDto` shape.
 *
 * The bindings are written directly: the count is scope-agnostic by design (per-scope counts are out
 * of scope), so the fixture needs a role bound inside two projects and globally at the same time,
 * which the binding route's own scope rule refuses.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/permissions/roles-member-count.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const OWNER_EMAIL = 'owner@koda.test';
const BOOT_TIMEOUT_MS = 30_000;

interface RoleBody {
  id: string;
  key: string;
  name: string;
  description: string;
  scope: string;
  system: boolean;
  locked: boolean;
  permissions: string[];
  expandedKeys: string[];
  memberCount?: number;
}

describeIntegration('GET /roles member counts (US-005)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let ownerToken: string;
  let countedRoleId: string;
  let unusedRoleId: string;

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const getRoles = () => request(server).get('/api/roles').set(auth(ownerToken));
  const listRoles = async (): Promise<RoleBody[]> => data<RoleBody[]>(await getRoles().expect(200));
  const roleByKey = async (key: string): Promise<RoleBody> => {
    const found = (await listRoles()).find((role) => role.key === key);
    expect(found, `no role ${key} in GET /roles`).toBeDefined();
    return found as RoleBody;
  };

  const postRole = (body: Record<string, unknown>) =>
    request(server).post('/api/roles').set(auth(ownerToken)).send(body);

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    server = app.getHttpServer();
    db = fixtureDb(app);

    const registered = await request(server).post('/api/auth/register')
      .send({ email: OWNER_EMAIL, name: 'Owner', password: TEST_PASSWORD }).expect(201);
    ownerToken = data<{ accessToken: string }>(registered).accessToken;

    const alpha = await db.project.create({ data: { name: 'Alpha', slug: 'alpha', key: 'ALP' } });
    const beta = await db.project.create({ data: { name: 'Beta', slug: 'beta', key: 'BET' } });
    const created = await request(server).post('/api/admin/users').set(auth(ownerToken))
      .send({ email: 'member@koda.test', name: 'Member', password: TEST_PASSWORD }).expect(201);
    const memberId = data<{ id: string }>(created).id;
    const agent = await request(server).post('/api/agents').set(auth(ownerToken))
      .send({ name: 'Counted Agent', slug: 'counted-agent' }).expect(201);
    const agentId = data<{ agent: { id: string } }>(agent).agent.id;

    // A custom role with one user in two projects and one agent globally: two distinct principals.
    countedRoleId = data<RoleBody>(await postRole({
      key: 'member-counted',
      name: 'Member counted',
      scope: 'PROJECT',
      permissions: ['ticket.read'],
    }).expect(201)).id;
    // A custom role nobody holds.
    unusedRoleId = data<RoleBody>(await postRole({
      key: 'member-unused',
      name: 'Member unused',
      scope: 'PROJECT',
      permissions: ['ticket.read'],
    }).expect(201)).id;

    const grant = (principalType: 'USER' | 'AGENT', principalId: string, projectId: string | null) =>
      db.roleBinding.create({
        data: {
          principalType,
          principalId,
          roleId: countedRoleId,
          projectId,
          grantedByType: 'SYSTEM',
          grantedById: 'integration-test',
        },
      });
    await grant('USER', memberId, alpha.id);
    await grant('USER', memberId, beta.id);
    await grant('AGENT', agentId, null);
  }, BOOT_TIMEOUT_MS);

  beforeEach(() => {
    resetThrottle(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('AC-10: every role in GET /roles carries a numeric memberCount', async () => {
    const roles = await listRoles();

    expect(roles.length).toBeGreaterThan(0);
    for (const role of roles) expect(typeof role.memberCount).toBe('number');
  });

  it('AC-11: a role bound to one user in two projects and one agent globally counts 2', async () => {
    const role = await roleByKey('member-counted');

    expect(role.id).toBe(countedRoleId);
    expect(role.memberCount).toBe(2);
  });

  it('AC-12: a role with no bindings counts 0', async () => {
    const role = await roleByKey('member-unused');

    expect(role.id).toBe(unusedRoleId);
    expect(role.memberCount).toBe(0);
  });

  it('AC-14: role create and update responses keep the RoleDto shape, without memberCount', async () => {
    const created = await postRole({
      key: 'no-count-on-write',
      name: 'No count on write',
      scope: 'PROJECT',
      permissions: ['ticket.read'],
    }).expect(201);
    const createdBody = data<RoleBody>(created);

    expect(createdBody).not.toHaveProperty('memberCount');
    expect(createdBody).toEqual(expect.objectContaining({
      key: 'no-count-on-write',
      scope: 'PROJECT',
      permissions: ['ticket.read'],
      expandedKeys: ['ticket.read'],
    }));

    const updated = await request(server).patch(`/api/roles/${createdBody.id}`).set(auth(ownerToken))
      .send({ name: 'Renamed' }).expect(200);
    const updatedBody = data<RoleBody>(updated);

    expect(updatedBody).not.toHaveProperty('memberCount');
    expect(updatedBody.name).toBe('Renamed');
    // The list does carry it for the same role, so the absence above is the write shape and not a
    // missing count.
    expect((await roleByKey('no-count-on-write')).memberCount).toBe(0);
  });
});
