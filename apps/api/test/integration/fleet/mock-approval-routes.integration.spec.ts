import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mock-approval-manage: the approval-gated HTTP routes that approve one version of a mock and withdraw the
 * approval — permission, the creator-only rule, the thread read rule, and a held request decided later.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mock-approval-routes.integration.spec.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { MocksService } from '../../../src/fleet/mocks/mocks.service';
import { seedWaitPolicy } from '../../../src/approvals/test-helpers/approval-fixtures';
import { grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, resetThrottle, data, loginToken, TEST_PASSWORD_HASH } from '../../helpers/http-app';
import { seedFleetHttpAgent, FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

const HTML = '<!doctype html><html><body><p>one</p></body></html>';

describeIntegration('mock approval routes (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let mocks: MocksService;
  let artifactDir: string;
  let adminToken: string;
  let adminId: string;
  let agent: { id: string; apiKey: string };
  let threadId: string;
  let mockId: string;
  let calls = 0;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];

  const as = (token: string) => ({ Authorization: `Bearer ${token}` });
  const path = (id = mockId, slug = 'web') => `/api/projects/${slug}/mocks/${id}/approval`;
  const approve = (token: string, version: unknown = 1, id = mockId, slug = 'web') =>
    request(server).put(path(id, slug)).set(as(token)).send({ version } as object);
  const withdraw = (token: string, id = mockId, query = '') =>
    request(server).delete(`${path(id)}${query}`).set(as(token));
  const decide = (id: string) => request(server)
    .post(`/api/approvals/${id}/decisions`).set(as(world.tokens.root)).send({ decision: 'approve' });
  const row = (id = mockId) => prisma.mock.findUniqueOrThrow({ where: { id } });
  const unmarked = { approvedVersion: null, approvedAt: null, approvedByType: null, approvedById: null };
  const audits = () => prisma.auditEntry.findMany({
    where: { key: 'mock.approve', resourceType: 'mock', resourceId: mockId }, orderBy: { createdAt: 'asc' },
  });

  const newThread = async (createdById: string, kind = 'PROJECT', createdByType = 'USER') => (await prisma.chatThread.create({
    data: {
      projectId: world.projectId, kind, title: 'Mocks', createdById, createdByType,
      backend: { kind: 'native', model: 'm1' }, skills: [],
    },
  })).id;

  /** Two versions of one mock, so an approval names a version that is not merely the latest. */
  const publish = async (title: string, inThread = threadId) => {
    const actor = { type: 'USER' as const, id: world.ids.dev };
    const once = (html: string, id?: string) => withTestActor(actor, () => mocks.publish(
      actor, { threadId: inThread, projectId: world.projectId, jobId: 'approval-job', toolCallId: `approval-call-${++calls}` },
      { title, html, mockId: id },
    ));
    const first = await once(HTML);
    return (await once(HTML.replace('one', 'two'), first.mockId)).mockId;
  };

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-mock-approval-routes-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    mocks = app.get(MocksService, { strict: false });

    const admin = await prisma.user.create({ data: { email: 'mei@koda.test', name: 'Mei', passwordHash: TEST_PASSWORD_HASH } });
    await grantBaseline(prisma, { type: 'USER', id: admin.id });
    await grantRole(prisma, { type: 'USER', id: admin.id }, 'project-admin', world.projectId);
    adminId = admin.id;
    resetThrottle(app);
    adminToken = await loginToken(server, 'mei@koda.test');

    await prisma.role.create({ data: {
      key: 'mock-approver', name: 'Mock approver', scope: 'PROJECT',
      permissions: ['project.read', 'thread.read', 'mock.read', 'mock.approve'],
    } });
    agent = await seedFleetHttpAgent(server, world.tokens.root);
    await grantRole(prisma, { type: 'AGENT', id: agent.id }, 'mock-approver', world.projectId);
  }, 120_000);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      if (savedArtifactDir === undefined) delete process.env['FLEET_ARTIFACT_DIR'];
      else process.env['FLEET_ARTIFACT_DIR'] = savedArtifactDir;
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    resetThrottle(app);
    threadId = await newThread(world.ids.dev);
    mockId = await publish('Inbox row');
  });

  afterEach(async () => {
    await prisma.approvalPolicy.deleteMany();
    await prisma.mock.deleteMany({});
  });

  it('lets a project admin approve a version and withdraw the approval, answering the mock', async () => {
    const approved = data<Record<string, unknown>>(await approve(adminToken).expect(200));

    expect(approved).toMatchObject({
      id: mockId, latestVersion: 2, approvedVersion: 1, approvedAt: expect.any(String),
      approvedBy: { type: 'USER', id: adminId, name: 'Mei' },
    });
    expect(await row()).toMatchObject({ approvedVersion: 1, approvedByType: 'USER', approvedById: adminId });

    const withdrawn = data<Record<string, unknown>>(await withdraw(adminToken).expect(200));

    expect(withdrawn).toMatchObject({ id: mockId, approvedVersion: null, approvedAt: null, approvedBy: null });
    expect(await row()).toMatchObject(unmarked);
    expect((await audits()).map((entry) => entry.summary)).toEqual(['approved inbox-row v1', 'withdrew approval of inbox-row v1']);
  });

  it('lets a developer approve and withdraw on a thread they created', async () => {
    await approve(world.tokens.dev, 2).expect(200);
    expect(await row()).toMatchObject({ approvedVersion: 2, approvedById: world.ids.dev });

    await withdraw(world.tokens.dev).expect(200);
    expect(await row()).toMatchObject(unmarked);
  });

  it("answers 403 for a developer on another person's thread, on both routes", async () => {
    const others = await publish('Admin row', await newThread(adminId));

    await approve(world.tokens.dev, 1, others).expect(403);
    expect(await row(others)).toMatchObject(unmarked);

    await approve(adminToken, 1, others).expect(200);
    await withdraw(world.tokens.dev, others).expect(403);
    expect(await row(others)).toMatchObject({ approvedVersion: 1, approvedById: adminId });
  });

  it('answers 403 for a viewer and for a caller outside the project', async () => {
    for (const token of [world.tokens.viewer, world.tokens.outsider]) {
      await approve(token).expect(403);
      await withdraw(token).expect(403);
    }

    expect(await row()).toMatchObject(unmarked);
  });

  it('records an agent holding the key as an agent approver', async () => {
    const approved = data<Record<string, unknown>>(await approve(agent.apiKey).expect(200));

    expect(approved).toMatchObject({ approvedBy: { type: 'AGENT', id: agent.id } });
    expect(await row()).toMatchObject({ approvedVersion: 1, approvedByType: 'AGENT', approvedById: agent.id });
  });

  it('answers 400 for a version that is not a positive 32-bit integer', async () => {
    for (const version of [undefined, null, '1', 1.5, 0, -1, 2_147_483_648]) {
      // Sent directly: `approve` would replace a missing version with its default.
      const res = await request(server).put(path()).set(as(adminToken)).send({ version });
      expect([version, res.status]).toEqual([version, 400]);
    }
    expect(await row()).toMatchObject(unmarked);
  });

  it('answers 404 for a missing version, a hidden thread and another project, and 409 with nothing approved', async () => {
    const hidden = await publish('Hidden', await newThread(world.ids.root, 'WORKSPACE'));

    expect((await approve(adminToken, 9).expect(404)).body.message).toContain('version');
    for (const [id, slug] of [[hidden, 'web'], [mockId, 'ops'], ['absent', 'web']]) {
      const res = await approve(world.tokens.root, 1, id, slug).expect(404);
      expect(res.body.message).toContain('Mock not found');
      await request(server).delete(path(id, slug)).set(as(world.tokens.root)).expect(404);
    }
    await withdraw(adminToken).expect(409);
    expect(await row(hidden)).toMatchObject(unmarked);
  });

  it('withdraws only the version the caller expects to withdraw', async () => {
    await approve(adminToken, 2).expect(200);

    const stale = await withdraw(adminToken, mockId, '?version=1').expect(409);

    expect(stale.body.message).toContain('changed');
    expect(await row()).toMatchObject({ approvedVersion: 2 });

    await withdraw(adminToken, mockId, '?version=2').expect(200);
    expect(await row()).toMatchObject(unmarked);
  });

  it('answers 400 for an expected version that is not a positive 32-bit integer', async () => {
    await approve(adminToken).expect(200);

    for (const query of ['?version=', '?version=0', '?version=-1', '?version=1.5', '?version=one', '?version=2147483648', '?version=1&version=1']) {
      const res = await withdraw(adminToken, mockId, query);
      expect([query, res.status]).toEqual([query, 400]);
    }
    expect(await row()).toMatchObject({ approvedVersion: 1 });
  });

  describe('with a policy that holds mock.approve', () => {
    beforeEach(async () => { await seedWaitPolicy(prisma, 'mock.approve', world.projectId); });

    const held = async () => {
      const res = await approve(agent.apiKey).expect(202);
      expect(data(res)).toMatchObject({ permissionKey: 'mock.approve', projectId: world.projectId });
      expect(await row()).toMatchObject(unmarked);
      return data<{ id: string }>(res).id;
    };
    const requestRow = (id: string) => prisma.approvalRequest.findUniqueOrThrow({ where: { id } });

    it('marks nothing until the request is decided, then marks the version', async () => {
      const id = await held();

      await decide(id).expect(200);

      expect(await requestRow(id)).toMatchObject({ status: 'executed' });
      expect(await row()).toMatchObject({ approvedVersion: 1, approvedByType: 'AGENT', approvedById: agent.id });
    });

    it('opens no request for an own-row holder on the thread of another person', async () => {
      await prisma.role.upsert({ where: { key: 'mock-approver-own' }, update: {}, create: {
        key: 'mock-approver-own', name: 'Own mock approver', scope: 'PROJECT',
        permissions: ['project.read', 'thread.read', 'mock.read', 'mock.approve.own'],
      } });
      const own = await seedFleetHttpAgent(server, world.tokens.root);
      await grantRole(prisma, { type: 'AGENT', id: own.id }, 'mock-approver-own', world.projectId);
      const requests = () => prisma.approvalRequest.count({ where: { actorId: own.id } });

      await approve(own.apiKey).expect(403);
      await withdraw(own.apiKey).expect(403);

      expect(await requests()).toBe(0);
      expect(await row()).toMatchObject(unmarked);

      // The policy does hold this caller: on its own thread the same call opens a request.
      const owned = await publish('Agent row', await newThread(own.id, 'PROJECT', 'AGENT'));
      await approve(own.apiKey, 1, owned).expect(202);
      expect(await requests()).toBe(1);
    });

    it('fails the held withdrawal when another version was approved before the decision', async () => {
      await approve(adminToken).expect(200);
      const id = data<{ id: string }>(await withdraw(agent.apiKey).expect(202)).id;
      await approve(adminToken, 2).expect(200);

      await decide(id).expect(200);

      expect(await requestRow(id)).toMatchObject({ status: 'failed' });
      expect(await row()).toMatchObject({ approvedVersion: 2 });
    });

    it('opens no request for a withdrawal of a version that is not the approved one', async () => {
      await approve(adminToken).expect(200);
      const requests = await prisma.approvalRequest.count();

      await withdraw(agent.apiKey, mockId, '?version=2').expect(409);

      expect(await prisma.approvalRequest.count()).toBe(requests);
      expect(await row()).toMatchObject({ approvedVersion: 1 });
    });

    it('fails a held withdrawal of an expected version when another was approved before the decision', async () => {
      await approve(adminToken).expect(200);
      const id = data<{ id: string }>(await withdraw(agent.apiKey, mockId, '?version=1').expect(202)).id;
      await approve(adminToken, 2).expect(200);

      await decide(id).expect(200);

      expect(await requestRow(id)).toMatchObject({ status: 'failed' });
      expect(await row()).toMatchObject({ approvedVersion: 2 });
    });

    it('holds a withdrawal the same way', async () => {
      await approve(adminToken).expect(200);

      const id = data<{ id: string }>(await withdraw(agent.apiKey).expect(202)).id;
      expect(await row()).toMatchObject({ approvedVersion: 1 });
      await decide(id).expect(200);

      expect(await row()).toMatchObject(unmarked);
    });

    it('fails the decided request without a mark when the mock was archived before the decision', async () => {
      const id = await held();
      await prisma.mock.update({ where: { id: mockId }, data: { status: 'ARCHIVED' } });
      const warn = vi.spyOn(Logger.prototype, 'warn');

      try {
        await decide(id).expect(200);

        // The row stores the error's class only; the refusal it was is named by the engine's warning.
        expect(await requestRow(id)).toMatchObject({ status: 'failed', result: { error: 'execution-failed', name: 'MockException' } });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`approval request ${id} failed to execute: mocks.archived`));
      } finally {
        warn.mockRestore();
      }
      expect(await row()).toMatchObject(unmarked);
      expect(await audits()).toEqual([]);
    });

    it.each([
      ['the mock was deleted', 'mocks.notFound', () => request(server).delete(`/api/projects/web/mocks/${mockId}`)
        .set(as(adminToken)).expect(204)],
      ['the version expired', 'mocks.versionExpired', () => prisma.mockVersion.updateMany({
        where: { mockId, version: 1 }, data: { expiredAt: new Date() },
      })],
    ] as [string, string, () => PromiseLike<unknown>][])(
      'fails the decided request without a mark when %s before the decision',
      async (_case, refusal, change) => {
        const id = await held();
        await change();
        const warn = vi.spyOn(Logger.prototype, 'warn');

        try {
          await decide(id).expect(200);

          expect(await requestRow(id)).toMatchObject({ status: 'failed', result: { error: 'execution-failed', name: 'MockException' } });
          expect(warn).toHaveBeenCalledWith(expect.stringContaining(`approval request ${id} failed to execute: ${refusal}`));
        } finally {
          warn.mockRestore();
        }
        expect(await prisma.mock.count({ where: { id: mockId, approvedVersion: { not: null } } })).toBe(0);
        expect(await audits()).toEqual([]);
      },
    );
  });
});
