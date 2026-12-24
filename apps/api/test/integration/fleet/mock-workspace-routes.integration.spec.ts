/**
 * mock-workspace-threads: the HTTP routes under `threads/:id/mocks`, through which the creator of a workspace thread
 * views, comments on, sends and manages its mocks. Every route answers anyone and anything else as an id that names
 * nothing, and writes nothing, whatever keys the caller holds.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mock-workspace-routes.integration.spec.ts
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { ThreadEventBus } from '../../../src/live/thread-event-bus';
import { grantKeys, seedWaitPolicy } from '../../../src/approvals/test-helpers/approval-fixtures';
import { grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb } from '../../helpers/action-context';
import { enrollRunner, FLEET_CAPS, seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';
import { seedThreadJobFor, type SeedThreadOptions, type ThreadJobSeed } from '../../helpers/thread-fixtures';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

const HTML = '<!doctype html><html><body><p>secret plan</p></body></html>';
const ANCHOR = { selector: 'body > p:nth-of-type(1)', text: 'secret plan', x: 0.5, y: 0.25, frameWidth: 800 };

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
interface Route { method: Method; path: string; body?: object }
type Comment = Record<string, unknown> & { id: string; body: string; sentAt: string | null; replies: Comment[] };

/** Every route that names a mock; `commentId` routes are included. */
const mockRoutes = (thread: string, mock: string, comment: string): Route[] => {
  const base = `/api/threads/${thread}/mocks/${mock}`;
  return [
    { method: 'get', path: base },
    { method: 'get', path: `${base}/versions/1/content` },
    { method: 'get', path: `${base}/comments` },
    { method: 'post', path: `${base}/comments`, body: { version: 1, body: 'Intruding' } },
    { method: 'post', path: `${base}/comments/send`, body: {} },
    { method: 'post', path: `${base}/comments/send`, body: { mine: true } },
    { method: 'patch', path: `${base}/comments/${comment}`, body: { body: 'Intruding' } },
    { method: 'put', path: `${base}/comments/${comment}/resolved`, body: { resolved: true } },
    { method: 'delete', path: `${base}/comments/${comment}` },
    { method: 'patch', path: base, body: { title: 'Taken' } },
    { method: 'post', path: `${base}/archive` },
    { method: 'post', path: `${base}/restore` },
    { method: 'delete', path: base },
  ];
};
const allRoutes = (thread: string, mock: string, comment: string): Route[] =>
  [{ method: 'get', path: `/api/threads/${thread}/mocks` }, ...mockRoutes(thread, mock, comment)];

