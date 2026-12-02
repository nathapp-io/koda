import { canRunDbTests } from '../../helpers/test-environment';
/**
 * US-005 (R3-42) — `GET /code-intel/status?projectSlug=<slug>`: the AST symbol index a project
 * holds, behind the project gate and `codeintel.read` (the same pair `GET /code-intel/symbols` uses).
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/code-intel/code-intel-status.integration.spec.ts
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { MembershipService } from '../../../src/permissions/membership.service';
import { bootHttpApp, data, loginToken, TEST_PASSWORD } from '../../helpers/http-app';
import { asTestActor, fixtureDb } from '../../helpers/action-context';

const refusalMessage = (namespace: string): string => {
  const messages = JSON.parse(
    readFileSync(join(__dirname, `../../../src/i18n/en/${namespace}.json`), 'utf8'),
  ) as Record<string, string>;
  return messages['40003'] ?? `${namespace}.40003`;
};

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface StatusBody {
  symbolCount: number;
  repos: Array<{ repoId: string; symbolCount: number; lastIndexedAt: string; commitHash: string }>;
}

describeIntegration('GET /code-intel/status (US-005)', () => {
  vi.setConfig({ testTimeout: 60000 });
  let app: NathApplication;
  let server: Parameters<typeof request>[0];
  let db: PrismaClient;
  let membership: MembershipService;
  let projectId: string;
  const tokens: Record<string, string> = {};
  const userIds: Record<string, string> = {};

  const auth = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
  const getStatus = (who: string, query = '?projectSlug=intel') =>
    request(server).get(`/api/code-intel/status${query}`).set(auth(who));

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
    membership = asTestActor(app.get(MembershipService), { type: 'SYSTEM', id: 'seed' });

    const root = await request(server).post('/api/auth/register')
      .send({ email: 'root@koda.test', name: 'Root', password: TEST_PASSWORD }).expect(201);
    tokens.root = data<{ accessToken: string }>(root).accessToken;

    for (const who of ['pdev', 'limited']) {
      await request(server).post('/api/admin/users').set(auth('root'))
        .send({ email: `${who}@koda.test`, name: who, password: TEST_PASSWORD, role: 'MEMBER' }).expect(201);
      tokens[who] = await loginToken(server, `${who}@koda.test`);
      userIds[who] = (await db.user.findUniqueOrThrow({
        where: { email: `${who}@koda.test` },
        select: { id: true },
      })).id;
    }

    const project = await request(server).post('/api/projects').set(auth('root'))
      .send({ name: 'Intel', slug: 'intel', key: 'INT' }).expect(201);
    projectId = data<{ id: string }>(project).id;

    // `developer` holds `*.read`, so `codeintel.read` comes from the seeded role.
    await membership.createBinding(
      { principal: { type: 'USER', id: userIds.pdev as string }, roleKey: 'developer', projectId },
      { type: 'SYSTEM', id: 'integration-test' },
    );
    // A role with project access but no code-intel read key: the 403 case must be the key, not the gate.
    const limited = await db.role.create({
      data: {
        key: 'intel-ticket-only', name: 'Intel ticket-only', scope: 'PROJECT', system: false,
        permissions: ['project.read', 'ticket.read'],
      },
    });
    await db.roleBinding.create({
      data: {
        principalType: 'USER', principalId: userIds.limited as string, roleId: limited.id,
        projectId, grantedByType: 'SYSTEM', grantedById: 'integration-test',
      },
    });

    await request(server).post('/api/code-intel/index').set(auth('root')).send({
      repoId: 'acme/widgets',
      commitHash: 'c1',
      projectSlug: 'intel',
      files: [{
        path: 'src/a.ts',
        content: 'export function alpha(): number { return 1; }\nexport function beta(): number { return 2; }',
      }],
    }).expect(201);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('AC-5: a member holding codeintel.read reads the project symbol count and repo list', async () => {
    const res = await getStatus('pdev');

    expect(res.status).toBe(200);
    const body = data<StatusBody>(res);
    expect(typeof body.symbolCount).toBe('number');
    expect(Array.isArray(body.repos)).toBe(true);
    // The route reads the index this project actually holds, not an empty placeholder.
    expect(body.symbolCount).toBe(2);
    expect(body.repos).toEqual([
      {
        repoId: 'acme/widgets',
        symbolCount: 2,
        lastIndexedAt: expect.any(String),
        commitHash: 'c1',
      },
    ]);
    expect(new Date(body.repos[0].lastIndexedAt).toISOString()).toBe(body.repos[0].lastIndexedAt);
  });

  it('AC-6: a caller without codeintel.read is refused with 403', async () => {
    const res = await getStatus('limited');

    expect(res.status).toBe(403);
    expect(res.body.ret).toBe(40003);
    expect(res.body.message).toBe(refusalMessage('permissions'));
  });
});
