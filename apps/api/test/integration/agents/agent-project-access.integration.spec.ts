import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { PrismaAgentRepository } from '../../../src/agents/prisma-agent.repository';
import { grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { createTestPrismaClient } from '../../helpers/test-prisma';
import { canRunDbTests } from '../../helpers/test-environment';

/**
 * US-002 — the agent account's project reach and last use, against real Postgres.
 *
 * The repository read is proved directly (a scoping query is only right if the database agrees about
 * PROJECT scope, `projectId: null` and soft-deleted projects), and the two account routes, the roster
 * and the guard-written timestamp are proved over HTTP, because the contract the web page consumes is
 * the answer body, not the repository map.
 *
 * The nax sandbox withholds host Postgres; the suite skips there and runs on the host with
 * `KODA_DB_TESTS=1` (`bun run test:scoped test/integration/agents/agent-project-access.integration.spec.ts`).
 */
const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface AgentCredentials {
  apiKey: string;
  agent: { id: string; slug: string };
}
interface AgentProject {
  id: string;
  slug: string;
  name: string;
}
interface AgentAccount {
  id: string;
  slug: string;
  projects: AgentProject[];
  allProjects: boolean;
  lastUsedAt: string | null;
}

describeIntegration('agent project access and last used (US-002, PG)', () => {
  let app: NathApplication;
  let raw: PrismaClient;
  let repository: PrismaAgentRepository;
  let ownerToken: string;
  let serial = 0;

  const server = () => app.getHttpServer();
  const asOwner = () => ({ Authorization: `Bearer ${ownerToken}` });
  const unique = (prefix: string) => `${prefix}-${++serial}`;

  const makeProject = (name: string) => {
    const slug = unique('project');
    return raw.project.create({ data: { name, slug, key: unique('PK').toUpperCase() } });
  };
  const makeAgent = (prefix = 'agent') => {
    const slug = unique(prefix);
    return raw.agent.create({ data: { name: slug, slug, apiKeyHash: `hash-${slug}` } });
  };
  const bind = (agentId: string, roleKey: string, projectId: string | null) =>
    grantRole(raw, { type: 'AGENT', id: agentId }, roleKey, projectId);
  /** The API create path, so the account carries the baseline `agent` binding a real create writes. */
  const createAgent = async (prefix = 'created'): Promise<AgentCredentials> => {
    const slug = unique(prefix);
    return data<AgentCredentials>(
      await request(server()).post('/api/agents').set(asOwner()).send({ name: slug, slug }).expect(201),
    );
  };
  const readAccount = async (slug: string): Promise<AgentAccount> => {
    const res = await request(server()).get(`/api/agents/${slug}`).set(asOwner()).expect(200);
    return data<AgentAccount>(res);
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    raw = createTestPrismaClient();
    repository = new PrismaAgentRepository({ client: raw } as unknown as PrismaService<PrismaClient>);
    // The first registered user holds the owner binding, so it may read agents and every project.
    ownerToken = data<{ accessToken: string }>(
      await request(server())
        .post('/api/auth/register')
        .send({ email: 'project-access-owner@koda.test', name: 'Owner', password: TEST_PASSWORD })
        .expect(201),
    ).accessToken;
  }, 60_000);

  beforeEach(() => resetThrottle(app));

  afterAll(async () => {
    await raw?.$disconnect();
    await app?.close();
  });

  it('AC-2: a developer binding in P answers P as the agent project', async () => {
    const project = await makeProject('Account Project');
    const agent = await makeAgent();
    await bind(agent.id, 'developer', project.id);

    const access = await repository.findProjectAccess([agent.id]);

    expect(access.get(agent.id)).toEqual({
      projects: [{ id: project.id, slug: project.slug, name: project.name }],
      allProjects: false,
    });
  });

  it('AC-3: an agent whose only binding is the GLOBAL agent role holds no project', async () => {
    const agent = await makeAgent();
    await grantBaseline(raw, { type: 'AGENT', id: agent.id });

    const access = await repository.findProjectAccess([agent.id]);

    // The baseline GLOBAL binding reaches project.read through `principalIdsWithAccess`, but it is not
    // a project the account was granted, and `allProjects` is about a PROJECT-scope binding without a
    // project.
    expect(access.get(agent.id)).toEqual({ projects: [], allProjects: false });
  });

  it('AC-4: a PROJECT-scope binding with no project answers allProjects', async () => {
    const agent = await makeAgent();
    await bind(agent.id, 'viewer', null);

    const access = await repository.findProjectAccess([agent.id]);

    expect(access.get(agent.id)).toEqual({ projects: [], allProjects: true });
  });

  it('AC-5: a soft-deleted project is left out of the account projects', async () => {
    const project = await makeProject('Deleted Project');
    const agent = await makeAgent();
    await bind(agent.id, 'developer', project.id);
    await raw.project.update({ where: { id: project.id }, data: { deletedAt: new Date() } });

    const access = await repository.findProjectAccess([agent.id]);

    expect(access.get(agent.id)).toEqual({ projects: [], allProjects: false });
  });

  it('AC-6: a second agent gets its own projects, not the projects only the first one holds', async () => {
    const onlyA = await makeProject('Only A');
    const onlyB = await makeProject('Only B');
    const agentA = await makeAgent('agent-a');
    const agentB = await makeAgent('agent-b');
    await bind(agentA.id, 'developer', onlyA.id);
    await bind(agentB.id, 'developer', onlyB.id);

    const access = await repository.findProjectAccess([agentA.id, agentB.id]);

    expect(access.get(agentA.id)?.projects).toEqual([{ id: onlyA.id, slug: onlyA.slug, name: onlyA.name }]);
    expect(access.get(agentB.id)?.projects).toEqual([{ id: onlyB.id, slug: onlyB.slug, name: onlyB.name }]);
  });

  it('AC-7: lists the agent projects sorted by name ascending', async () => {
    // Written out of order on purpose: the answer must follow `name`, not insertion or id order.
    const zulu = await makeProject('Zulu Service');
    const alpha = await makeProject('Alpha Service');
    const mike = await makeProject('Mike Service');
    const agent = await makeAgent();
    for (const project of [zulu, alpha, mike]) await bind(agent.id, 'viewer', project.id);

    const access = await repository.findProjectAccess([agent.id]);

    expect(access.get(agent.id)?.projects.map((project) => project.name))
      .toEqual(['Alpha Service', 'Mike Service', 'Zulu Service']);
  });

  it('AC-8: GET /agents answers every row with projects, allProjects and lastUsedAt', async () => {
    await createAgent('listed');

    const res = await request(server()).get('/api/agents').set(asOwner()).expect(200);
    const rows = data<Record<string, unknown>[]>(res);

    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row).toHaveProperty('projects');
      expect(row).toHaveProperty('allProjects');
      expect(row).toHaveProperty('lastUsedAt');
    }
  });

  it('AC-9: GET /agents/:slug answers the projects the account is bound in', async () => {
    const project = await makeProject('Bound Project');
    const created = await createAgent('bound');
    await bind(created.agent.id, 'developer', project.id);

    const account = await readAccount(created.agent.slug);

    expect(account.projects.map((entry) => entry.slug)).toContain(project.slug);
    expect(account.allProjects).toBe(false);
  });

  it('AC-10: GET /agents/:slug answers a lastUsedAt once the key has authenticated', async () => {
    const created = await createAgent('used');
    // The account is created but has never signed in: the column is null, not absent.
    expect((await readAccount(created.agent.slug)).lastUsedAt).toBeNull();

    // One authenticated request through the guard is what stamps the use.
    await request(server()).get('/api/agents/me').set({ Authorization: `Bearer ${created.apiKey}` }).expect(200);

    expect((await readAccount(created.agent.slug)).lastUsedAt).toEqual(expect.any(String));
  });

  it('AC-11: GET /projects/:slug/agents answers each roster item with a lastUsedAt key', async () => {
    const project = await makeProject('Roster Project');
    const created = await createAgent('rostered');
    await bind(created.agent.id, 'viewer', project.id);

    const res = await request(server()).get(`/api/projects/${project.slug}/agents`).set(asOwner()).expect(200);
    const items = data<{ items: Record<string, unknown>[] }>(res).items;

    expect(items).toHaveLength(1);
    expect(items[0]?.slug).toBe(created.agent.slug);
    expect(items[0]).toHaveProperty('lastUsedAt');
  });
});
