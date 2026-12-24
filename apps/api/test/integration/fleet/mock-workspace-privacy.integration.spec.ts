/**
 * mock-workspace-threads: a mock of a workspace thread is stored under its creator's home project and belongs to no
 * project. Every project door answers it as it answers a mock that does not exist, and writes nothing — for its own
 * creator too, for another member, both holding every key of the home project, and for the global admin.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mock-workspace-privacy.integration.spec.ts
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { ARTIFACT_STORE, type ArtifactStore } from '../../../src/fleet/artifacts/artifact-store';
import { AssistantToolExecutor } from '../../../src/fleet/assistant/assistant-tool.executor';
import { MockCommentsService } from '../../../src/fleet/mocks/mock-comments.service';
import { MockManageService } from '../../../src/fleet/mocks/mock-manage.service';
import { MockReadService } from '../../../src/fleet/mocks/mock-read.service';
import { MocksService } from '../../../src/fleet/mocks/mocks.service';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { enrollRunner, FLEET_CAPS, seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { bootHttpApp, data, loginToken, resetThrottle, TEST_PASSWORD_HASH } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

const HTML = '<!doctype html><html><body><p>private</p></body></html>';
const MISSING = 'missing-mock-id';

type Who = 'owner' | 'other' | 'admin';
type Verb = 'get' | 'post' | 'put' | 'patch' | 'delete';
/** A project route under one mock id; `comment` is the workspace mock's own comment in both calls. */
type Door = [name: string, verb: Verb, path: (mockId: string, comment: string) => string, body?: object];

const DOORS: Door[] = [
  ['view', 'get', (id) => `mocks/${id}`],
  ['content', 'get', (id) => `mocks/${id}/versions/1/content`],
  ['comment list', 'get', (id) => `mocks/${id}/comments`],
  ['comment create', 'post', (id) => `mocks/${id}/comments`, { version: 1, body: 'Intruding' }],
  ['comment reply', 'post', (id) => `mocks/${id}/comments`, { version: 1, body: 'Intruding' }],
  ['comment edit', 'patch', (id, c) => `mocks/${id}/comments/${c}`, { body: 'Rewritten' }],
  ['comment resolve', 'put', (id, c) => `mocks/${id}/comments/${c}/resolved`, { resolved: true }],
  ['comment delete', 'delete', (id, c) => `mocks/${id}/comments/${c}`],
  ['comment send', 'post', (id) => `mocks/${id}/comments/send`, {}],
  ['rename', 'patch', (id) => `mocks/${id}`, { title: 'Taken' }],
  ['targets', 'put', (id) => `mocks/${id}/targets`, { repoIds: [] }],
  ['archive', 'post', (id) => `mocks/${id}/archive`],
  ['restore', 'post', (id) => `mocks/${id}/restore`],
  ['delete', 'delete', (id) => `mocks/${id}`],
  ['approve', 'put', (id) => `mocks/${id}/approval`, { version: 1 }],
  ['withdraw approval', 'delete', (id) => `mocks/${id}/approval`],
];