describeIntegration('workspace mock routes (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let artifactDir: string;
  let runner: { runnerId: string; apiKey: string };
  let mine: ThreadJobSeed;
  let second: ThreadJobSeed;
  let project: ThreadJobSeed;
  let mockId: string;
  let commentId: string;
  let otherMockId: string;
  let otherCommentId: string;
  let projectMockId: string;
  let projectCommentId: string;
  let calls = 0;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];
  const savedThreadsEnabled = process.env['FLEET_THREADS_ENABLED'];

  const seedJob = (options: SeedThreadOptions) => seedThreadJobFor(prisma, world, runner, options);
  const publish = async (job: ThreadJobSeed, title: string): Promise<string> => {
    const result = data<{ content: string; isError: boolean }>(await request(server)
      .post(`/api/fleet/runner/jobs/${job.jobId}/tools/koda_publish_mock?leaseEpoch=1`)
      .set({ Authorization: `Bearer ${job.runnerKey}` })
      .send({ toolCallId: `ws-route-${++calls}`, input: { title, html: HTML } })
      .expect(200));
    expect(result.isError).toBe(false);
    return /^mock (\S+) v/.exec(result.content)?.[1] ?? '';
  };

  const call = (route: Route, token: string) => {
    resetThrottle(app);
    const pending = request(server)[route.method](route.path).set({ Authorization: `Bearer ${token}` });
    return route.body ? pending.send(route.body) : pending;
  };
  const asOwner = (route: Route) => call(route, world.tokens.dev);
  const base = (mock = mockId, thread = mine.threadId) => `/api/threads/${thread}/mocks/${mock}`;
  const comments = (mock = mockId, thread = mine.threadId) => `${base(mock, thread)}/comments`;
  const add = async (body: Record<string, unknown> = {}, mock = mockId) =>
    data<Comment>(await asOwner({ method: 'post', path: comments(mock), body: { version: 1, body: 'Make it blue', ...body } }).expect(201));
  const listed = async (mock = mockId) => data<Comment[]>(await asOwner({ method: 'get', path: comments(mock) }).expect(200));
  const messages = () => prisma.chatMessage.findMany({ where: { threadId: mine.threadId }, orderBy: { seq: 'asc' } });
  const rowOf = (id: string) => prisma.mockComment.findUniqueOrThrow({ where: { id } });

  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });

  const written = async () => ({
    mocks: await prisma.mock.findMany({ orderBy: { id: 'asc' } }),
    versions: await prisma.mockVersion.findMany({ orderBy: { id: 'asc' } }),
    comments: await prisma.mockComment.findMany({ orderBy: { id: 'asc' } }),
    audits: await prisma.auditEntry.count(),
    messages: await prisma.chatMessage.count(),
    approvals: await prisma.approvalRequest.count(),
    files: files(artifactDir).sort(),
  });

  const answerOf = async (route: Route, token: string) => {
    const response = await call(route, token);
    return { status: response.status, message: (response.body as { message?: unknown }).message };
  };

  /** Each route at a target answers as the same route at ids that name nothing, and writes nothing. */
  const expectSameAsMissing = async (token: string, targets: Route[], controls: Route[], status: number) => {
    const before = await written();
    for (const [index, route] of targets.entries()) {
      const control = await answerOf(controls[index] as Route, token);
      expect([route.method, route.path, control.status]).toEqual([route.method, route.path, status]);
      expect([route.method, route.path, await answerOf(route, token)]).toEqual([route.method, route.path, control]);
    }
    expect(await written()).toEqual(before);
  };

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-mock-workspace-routes-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    app.get<IFleetConfig>(FLEET_CFG, { strict: false }).threadsEnabled = true;
    runner = await enrollRunner(server, world.tokens.root, 'workspace-viewer');
    // A send into a thread with a live session needs its runner to be a current, thread-capable one.
    await prisma.runner.update({
      where: { id: runner.runnerId }, data: { protocolVersion: 4, capabilities: { ...FLEET_CAPS, threadWrite: true } satisfies RunnerCapabilities as object },
    });
    mine = await seedJob({ kind: 'WORKSPACE' });
    second = await seedJob({ kind: 'WORKSPACE' });
    project = await seedJob({ kind: 'PROJECT' });
    mockId = await publish(mine, 'Quiet launch');
    otherMockId = await publish(mine, 'Other screen');
    projectMockId = await publish(project, 'Shared screen');
    projectCommentId = (await prisma.mockComment.create({
      data: { mockId: projectMockId, version: 1, authorType: 'USER', authorId: world.ids.dev, body: 'Shared note' },
    })).id;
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

  describe('for the creator', () => {
    it('lists the thread\'s mocks, and reads one with its turn state', async () => {
      const list = data<{ id: string; threadTurnOpen: boolean }[]>(
        await asOwner({ method: 'get', path: `/api/threads/${mine.threadId}/mocks` }).expect(200));
      expect(list.map((mock) => mock.id).sort()).toEqual([mockId, otherMockId].sort());
      expect(list.every((mock) => mock.threadTurnOpen === false)).toBe(true);
      expect(data(await asOwner({ method: 'get', path: `/api/threads/${second.threadId}/mocks` }).expect(200))).toEqual([]);

      const read = async () => data<Record<string, unknown>>(await asOwner({ method: 'get', path: base() }).expect(200));
      expect(await read()).toMatchObject({ id: mockId, title: 'Quiet launch', latestVersion: 1, threadTurnOpen: false });
      const message = await prisma.chatMessage.create({
        data: { threadId: mine.threadId, seq: 900, role: 'user', authorUserId: world.ids.dev, content: 'go', status: 'pending' },
      });
      expect(await read()).toMatchObject({ threadTurnOpen: true });
      await prisma.chatMessage.delete({ where: { id: message.id } });
    });

    it('downloads the bytes of a version as an attachment only', async () => {
      const response = await asOwner({ method: 'get', path: `${base()}/versions/1/content` })
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => done(null, Buffer.concat(chunks)));
        })
        .expect(200);

      expect((response.body as Buffer).toString('utf8')).toBe(HTML);
      expect(response.headers).toMatchObject({
        'content-type': 'application/octet-stream',
        'content-length': String(Buffer.byteLength(HTML)),
        'content-disposition': 'attachment; filename="quiet-launch-v1.html"',
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, max-age=86400',
      });
    });

    it('comments with an anchor, replies, edits, resolves, reopens and deletes, announcing each on the thread', async () => {
      const events: string[] = [];
      const stop = app.get(ThreadEventBus, { strict: false }).subscribe(mine.threadId, (event) => events.push(event.type));
      const top = await add({ anchor: ANCHOR });
      expect(top).toMatchObject({ body: 'Make it blue', anchor: ANCHOR });
      expect(events).toEqual(['thread']);
      const reply = await add({ body: 'Agreed', parentId: top.id });
      const path = `${comments()}/${top.id}`;

      expect(data(await asOwner({ method: 'patch', path, body: { body: 'Make it green' } }).expect(200)))
        .toMatchObject({ body: 'Make it green' });
      expect(data<Comment>(await asOwner({ method: 'put', path: `${path}/resolved`, body: { resolved: true } }).expect(200))
        .resolvedAt).not.toBeNull();
      expect(data(await asOwner({ method: 'put', path: `${path}/resolved`, body: { resolved: false } }).expect(200)))
        .toMatchObject({ resolvedAt: null });
      expect((await listed())[0]).toMatchObject({ id: top.id, replies: [{ id: reply.id, body: 'Agreed' }] });
      // Another author's comment goes under `mock.workspace.manage`.
      const agentReply = await prisma.mockComment.create({
        data: { mockId, version: 1, parentId: top.id, authorType: 'ASSISTANT', authorId: world.ids.dev, body: 'Done' },
      });
      await asOwner({ method: 'delete', path: `${comments()}/${agentReply.id}` }).expect(204);
      await asOwner({ method: 'delete', path: `${comments()}/${reply.id}` }).expect(204);
      stop();

      expect(events).toHaveLength(7);
      expect((await rowOf(agentReply.id)).deletedAt).not.toBeNull();
      const audit = await prisma.auditEntry.findMany({ where: { resourceType: 'mock-comment' } });
      expect([...new Set(audit.map((entry) => entry.key))].sort()).toEqual(['mock.workspace.comment', 'mock.workspace.manage']);
      expect(audit.every((entry) => entry.projectId === null)).toBe(true);
    });

    it('refuses a client message id a mock send reserves on the public message route', async () => {
      const response = await asOwner({
        method: 'post', path: `/api/threads/${mine.threadId}/messages`,
        body: { text: 'forged', clientMessageId: 'mock-send-forged' },
      }).expect(400);

      expect(response.body).toHaveProperty('message');
      expect(await messages()).toEqual([]);
    });

    it('sends the open comments as one message of the thread, and only the caller\'s own with mine', async () => {
      await prisma.mockComment.deleteMany({ where: { mockId } });
      const own = await add({ body: 'Bigger title' });
      const foreign = await prisma.mockComment.create({
        data: { mockId, version: 1, authorType: 'ASSISTANT', authorId: world.ids.dev, body: 'Noted by the assistant' },
      });
      const send = (body: object) => asOwner({ method: 'post', path: `${comments()}/send`, body });

      const first = data<{ sent: number; messageId: string; changed: number }>(await send({ mine: true }).expect(200));
      expect(first).toEqual({ sent: 1, messageId: expect.any(String), changed: 0 });
      expect((await rowOf(own.id)).sentMessageId).toBe(first.messageId);
      expect((await rowOf(foreign.id)).sentAt).toBeNull();
      expect(data(await send({ mine: true }).expect(200))).toEqual({ sent: 0, messageId: null, changed: 0 });

      const rest = data<{ sent: number; messageId: string }>(await send({}).expect(200));
      expect(rest.sent).toBe(1);
      expect((await send({}).expect(409)).body).toMatchObject({ ret: 409 });

      const sent = await messages();
      expect(sent.map((message) => message.id)).toEqual([first.messageId, rest.messageId]);
      expect(sent[0]?.content).toContain('Bigger title');
      expect(sent[0]?.clientMessageId).toMatch(/^mock-send-/);
      const entries = await prisma.auditEntry.findMany({ where: { resourceType: 'mock', key: 'mock.workspace.comment' } });
      expect(entries).toHaveLength(2);
      expect(entries.every((entry) => entry.projectId === null)).toBe(true);
      expect(JSON.stringify(entries.map((entry) => entry.summary))).not.toMatch(/quiet|launch/i);
    });

    it('returns the comments of a discarded message to unsent', async () => {
      await prisma.mockComment.deleteMany({ where: { mockId } });
      const comment = await add({ body: 'Move the button' });
      const { messageId } = data<{ messageId: string }>(
        await asOwner({ method: 'post', path: `${comments()}/send`, body: {} }).expect(200));
      // Only a waiting message can be discarded.
      await prisma.chatMessage.update({ where: { id: messageId }, data: { status: 'waiting' } });

      await asOwner({ method: 'post', path: `/api/threads/${mine.threadId}/messages/${messageId}/discard` }).expect(200);

      expect(await rowOf(comment.id)).toMatchObject({ sentAt: null, sentMessageId: null });
    });
  });

  // A direct human satisfies every approval mode, so only an agent that owns a workspace thread is ever held.
  describe('for an agent that owns a workspace thread', () => {
    it('holds a send for approval, and marks the comments once its message is created', async () => {
      const agent = await seedFleetHttpAgent(server, world.tokens.root);
      await grantKeys(prisma, { type: 'AGENT', id: agent.id }, [
        'mock.workspace.create', 'mock.workspace.read', 'mock.workspace.comment', 'thread.workspace.message.send',
      ], null);
      await grantKeys(prisma, { type: 'AGENT', id: agent.id }, ['project.read', 'thread.create'], world.projectId);
      const job = await seedJob({ kind: 'WORKSPACE', createdById: agent.id });
      await prisma.chatThread.update({ where: { id: job.threadId }, data: { createdByType: 'AGENT' } });
      await prisma.fleetJob.update({ where: { id: job.jobId }, data: { requestedByType: 'AGENT' } });
      const own = await publish(job, 'Agent screen');
      const path = comments(own, job.threadId);
      const comment = data<Comment>(
        await call({ method: 'post', path, body: { version: 1, body: 'Hold this one' } }, agent.apiKey).expect(201));
      await seedWaitPolicy(prisma, 'thread.workspace.message.send', null);
      const sent = () => prisma.chatMessage.findMany({ where: { threadId: job.threadId } });

      const held = data<{ id: string }>(await call({ method: 'post', path: `${path}/send`, body: {} }, agent.apiKey).expect(202));
      expect(await rowOf(comment.id)).toMatchObject({ pendingSendId: expect.stringMatching(/^mock-send-/), sentAt: null });
      expect(await sent()).toEqual([]);

      await call({ method: 'post', path: `/api/approvals/${held.id}/decisions`, body: { decision: 'approve' } }, world.tokens.root)
        .expect(200);
      await prisma.approvalPolicy.deleteMany();

      const created = await sent();
      expect(created).toHaveLength(1);
      expect(await rowOf(comment.id)).toMatchObject({ sentMessageId: created[0]?.id, pendingSendId: null });
      expect((await rowOf(comment.id)).sentAt).not.toBeNull();
    });
  });

  describe('for anyone and anything else', () => {
    let agentKey: string;
    let keyedAgentKey: string;

    beforeAll(async () => {
      await prisma.mockComment.deleteMany({ where: { mockId: { in: [mockId, otherMockId] } } });
      commentId = (await add({ body: 'Make it blue' })).id;
      otherCommentId = (await add({ body: 'Elsewhere' }, otherMockId)).id;
      agentKey = (await seedFleetHttpAgent(server, world.tokens.root)).apiKey;
      const keyed = await seedFleetHttpAgent(server, world.tokens.root);
      await prisma.role.create({
        data: {
          key: 'workspace-mocks-all', name: 'Workspace mocks', scope: 'GLOBAL',
          permissions: [
            'mock.workspace.read', 'mock.workspace.create', 'mock.workspace.comment', 'mock.workspace.manage',
            'thread.workspace.message.send',
          ],
        },
      });
      await grantRole(prisma, { type: 'AGENT', id: keyed.id }, 'workspace-mocks-all', null);
      keyedAgentKey = keyed.apiKey;
    });

    const missing = () => allRoutes('missing-thread-id', 'missing-mock-id', 'missing-comment-id');

    it('answers a global admin who is not the creator as a thread that does not exist', async () => {
      await expectSameAsMissing(world.tokens.root, allRoutes(mine.threadId, mockId, commentId), missing(), 404);
    });

    it('answers another of the creator\'s workspace threads as a mock that does not exist', async () => {
      await expectSameAsMissing(world.tokens.dev,
        mockRoutes(second.threadId, mockId, commentId),
        mockRoutes(second.threadId, 'missing-mock-id', 'missing-comment-id'), 404);
    });

    it('answers a project mock under a workspace thread as a mock that does not exist', async () => {
      await expectSameAsMissing(world.tokens.dev,
        mockRoutes(mine.threadId, projectMockId, projectCommentId),
        mockRoutes(mine.threadId, 'missing-mock-id', 'missing-comment-id'), 404);
    });

    it('answers a project thread as a thread that does not exist', async () => {
      await expectSameAsMissing(world.tokens.dev,
        allRoutes(project.threadId, projectMockId, projectCommentId), missing(), 404);
    });

    it.each([['another mock of the thread', () => otherCommentId], ['a project mock', () => projectCommentId]])(
      'answers a comment of %s as a comment that does not exist', async (_name, foreign) => {
        const onComment = (id: string) => mockRoutes(mine.threadId, mockId, id).filter((route) => route.path.includes(id));
        await expectSameAsMissing(world.tokens.dev, onComment(foreign()), onComment('missing-comment-id'), 404);
        const before = await written();
        await asOwner({ method: 'post', path: comments(), body: { version: 1, body: 'x', parentId: foreign() } }).expect(400);
        expect(await written()).toEqual(before);
      });

    it('answers a project route with a workspace mock as a mock that does not exist', async () => {
      const at = (id: string): Route[] => [{ method: 'get', path: `/api/projects/web/mocks/${id}` }];
      await expectSameAsMissing(world.tokens.dev, at(mockId), at('missing-mock-id'), 404);
    });

    // The other person holds every `mock.workspace.*` key through the member baseline, and owns a thread and a mock.
    describe('another person with the same keys', () => {
      let theirs: ThreadJobSeed;
      let theirMockId: string;
      let theirCommentId: string;
      const asOther = (route: Route) => call(route, world.tokens.viewer);

      beforeAll(async () => {
        theirs = await seedJob({ kind: 'WORKSPACE', createdById: world.ids.viewer });
        theirMockId = await publish(theirs, 'Their screen');
        theirCommentId = data<Comment>(await asOther({
          method: 'post', path: comments(theirMockId, theirs.threadId), body: { version: 1, body: 'Theirs' },
        }).expect(201)).id;
      });

      it('answers them a thread of the creator as a thread that does not exist', async () => {
        await asOther({ method: 'get', path: base(theirMockId, theirs.threadId) }).expect(200);
        await expectSameAsMissing(world.tokens.viewer, allRoutes(mine.threadId, mockId, commentId), missing(), 404);
      });

      it('answers them the creator\'s mock under their own thread as a mock that does not exist', async () => {
        await expectSameAsMissing(world.tokens.viewer,
          mockRoutes(theirs.threadId, mockId, commentId),
          mockRoutes(theirs.threadId, 'missing-mock-id', 'missing-comment-id'), 404);
      });

      it('answers the creator their mock under the creator\'s thread as a mock that does not exist', async () => {
        await expectSameAsMissing(world.tokens.dev,
          mockRoutes(mine.threadId, theirMockId, theirCommentId),
          mockRoutes(mine.threadId, 'missing-mock-id', 'missing-comment-id'), 404);
      });
    });

    it('refuses an agent, which holds no workspace key', async () => {
      await expectSameAsMissing(agentKey, allRoutes(mine.threadId, mockId, commentId), missing(), 403);
    });

    it('answers an agent that holds the keys as a thread that does not exist', async () => {
      await expectSameAsMissing(keyedAgentKey, allRoutes(mine.threadId, mockId, commentId), missing(), 404);
    });

    it('has no approval or targets route', async () => {
      const before = await written();
      for (const [method, suffix] of [['put', 'approval'], ['delete', 'approval'], ['put', 'targets']] as const) {
        const route = { method, path: `${base()}/${suffix}`, body: { version: 1, repoIds: [] } };
        expect([method, suffix, (await asOwner(route)).status]).toEqual([method, suffix, 404]);
      }
      expect(await written()).toEqual(before);
    });
  });

  describe('managing', () => {
    it('renames, archives, restores and deletes, with the stored bytes gone', async () => {
      const read = async () => data<Record<string, unknown>>(await asOwner({ method: 'get', path: base() }).expect(200));
      expect(data(await asOwner({ method: 'patch', path: base(), body: { title: 'Loud launch' } }).expect(200)))
        .toMatchObject({ title: 'Loud launch', slug: 'quiet-launch' });
      expect(data(await asOwner({ method: 'post', path: `${base()}/archive` }).expect(200))).toMatchObject({ status: 'ARCHIVED' });
      expect(data(await asOwner({ method: 'post', path: `${base()}/restore` }).expect(200))).toMatchObject({ status: 'ACTIVE' });
      expect(await read()).toMatchObject({ status: 'ACTIVE' });
      const before = files(artifactDir).length;

      await asOwner({ method: 'delete', path: base() }).expect(204);

      expect(files(artifactDir)).toHaveLength(before - 1);
      expect(await prisma.mock.findUnique({ where: { id: mockId } })).toBeNull();
      await asOwner({ method: 'get', path: base() }).expect(404);
      const entries = await prisma.auditEntry.findMany({ where: { resourceId: mockId, key: 'mock.workspace.manage' } });
      expect(entries).toHaveLength(4);
      expect(entries.every((entry) => entry.projectId === null)).toBe(true);
      expect(JSON.stringify(entries.map((entry) => entry.summary))).not.toMatch(/quiet|launch/i);
    });
  });
});