describeIntegration('workspace mocks stay off project surfaces (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let artifactDir: string;
  let runnerId: string;
  let runnerKey: string;
  let workspaceThreadId: string;
  let projectThreadId: string;
  let workspaceMockId: string;
  let projectMockId: string;
  let commentId: string;
  let ticketId: string;
  let ownerId: string;
  const tokens = {} as Record<Who, string>;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];
  const savedThreadsEnabled = process.env['FLEET_THREADS_ENABLED'];

  const as = (who: Who) => ({ Authorization: `Bearer ${tokens[who]}` });
  const call = (who: Who, verb: Verb, path: string, body?: object) => {
    const pending = request(server)[verb](`/api/projects/web/${path}`).set(as(who));
    return body === undefined ? pending : pending.send(body);
  };
  const answerOf = ({ status, body }: { status: number; body: unknown }) => ({ status, body });

  /** Everything a project door could have written. */
  const written = async () => ({
    mocks: await prisma.mock.findMany({ orderBy: { id: 'asc' } }),
    versions: await prisma.mockVersion.findMany({ orderBy: { id: 'asc' } }),
    comments: await prisma.mockComment.findMany({ orderBy: { id: 'asc' } }),
    audits: await prisma.auditEntry.count({ where: { resourceType: { in: ['mock', 'mock-comment'] } } }),
    messages: await prisma.chatMessage.count(),
    approvals: await prisma.approvalRequest.count(),
  });

  const member = async (email: string, name: string) => {
    const user = await prisma.user.create({ data: { email, name, passwordHash: TEST_PASSWORD_HASH } });
    await grantBaseline(prisma, { type: 'USER', id: user.id });
    await grantRole(prisma, { type: 'USER', id: user.id }, 'project-admin', world.projectId);
    resetThrottle(app);
    return { id: user.id, token: await loginToken(server, email) };
  };

  const newThread = async (createdById: string, kind: 'PROJECT' | 'WORKSPACE') => (await prisma.chatThread.create({
    data: {
      projectId: world.projectId, kind, title: `${kind} mocks`, createdById, createdByType: 'USER',
      backend: { kind: 'native', model: 'm1' }, skills: [],
    },
  })).id;

  /** An approved, commented, ticket-linked mock of one version, with its bytes in the artifact store. */
  const newMock = async (threadId: string, slug: string) => {
    const mock = await prisma.mock.create({
      data: {
        projectId: world.projectId, threadId, ticketId, title: slug, slug, createdByType: 'USER', createdById: ownerId,
        latestVersion: 1, approvedVersion: 1, approvedAt: new Date(), approvedByType: 'USER', approvedById: ownerId,
      },
    });
    const bytes = Buffer.from(HTML, 'utf8');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const storageKey = `mocks/${mock.id}/1`;
    await app.get<ArtifactStore>(ARTIFACT_STORE, { strict: false })
      .put(storageKey, Readable.from(bytes), { maxBytes: bytes.byteLength, expectedSha256: sha256 });
    await prisma.mockVersion.create({
      data: {
        mockId: mock.id, version: 1, storageKey, bytes: bytes.byteLength, sha256, note: '',
        createdByType: 'USER', createdById: ownerId,
      },
    });
    const comment = await prisma.mockComment.create({
      data: { mockId: mock.id, version: 1, authorType: 'USER', authorId: ownerId, body: 'Mine' },
    });
    return { mockId: mock.id, commentId: comment.id };
  };

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-mock-workspace-privacy-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    app.get<IFleetConfig>(FLEET_CFG, { strict: false }).threadsEnabled = true;
    ({ runnerId, apiKey: runnerKey } = await enrollRunner(server, world.tokens.root, 'privacy-reader', {
      capabilities: {
        ...FLEET_CAPS, threadWrite: true, projectThreads: true, workspaceThreads: true, threadModes: true,
        threadBackends: { native: ['m1'], acp: [] },
      },
    }));

    const owner = await member('kl@koda.test', 'KL');
    const other = await member('mei@koda.test', 'Mei');
    ownerId = owner.id;
    tokens.owner = owner.token;
    tokens.other = other.token;
    // The GLOBAL admin, who holds every key there is.
    tokens.admin = world.tokens.root;
    ticketId = (await prisma.ticket.create({
      data: { projectId: world.projectId, number: 41, type: 'TASK', title: 'Checkout' },
    })).id;
    workspaceThreadId = await newThread(ownerId, 'WORKSPACE');
    projectThreadId = await newThread(ownerId, 'PROJECT');
    ({ mockId: workspaceMockId, commentId } = await newMock(workspaceThreadId, 'private-row'));
    ({ mockId: projectMockId } = await newMock(projectThreadId, 'shared-row'));
  }, 180_000);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      if (savedArtifactDir === undefined) delete process.env['FLEET_ARTIFACT_DIR'];
      else process.env['FLEET_ARTIFACT_DIR'] = savedArtifactDir;
      if (savedThreadsEnabled === undefined) delete process.env['FLEET_THREADS_ENABLED'];
      else process.env['FLEET_THREADS_ENABLED'] = savedThreadsEnabled;
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => resetThrottle(app));

  it('the seeded workspace mock is real: its creator reaches it through the workspace door', async () => {
    const reads = app.get(MockReadService, { strict: false });
    const mine = { kind: 'workspace', userId: ownerId } as const;

    await expect(reads.get(mine, workspaceMockId)).resolves.toMatchObject({ id: workspaceMockId, openComments: 1 });
    await expect(reads.listForThread(mine, workspaceThreadId)).resolves.toHaveLength(1);
    await expect(reads.readContent(mine, workspaceMockId, '1')).resolves.toMatchObject({ bytes: Buffer.byteLength(HTML) });
  });

  describe.each(['owner', 'other', 'admin'] as const)('asked by the %s (project admins, and the global admin)', (who) => {
    it.each(DOORS)('%s answers as for a missing mock and writes nothing', async (name, verb, path, body) => {
      const sent = name === 'comment reply' ? { ...body, parentId: commentId } : body;
      const before = await written();

      const control = await call(who, verb, path(MISSING, commentId), sent);
      const response = await call(who, verb, path(workspaceMockId, commentId), sent);

      expect(control.status).toBe(404);
      expect(answerOf(response)).toEqual(answerOf(control));
      expect(await written()).toEqual(before);
    });

    it.each([
      '', '?status=active', '?status=all', '?status=archived', '?approved=true', '?approved=false',
      '?openComments=true', '?ticket', '?status=all&approved=true&openComments=true&ticket',
    ])('the project list %j holds no workspace mock', async (query) => {
      const listed = data<{ items: { id: string }[]; total: number }>(
        await call(who, 'get', `mocks${query.replace('ticket', `ticketId=${ticketId}`)}`).expect(200),
      );

      expect(listed.items.map((item) => item.id)).not.toContain(workspaceMockId);
      // The project mock beside it shows where the filter admits one, so an empty answer is not a broken query.
      const admitsProjectMock = !query.includes('archived') && !query.includes('approved=false');
      expect(listed.total).toBe(admitsProjectMock ? 1 : 0);
    });

    it("the project's thread list answers the workspace thread as a missing thread", async () => {
      const control = await call(who, 'get', 'threads/missing-thread-id/mocks');
      const response = await call(who, 'get', `threads/${workspaceThreadId}/mocks`);

      expect(control.status).toBe(404);
      expect(answerOf(response)).toEqual(answerOf(control));
    });
  });

  it("a project mock's comment path refuses a workspace mock's comment", async () => {
    const attempts: [Verb, string, object?][] = [
      ['patch', `mocks/${projectMockId}/comments/${commentId}`, { body: 'Rewritten' }],
      ['put', `mocks/${projectMockId}/comments/${commentId}/resolved`, { resolved: true }],
      ['delete', `mocks/${projectMockId}/comments/${commentId}`],
    ];
    const before = await written();

    for (const [verb, path, body] of attempts) {
      const control = await call('admin', verb, path.replace(commentId, 'missing-comment-id'), body);
      const response = await call('admin', verb, path, body);

      expect(control.status).toBe(404);
      expect(answerOf(response)).toEqual(answerOf(control));
    }
    const replyTo = (parentId: string) => call('admin', 'post', `mocks/${projectMockId}/comments`, { version: 1, body: 'x', parentId });
    const control = await replyTo('missing-comment-id');
    const reply = await replyTo(commentId);
    expect(reply.status).toBe(400);
    expect(answerOf(reply)).toEqual(answerOf(control));
    expect(await written()).toEqual(before);
  });

  describe('approval held by policy', () => {
    // An agent's approval is held by the policy; a person's own decision is not.
    let agentKey: string;
    const approveAsAgent = (mockId: string) => request(server).put(`/api/projects/web/mocks/${mockId}/approval`)
      .set({ Authorization: `Bearer ${agentKey}` }).send({ version: 1 });

    beforeAll(async () => {
      const agent = await seedFleetHttpAgent(server, world.tokens.root);
      await grantRole(prisma, { type: 'AGENT', id: agent.id }, 'project-admin', world.projectId);
      agentKey = agent.apiKey;
      await prisma.approvalPolicy.create({ data: {
        selector: 'privacy-mock-approve', permissionPattern: 'mock.approve', mode: 'human',
        updatedByType: 'USER', updatedById: ownerId,
      } });
    });

    afterAll(async () => {
      await prisma.approvalPolicy.deleteMany();
    });

    it('opens no request for a workspace mock: the route answers 404 first', async () => {
      const before = await written();

      await approveAsAgent(workspaceMockId).expect(404);

      expect(await written()).toEqual(before);
    });

    /** Holds an agent's approval of an unapproved project mock, lets `change` act on its thread, then approves it. */
    const holdThenDecide = async (slug: string, change: (threadId: string) => Promise<unknown>) => {
      const threadId = await newThread(ownerId, 'PROJECT');
      const { mockId } = await newMock(threadId, slug);
      await prisma.mock.update({
        where: { id: mockId }, data: { approvedVersion: null, approvedAt: null, approvedByType: null, approvedById: null },
      });
      const held = data<{ id: string }>(await approveAsAgent(mockId).expect(202));
      await change(threadId);
      await request(server).post(`/api/approvals/${held.id}/decisions`)
        .set({ Authorization: `Bearer ${world.tokens.root}` }).send({ decision: 'approve' }).expect(200);
      return {
        request: await prisma.approvalRequest.findUniqueOrThrow({ where: { id: held.id } }),
        mock: await prisma.mock.findUniqueOrThrow({ where: { id: mockId } }),
        audits: await prisma.auditEntry.count({ where: { key: 'mock.approve', resourceId: mockId } }),
      };
    };

    // No request can be opened for a workspace mock, so one is held for a project mock whose thread then changes.
    it('a held approval whose mock is a workspace mock when it runs fails and marks nothing', async () => {
      const refused = await holdThenDecide('held-row', (threadId) =>
        prisma.chatThread.update({ where: { id: threadId }, data: { kind: 'WORKSPACE' } }));

      // The engine keeps the error's class, not its message; the case below shows the thread's kind is the cause.
      expect(refused.request).toMatchObject({ status: 'failed', result: { name: 'MockException' } });
      expect(refused.mock).toMatchObject({ approvedVersion: null, approvedById: null });
      expect(refused.audits).toBe(0);
    });

    it('the same held approval executes while the thread stays a project thread', async () => {
      const ran = await holdThenDecide('held-control', async () => undefined);

      expect(ran.request.status).toBe('executed');
      expect(ran.mock).toMatchObject({ approvedVersion: 1 });
      expect(ran.audits).toBe(1);
    });
  });

  it('the mock write tools answer a project thread as for a missing mock, and a WORKSPACE thread takes no project argument', async () => {
    const executor = app.get(AssistantToolExecutor, { strict: false });
    const threadJob = async (threadPath: string) => {
      await request(server).post(`${threadPath}/messages`).set({ Authorization: `Bearer ${world.tokens.dev}` })
        .send({ text: 'mock', clientMessageId: `tools-${threadPath.split('/').pop()}` }).expect(201);
      const threadId = threadPath.split('/').pop() as string;
      return (await prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' } })).id;
    };
    const created = async (path: string, body: object) => `${path}/${data<{ id: string }>(
      await request(server).post(path).set({ Authorization: `Bearer ${world.tokens.dev}` }).send(body).expect(201),
    ).id}`;
    const projectJob = await threadJob(await created('/api/projects/web/threads', {
      kind: 'PROJECT', title: 'Tools', backend: { kind: 'native', model: 'm1' },
    }));
    const workspaceJob = await threadJob(await created('/api/threads', {
      title: 'Tools', backend: { kind: 'native', model: 'm1' }, homeProject: 'web',
    }));
    let calls = 0;
    const run = (jobId: string, name: string, input: unknown) =>
      executor.execute({ jobId, toolCallId: `privacy-tool-${++calls}`, name, input });
    const writes = (mockId: string): [string, object][] => [
      ['koda_publish_mock', { title: 'Taken', html: HTML, mockId }],
      ['koda_edit_mock', { mockId, edits: [{ oldText: 'private', newText: 'taken' }] }],
    ];
    const before = await written();

    for (const [index, [name, input]] of writes(workspaceMockId).entries()) {
      const control = await run(projectJob, name, writes(MISSING)[index][1]);
      expect(control).toEqual({ content: 'not_found', isError: true });
      expect(await run(projectJob, name, input)).toEqual(control);
    }
    for (const name of ['koda_publish_mock', 'koda_list_mocks', 'koda_get_mock']) {
      expect(await run(workspaceJob, name, { title: 'Mine', html: HTML, mockId: workspaceMockId, project: 'web' }))
        .toEqual({ content: 'invalid_input: project', isError: true });
    }
    expect(await run(workspaceJob, 'koda_publish_mock', { title: 'Mine', html: HTML, project: 'web' })).toMatchObject({ isError: true });
    const after = await written();
    expect({ ...after, messages: 0 }).toEqual({ ...before, messages: 0 });
  });

  it('the project mock is still served, so the refusals above are about the thread', async () => {
    await call('other', 'get', `mocks/${projectMockId}`).expect(200);
    await call('other', 'get', `mocks/${projectMockId}/versions/1/content`).expect(200);
  });

  it('a runner job of another thread cannot fetch it', async () => {
    const threadId = data<{ id: string }>(await request(server).post('/api/projects/web/threads')
      .set({ Authorization: `Bearer ${world.tokens.dev}` })
      .send({ repoId: world.repoId, feature: 'privacy', title: 'Privacy', backend: { kind: 'native', model: 'm1' } })
      .expect(201)).id;
    await request(server).post(`/api/projects/web/threads/${threadId}/messages`)
      .set({ Authorization: `Bearer ${world.tokens.dev}` })
      .send({ text: 'mock', clientMessageId: 'privacy-1' }).expect(201);
    const job = await prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' } });
    await prisma.fleetJob.update({ where: { id: job.id }, data: { state: 'RUNNING', runnerId, leaseEpoch: 17 } });
    const fetch = (mockId: string) => request(server)
      .get(`/api/fleet/runner/jobs/${job.id}/thread-mocks/${mockId}/versions/1?leaseEpoch=17`)
      .set({ Authorization: `Bearer ${runnerKey}` });
    const before = await written();

    const control = await fetch(MISSING);
    const response = await fetch(workspaceMockId);

    expect(control.status).toBe(404);
    expect(answerOf(response)).toEqual(answerOf(control));
    expect(await written()).toEqual(before);
  });

  // The mock tools of a project thread name a mock or comment by id and pass the project's scope to these services.
  it('the services the project thread tools use do not reach it through the project scope', async () => {
    const door = { kind: 'project', projectId: world.projectId } as const;
    const mocks = app.get(MocksService, { strict: false });
    const comments = app.get(MockCommentsService, { strict: false });

    await expect(mocks.readHtml(door, workspaceMockId)).rejects.toMatchObject({ prefix: 'mocks.notFound' });
    await expect(mocks.listForThread(door, workspaceThreadId)).resolves.toEqual([]);
    await expect(comments.list(door, workspaceMockId)).rejects.toMatchObject({ prefix: 'mocks.notFound' });
    await expect(comments.locate(door, commentId)).rejects.toMatchObject({ prefix: 'mocks.commentNotFound' });
  });

  it('a change made through the workspace door shows in no project audit log', async () => {
    const { mockId } = await newMock(workspaceThreadId, 'audited-row');
    const mine = { kind: 'workspace', userId: ownerId } as const;
    const actor = { type: 'USER' as const, id: ownerId };

    await withTestActor(actor, async () => {
      await app.get(MockCommentsService, { strict: false }).create(actor, mine, mockId, { version: 1, body: 'Blue' });
      await app.get(MockManageService, { strict: false }).rename(actor, mine, mockId, 'Renamed', false);
    });

    const entries = await prisma.auditEntry.findMany({ where: { key: { startsWith: 'mock.workspace.' } } });
    expect(entries.map((entry) => entry.key).sort()).toEqual(['mock.workspace.comment', 'mock.workspace.manage']);
    expect(entries.map((entry) => entry.projectId)).toEqual([null, null]);
    // The slug is made from the title, so it names a private mock to whoever reads the global log.
    expect(JSON.stringify(entries.map((entry) => entry.summary))).not.toContain('audited-row');
    const log = await request(server).get(`/api/audit?projectId=${world.projectId}`)
      .set({ Authorization: `Bearer ${world.tokens.root}` }).expect(200);
    expect(JSON.stringify(log.body)).not.toContain(mockId);
  });
});
