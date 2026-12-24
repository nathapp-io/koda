import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mock-comments: the HTTP routes of a mock's comments — permission, project and thread visibility, input checks,
 * author names, the comment counts on the mock reads, and sending the open comments to the thread.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mock-comment-routes.integration.spec.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, type PrismaClient } from '../../../src/generated/prisma/client';
import { ApprovalRouteGate } from '../../../src/approvals/route/approval-route-gate';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { AssistantToolExecutor } from '../../../src/fleet/assistant/assistant-tool.executor';
import { MockCommentsService } from '../../../src/fleet/mocks/mock-comments.service';
import { MocksService } from '../../../src/fleet/mocks/mocks.service';
import { ThreadEventBus } from '../../../src/live/thread-event-bus';
import { grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { seedWaitPolicy } from '../../../src/approvals/test-helpers/approval-fixtures';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { bootHttpApp, resetThrottle, data, loginToken, TEST_PASSWORD_HASH } from '../../helpers/http-app';
import { seedFleetHttpAgent, FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

const HTML = '<!doctype html><html><body><p>one</p></body></html>';
const ANCHOR = { selector: 'body > div:nth-of-type(1)', text: 'Send', x: 0.5, y: 0.25, frameWidth: 800 };

type Comment = Record<string, unknown> & { id: string; replies: Comment[] };

describeIntegration('mock comment routes (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let mocks: MocksService;
  let artifactDir: string;
  let readOnlyToken: string;
  let meiToken: string;
  let meiId: string;
  let agent: { id: string; apiKey: string };
  let threadId: string;
  let mockId: string;
  let calls = 0;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];

  const as = (token: string = world.tokens.dev) => ({ Authorization: `Bearer ${token}` });
  const base = (id = mockId, slug = 'web') => `/api/projects/${slug}/mocks/${id}`;
  const comments = (id = mockId, slug = 'web') => `${base(id, slug)}/comments`;
  const list = async (token?: string) => data<Comment[]>(await request(server).get(comments()).set(as(token)).expect(200));
  const post = (body: unknown, token?: string, path = comments()) => request(server).post(path).set(as(token)).send(body as object);
  const add = async (body: Record<string, unknown> = {}, token?: string) =>
    data<Comment>(await post({ version: 1, body: 'Make it blue', ...body }, token).expect(201));
  /** Every write route, aimed at one comment. */
  const writes = (commentId: string, token?: string, path = comments()) => [
    () => request(server).patch(`${path}/${commentId}`).set(as(token)).send({ body: 'changed' }),
    () => request(server).put(`${path}/${commentId}/resolved`).set(as(token)).send({ resolved: true }),
    () => request(server).delete(`${path}/${commentId}`).set(as(token)),
  ];

  const newThread = async (kind = 'PROJECT') => (await prisma.chatThread.create({
    data: {
      projectId: world.projectId, kind, title: 'Mocks', createdById: world.ids.dev,
      backend: { kind: 'native', model: 'm1' }, skills: [],
    },
  })).id;

  const publish = (title: string, inThread = threadId) => {
    const actor = { type: 'USER' as const, id: world.ids.dev };
    const call = { threadId: inThread, projectId: world.projectId, jobId: 'comments-job', toolCallId: `comment-call-${++calls}` };
    return withTestActor(actor, () => mocks.publish(actor, call, { title, html: HTML }));
  };

  const member = async (email: string, name: string, role: string) => {
    const user = await prisma.user.create({ data: { email, name, passwordHash: TEST_PASSWORD_HASH } });
    await grantBaseline(prisma, { type: 'USER', id: user.id });
    await grantRole(prisma, { type: 'USER', id: user.id }, role, world.projectId);
    return { id: user.id, token: await loginToken(server, email) };
  };

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-mock-comment-routes-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    mocks = app.get(MocksService, { strict: false });

    const reading = ['project.read', 'thread.read', 'mock.read'];
    await prisma.role.create({ data: { key: 'mock-reader', name: 'Mock reader', scope: 'PROJECT', permissions: reading } });
    await prisma.role.create({ data: { key: 'mock-commenter', name: 'Mock commenter', scope: 'PROJECT', permissions: [...reading, 'mock.comment'] } });
    resetThrottle(app);
    readOnlyToken = (await member('reader@koda.test', 'Reader', 'mock-reader')).token;
    ({ id: meiId, token: meiToken } = await member('mei@koda.test', 'Mei', 'mock-commenter'));
    agent = await seedFleetHttpAgent(server, world.tokens.root);
    await grantRole(prisma, { type: 'AGENT', id: agent.id }, 'mock-commenter', world.projectId);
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
    threadId = await newThread();
    ({ mockId } = await publish('Inbox row'));
  });

  afterEach(async () => {
    await prisma.mock.deleteMany({});
  });

  it('lists comments with replies and author names for a member holding mock.read', async () => {
    const top = await add({ anchor: ANCHOR });
    await add({ body: 'Agreed', parentId: top.id }, meiToken);
    await add({ body: 'Done', parentId: top.id }, agent.apiKey);
    await prisma.mockComment.create({ data: { mockId, version: 1, authorType: 'USER', authorId: 'gone-user', body: 'left' } });

    const listed = await list(readOnlyToken);

    const dev = await prisma.user.findUniqueOrThrow({ where: { id: world.ids.dev } });
    const agentRow = await prisma.agent.findUniqueOrThrow({ where: { id: agent.id } });
    expect(listed[0]).toEqual({
      id: top.id, mockId, version: 1, parentId: null, body: 'Make it blue', anchor: ANCHOR,
      author: { type: 'USER', id: world.ids.dev, name: dev.name?.trim() || dev.email.split('@')[0] },
      resolvedAt: null, resolvedBy: null, sentAt: null, pendingSend: false, createdAt: expect.any(String), editedAt: null, deleted: false,
      replies: [
        expect.objectContaining({ body: 'Agreed', author: { type: 'USER', id: meiId, name: 'Mei' }, replies: [] }),
        expect.objectContaining({ body: 'Done', author: { type: 'AGENT', id: agent.id, name: agentRow.name } }),
      ],
    });
    expect(listed[1].author).toEqual({ type: 'USER', id: 'gone-user', name: 'Unknown' });
  });

  it('creates, edits, resolves, reopens and deletes through the routes', async () => {
    const top = await add({ anchor: ANCHOR }, meiToken);
    expect(top).toMatchObject({ anchor: ANCHOR, author: { id: meiId, name: 'Mei' }, replies: [] });
    expect((await prisma.mockComment.findUniqueOrThrow({ where: { id: top.id } })).anchor).toEqual(ANCHOR);
    await add({ body: 'reply', parentId: top.id });
    const one = `${comments()}/${top.id}`;

    const edited = data<Comment>(await request(server).patch(one).set(as(meiToken)).send({ body: 'Make it green' }).expect(200));
    expect(edited).toMatchObject({ body: 'Make it green', editedAt: expect.any(String), author: { name: 'Mei' } });
    expect(edited.replies).toHaveLength(1);

    const resolve = (resolved: boolean, token?: string) => request(server).put(`${one}/resolved`).set(as(token)).send({ resolved });
    const resolved = data<Comment>(await resolve(true).expect(200));
    expect(resolved).toMatchObject({ resolvedAt: expect.any(String), resolvedBy: { type: 'USER', id: world.ids.dev } });
    expect((resolved.resolvedBy as { name: string }).name).not.toBe('Unknown');
    // Already resolved: nothing is written, and the first resolver stays.
    expect(data(await resolve(true, meiToken).expect(200))).toMatchObject({ resolvedBy: { id: world.ids.dev } });
    expect(data(await resolve(false).expect(200))).toMatchObject({ resolvedAt: null, resolvedBy: null });

    const removed = await request(server).delete(one).set(as(meiToken)).expect(204);
    expect(removed.text).toBe('');
    expect(await list()).toEqual([expect.objectContaining({ id: top.id, deleted: true, body: '' })]);

    const entries = await prisma.auditEntry.findMany({ where: { key: 'mock.comment', resourceId: top.id } });
    expect(entries).toHaveLength(5);
    expect(entries.map((entry) => entry.summary)).toContain(`edited comment ${top.id} on mock ${mockId}, 13 characters`);
    expect(JSON.stringify(entries)).not.toContain('green');
  });

  it('answers 403 for a member with mock.read but without mock.comment on every write route', async () => {
    const top = await add();

    await post({ version: 1, body: 'x' }, readOnlyToken).expect(403);
    for (const write of writes(top.id, readOnlyToken)) await write().expect(403);

    expect(await list()).toEqual([expect.objectContaining({ body: 'Make it blue', resolvedAt: null, deleted: false })]);
    expect(await prisma.mockComment.count()).toBe(1);
  });

  it('answers 404 for a mock of another project, a mock whose thread is not visible, and a commentId of another mock', async () => {
    const top = await add();
    const root = world.tokens.root;
    const other = (await publish('Other mock')).mockId;
    // A WORKSPACE thread is its creator's own: the project scope never shows it.
    const hidden = (await publish('Hidden', await newThread('WORKSPACE'))).mockId;
    const hiddenComment = await prisma.mockComment.create({
      data: { mockId: hidden, version: 1, authorType: 'USER', authorId: world.ids.root, body: 'hidden' },
    });

    for (const [path, commentId] of [[comments(mockId, 'ops'), top.id], [comments(hidden), hiddenComment.id]]) {
      const read = await request(server).get(path).set(as(root)).expect(404);
      expect(read.body.message).toContain('Mock not found');
      await post({ version: 1, body: 'x' }, root, path).expect(404);
      for (const write of writes(commentId, root, path)) await write().expect(404);
    }
    for (const commentId of [top.id, 'nope']) {
      for (const write of writes(commentId, undefined, comments(other))) {
        expect((await write().expect(404)).body.message).toContain('Comment not found');
      }
    }
    expect(await prisma.mockComment.count({ where: { deletedAt: null, resolvedAt: null, editedAt: null } })).toBe(2);
  });

  it('answers 403 mocks.commentNotYours when another member edits or deletes', async () => {
    const top = await add();
    const [edit, , remove] = writes(top.id, meiToken);

    for (const write of [edit, remove]) {
      expect((await write().expect(403)).body.message).toContain('Only its author');
    }
  });

  it('answers 400 for a body that is not a string, a version that is not a positive integer, and a bad anchor', async () => {
    const top = await add();
    const valid = { version: 1, body: 'x' };
    const bad: unknown[] = [
      {}, { ...valid, body: 7 }, { ...valid, body: ['x'] }, { ...valid, body: '   ' }, { body: 'x' },
      { ...valid, version: 0 }, { ...valid, version: -1 }, { ...valid, version: 1.5 }, { ...valid, version: '1' },
      { ...valid, version: 9 }, { ...valid, anchor: 'body' }, { ...valid, anchor: [ANCHOR] },
      { ...valid, anchor: { ...ANCHOR, x: 2 } }, { ...valid, parentId: 7 }, { ...valid, parentId: '' },
      { ...valid, parentId: null }, { ...valid, parentId: 'p'.repeat(65) },
    ];
    for (const body of bad) {
      const res = await post(body);
      expect([body, res.status]).toEqual([body, 400]);
    }
    expect((await post({ ...valid, version: 1.5 })).body.message).toContain('Must be a whole number');
    expect((await post({ ...valid, version: 0 })).body.message).toContain('Must be at least 1');
    const one = `${comments()}/${top.id}`;
    await request(server).patch(one).set(as()).send({ body: 7 }).expect(400);
    await request(server).patch(one).set(as()).send({}).expect(400);
    for (const resolved of ['true', 1, null, undefined]) {
      await request(server).put(`${one}/resolved`).set(as()).send({ resolved }).expect(400);
    }
    expect(await prisma.mockComment.count()).toBe(1);
  });

  it('refuses every write on an archived mock with 409', async () => {
    const top = await add();
    await prisma.mock.update({ where: { id: mockId }, data: { status: 'ARCHIVED' } });

    await post({ version: 1, body: 'x' }).expect(409);
    for (const write of writes(top.id)) {
      expect((await write().expect(409)).body.message).toContain('archived');
    }
    expect(await list()).toHaveLength(1);
  });

  it('includes openComments and unsentComments in GET mocks/:mockId and in the thread mocks list', async () => {
    const other = (await publish('Other mock')).mockId;
    const sent = await add({ body: 'sent' });
    await add({ body: 'unsent' });
    await add({ body: 'reply', parentId: sent.id });
    await prisma.mockComment.update({ where: { id: sent.id }, data: { sentAt: new Date() } });
    const read = async () => {
      const one = data<Record<string, unknown>>(await request(server).get(base()).set(as()).expect(200));
      const many = data<Record<string, unknown>[]>(
        await request(server).get(`/api/projects/web/threads/${threadId}/mocks`).set(as()).expect(200),
      );
      return { one, many: new Map(many.map((mock) => [mock.id, mock])) };
    };

    const before = await read();
    expect(before.one).toMatchObject({ openComments: 2, unsentComments: 1, threadArchived: false });
    expect(before.many.get(mockId)).toEqual(before.one);
    expect(before.many.get(other)).toMatchObject({ openComments: 0, unsentComments: 0, threadArchived: false });

    await prisma.chatThread.update({ where: { id: threadId }, data: { status: 'ARCHIVED', archivedAt: new Date() } });

    const after = await read();
    expect(after.one).toMatchObject({ threadArchived: true });
    expect([...after.many.values()].map((mock) => mock.threadArchived)).toEqual([true, true]);
  });

  it("says on one mock whether its thread has an open turn, and never on the thread's list", async () => {
    let seq = 0;
    const message = (status: string) => prisma.chatMessage.create({
      data: { threadId, seq: ++seq, role: 'user', status, content: 'work', clientMessageId: `turn-${seq}` },
    });
    const one = async () => data<{ threadTurnOpen: boolean }>(await request(server).get(base()).set(as()).expect(200));
    await message('complete');
    expect(await one()).toMatchObject({ threadTurnOpen: false });

    for (const status of ['pending', 'streaming', 'steering', 'waiting']) {
      const { id } = await message(status);
      expect([status, (await one()).threadTurnOpen]).toEqual([status, true]);
      const many = data<{ threadTurnOpen: boolean }[]>(
        await request(server).get(`/api/projects/web/threads/${threadId}/mocks`).set(as()).expect(200),
      );
      expect(many.map((mock) => mock.threadTurnOpen)).toEqual([false]);
      await prisma.chatMessage.update({ where: { id }, data: { status: 'complete' } });
    }
    expect(await one()).toMatchObject({ threadTurnOpen: false });
  });

  describe('POST comments/send', () => {
    let previousThreadsEnabled: boolean;
    let senderAgent: { id: string; apiKey: string };
    let ownToken: string;
    let ownId: string;
    let sendOnlyToken: string;

    const config = () => app.get<IFleetConfig>(FLEET_CFG, { strict: false });
    const send = (token?: string, id = mockId) => request(server).post(`${comments(id)}/send`).set(as(token)).send({});
    const messages = () => prisma.chatMessage.findMany({ where: { threadId }, orderBy: { seq: 'asc' } });
    const rows = () => prisma.mockComment.findMany({ where: { mockId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    const unmarked = async () => (await rows()).every((row) => row.sentAt === null && row.sentMessageId === null);

    beforeAll(async () => {
      previousThreadsEnabled = config().threadsEnabled;
      config().threadsEnabled = true;
      const reading = ['project.read', 'thread.read', 'mock.read'];
      await prisma.role.create({ data: { key: 'mock-own-sender', name: 'Own sender', scope: 'PROJECT', permissions: [...reading, 'mock.comment', 'thread.message.send.own'] } });
      await prisma.role.create({ data: { key: 'mock-send-only', name: 'Send only', scope: 'PROJECT', permissions: [...reading, 'thread.message.send'] } });
      await prisma.role.create({ data: { key: 'mock-sender', name: 'Mock sender', scope: 'PROJECT', permissions: [...reading, 'mock.comment', 'thread.message.send'] } });
      // Who decides a held send has to hold the send themselves.
      await grantRole(prisma, { type: 'USER', id: world.ids.root }, 'mock-sender', world.projectId);
      await app.get(PermissionCache).invalidate();
      resetThrottle(app);
      ({ id: ownId, token: ownToken } = await member('own@koda.test', 'Own', 'mock-own-sender'));
      sendOnlyToken = (await member('send@koda.test', 'Send', 'mock-send-only')).token;
      senderAgent = await seedFleetHttpAgent(server, world.tokens.root);
      await grantRole(prisma, { type: 'AGENT', id: senderAgent.id }, 'mock-sender', world.projectId);
    }, 60_000);

    afterAll(() => { config().threadsEnabled = previousThreadsEnabled; });
    afterEach(async () => { await prisma.approvalPolicy.deleteMany(); });

    it('sends the open unsent top-level comments as the caller, marks them, and audits ids only', async () => {
      const first = await add({ body: 'Make it blue', anchor: ANCHOR }, meiToken);
      const second = await add({ body: 'Bigger title' });
      await add({ body: 'a reply', parentId: first.id });
      const resolved = await add({ body: 'already handled' });
      await request(server).put(`${comments()}/${resolved.id}/resolved`).set(as()).send({ resolved: true }).expect(200);

      const result = data<{ sent: number; messageId: string }>(await send().expect(200));

      const [message, ...rest] = await messages();
      expect(rest).toEqual([]);
      expect(result).toEqual({ sent: 2, messageId: message.id, changed: 0 });
      expect(message).toMatchObject({ role: 'user', authorType: 'USER', authorUserId: world.ids.dev });
      expect(message.content).toContain(`by "Mei" (user:${meiId}): Make it blue`);
      expect(message.content).toContain(`(1 reply; read it with koda_list_mock_comments and commentId ${first.id})`);
      expect(message.content).toContain('Bigger title');
      expect(message.content).not.toContain('a reply');
      expect(message.content).not.toContain('already handled');
      const marked = (await rows()).filter((row) => row.sentAt !== null);
      expect(marked.map((row) => [row.id, row.sentMessageId])).toEqual([[first.id, message.id], [second.id, message.id]]);
      const entries = await prisma.auditEntry.findMany({ where: { key: 'mock.comment', resourceType: 'mock', resourceId: mockId } });
      expect(entries.map((entry) => entry.summary)).toEqual([`sent 2 comments on mock ${mockId} as message ${message.id}`]);
      expect((await send().expect(409)).body.message).toContain('no open comments to send');
    });

    it('is deduplicated by the thread when the same comments are sent again', async () => {
      await add();
      const first = data<{ messageId: string }>(await send().expect(200));
      await prisma.mockComment.updateMany({ where: { mockId }, data: { sentAt: null, sentMessageId: null } });

      const again = data<{ messageId: string }>(await send().expect(200));

      expect(again.messageId).toBe(first.messageId);
      expect(await messages()).toHaveLength(1);
      expect((await rows())[0].sentMessageId).toBe(first.messageId);
    });

    it('sends again when the earlier message was discarded, and marks with the new message id', async () => {
      await add();
      const first = data<{ messageId: string }>(await send().expect(200));
      await prisma.chatMessage.update({ where: { id: first.messageId }, data: { status: 'discarded' } });
      await prisma.mockComment.updateMany({ where: { mockId }, data: { sentAt: null, sentMessageId: null } });

      const again = data<{ sent: number; messageId: string }>(await send().expect(200));

      expect(again).toMatchObject({ sent: 1 });
      expect(again.messageId).not.toBe(first.messageId);
      expect((await messages()).map((message) => message.id)).toEqual([first.messageId, again.messageId]);
      expect((await rows())[0].sentMessageId).toBe(again.messageId);
    });

    describe('when the message that carried them never reaches the agent', () => {
      const sendOk = async () => data<{ sent: number; messageId: string }>(await send().expect(200));
      const stored = (id: string) => prisma.chatMessage.findUniqueOrThrow({ where: { id } });
      const startTurn = async () => data<{ message: { id: string }; jobId: string }>(await request(server)
        .post(`/api/projects/web/threads/${threadId}/messages`).set(as())
        .send({ text: 'work', clientMessageId: `start-${++calls}` }).expect(201));
      const cancel = (jobId: string) => request(server).post(`/api/projects/web/fleet/jobs/${jobId}/cancel`).set(as()).expect(200);
      const unsentAgain = async (commentId: string) => {
        const open = await withTestActor({ type: 'USER', id: world.ids.dev }, () =>
          app.get(MockCommentsService, { strict: false }).openUnsent({ kind: 'project', projectId: world.projectId }, mockId, 50));
        expect(open.map((comment) => comment.id)).toEqual([commentId]);
        expect(await unmarked()).toBe(true);
        const mock = data<{ unsentComments: number }>(await request(server).get(base()).set(as()).expect(200));
        expect(mock.unsentComments).toBe(1);
      };

      it('returns them to unsent when a waiting message is discarded, and sends them again as a new message', async () => {
        const comment = await add();
        await startTurn();
        const first = await sendOk();
        expect((await stored(first.messageId)).status).toBe('waiting');
        const events: string[] = [];
        const stop = app.get(ThreadEventBus, { strict: false }).subscribe(threadId, (event) => events.push(event.type));

        await request(server).post(`/api/projects/web/threads/${threadId}/messages/${first.messageId}/discard`).set(as()).expect(200);
        stop();

        expect(events).toContain('thread');
        await unsentAgain(comment.id);
        const again = await sendOk();
        expect(again.sent).toBe(1);
        expect(again.messageId).not.toBe(first.messageId);
        expect((await rows())[0].sentMessageId).toBe(again.messageId);
      });

      it("returns them to unsent when the message's job ends before the agent took it", async () => {
        const comment = await add();
        const first = await sendOk();
        const { jobId, status } = await stored(first.messageId);
        expect(status).toBe('pending');

        await cancel(jobId as string);

        expect((await stored(first.messageId)).status).toBe('errored');
        await unsentAgain(comment.id);
        expect((await sendOk()).messageId).not.toBe(first.messageId);
      });

      it('returns them to unsent when the waiting check refuses the message', async () => {
        const comment = await add();
        const turn = await startTurn();
        const first = await sendOk();
        // A budget paused meanwhile refuses the turn the cancel asks the waiting check to start.
        const now = new Date();
        await prisma.budgetPolicy.create({ data: {
          scopeType: 'project', scopeId: world.projectId, scopeKey: `project:${world.projectId}`, projectId: world.projectId,
          windowKind: 'calendar_month_utc', amountUsd: new Prisma.Decimal(1), createdById: world.ids.root, updatedById: world.ids.root,
          pausedAt: now, pausedWindowStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
        } });
        try {
          await cancel(turn.jobId);
          await vi.waitFor(async () => expect((await stored(first.messageId)).status).toBe('errored'));
        } finally {
          await prisma.budgetPolicy.deleteMany({ where: { projectId: world.projectId } });
        }

        expect((await stored(first.messageId)).errorReason).toMatch(/budget/i);
        await unsentAgain(comment.id);
      });
    });

    describe('feedback added after a send', () => {
      const sendOk = async () => data<{ sent: number; messageId: string }>(await send().expect(200));
      const contentOf = async (id: string) => (await prisma.chatMessage.findUniqueOrThrow({ where: { id } })).content;
      const resolve = (id: string, resolved: boolean, token?: string) =>
        request(server).put(`${comments()}/${id}/resolved`).set(as(token)).send({ resolved }).expect(200);
      const marks = async (id: string) => {
        const row = await prisma.mockComment.findUniqueOrThrow({ where: { id } });
        return [row.sentAt !== null, row.sentMessageId, row.sendSeq];
      };

      it('sends the new text of an edited comment as a new message', async () => {
        const comment = await add({ body: 'Make it blue' });
        const first = await sendOk();

        await request(server).patch(`${comments()}/${comment.id}`).set(as()).send({ body: 'Make it green' }).expect(200);
        expect(await marks(comment.id)).toEqual([false, null, 1]);
        const again = await sendOk();

        expect(again.messageId).not.toBe(first.messageId);
        expect(await contentOf(again.messageId)).toContain('Make it green');
      });

      it('sends a comment a person reopens as a new message, though nothing in its text changed', async () => {
        const comment = await add();
        const first = await sendOk();
        await resolve(comment.id, true, agent.apiKey);
        expect(await marks(comment.id)).toEqual([true, first.messageId, 0]);

        await resolve(comment.id, false);
        expect(await marks(comment.id)).toEqual([false, null, 1]);
        const again = await sendOk();

        expect(again.messageId).not.toBe(first.messageId);
        expect(await contentOf(again.messageId)).toBe(await contentOf(first.messageId));
        expect(await messages()).toHaveLength(2);
      });

      it("records the reply tool's answer in a person's turn as the assistant's, and keeps the comment sent", async () => {
        const comment = await add();
        const first = await sendOk();
        const { jobId } = await prisma.chatMessage.findUniqueOrThrow({ where: { id: first.messageId } });

        const answered = await app.get(AssistantToolExecutor, { strict: false }).execute({
          jobId: jobId as string, toolCallId: `reply-${++calls}`, name: 'koda_reply_mock_comment',
          input: { commentId: comment.id, body: 'Done', resolve: true },
        });

        expect(answered.isError).toBe(false);
        const [read] = await list();
        const author = { type: 'ASSISTANT', id: world.ids.dev, name: expect.any(String) };
        expect(read).toMatchObject({ sentAt: expect.any(String), resolvedBy: author });
        expect(read.replies).toEqual([expect.objectContaining({ body: 'Done', author })]);
        expect(await marks(comment.id)).toEqual([true, first.messageId, 0]);
      });

      it("keeps a comment sent on an agent's reply, and returns it to unsent on a person's", async () => {
        const comment = await add();
        const first = await sendOk();

        await add({ body: 'Which blue?', parentId: comment.id }, agent.apiKey);
        expect(await marks(comment.id)).toEqual([true, first.messageId, 0]);
        expect((await send().expect(409)).body.message).toContain('no open comments to send');
        await add({ body: 'The darker one', parentId: comment.id }, meiToken);

        expect(await marks(comment.id)).toEqual([false, null, 1]);
        const again = await sendOk();
        expect(again.messageId).not.toBe(first.messageId);
        expect(await contentOf(again.messageId))
          .toContain(`(2 replies; read them with koda_list_mock_comments and commentId ${comment.id})`);
      });

      it('keeps a resolved comment sent when a person replies to it', async () => {
        const comment = await add();
        const first = await sendOk();
        await resolve(comment.id, true);

        await add({ body: 'thanks', parentId: comment.id }, meiToken);

        expect(await marks(comment.id)).toEqual([true, first.messageId, 0]);
      });
    });

    const sendWith = (body: object | undefined, token?: string) => {
      const call = request(server).post(`${comments()}/send`).set(as(token));
      return body === undefined ? call : call.send(body);
    };

    it("sends only the caller's comments with mine, and a later plain send carries the other's", async () => {
      // Both sends are the dev's: another principal could not feed the session the first send starts.
      const theirs = await add({ body: 'Mei asks for red' }, meiToken);
      const mine = await add({ body: 'Make it blue' });

      const result = data<{ sent: number; messageId: string }>(await sendWith({ mine: true }).expect(200));

      const [message, ...rest] = await messages();
      expect(rest).toEqual([]);
      expect(result).toEqual({ sent: 1, messageId: message.id, changed: 0 });
      expect(message.content).toContain('Make it blue');
      expect(message.content).not.toContain('Mei asks for red');
      expect((await rows()).map((row) => [row.id, row.sentMessageId])).toEqual([[theirs.id, null], [mine.id, message.id]]);
      expect(data(await sendWith({ mine: true }).expect(200))).toEqual({ sent: 0, messageId: null, changed: 0 });
      expect(await messages()).toHaveLength(1);

      const later = data<{ sent: number; messageId: string }>(await sendWith(undefined).expect(200));

      expect(later.sent).toBe(1);
      expect((await prisma.chatMessage.findUniqueOrThrow({ where: { id: later.messageId } })).content)
        .toContain('Mei asks for red');
    });

    describe('with mine, a comment the caller was the last to act on', () => {
      const lastActor = async (id: string) => {
        const row = await prisma.mockComment.findUniqueOrThrow({ where: { id } });
        return [row.lastActorType, row.lastActorId];
      };
      const textOf = async (res: request.Response) => (await prisma.chatMessage
        .findUniqueOrThrow({ where: { id: data<{ messageId: string }>(res).messageId } })).content;
      /** Mei's comment, sent by the dev, beside one of hers that was never sent. */
      const sentByDev = async () => {
        const theirs = await add({ body: 'Mei asks for red' }, meiToken);
        await sendWith(undefined).expect(200);
        const unsent = await add({ body: 'Mei asks for bold' }, meiToken);
        return { theirs, unsent };
      };
      const resolve = (id: string, resolved: boolean, token?: string) =>
        request(server).put(`${comments()}/${id}/resolved`).set(as(token)).send({ resolved }).expect(200);

      it('carries a comment the caller replied to, with its replies', async () => {
        const { theirs, unsent } = await sentByDev();
        await add({ body: 'Darker, please', parentId: theirs.id });
        expect(await lastActor(theirs.id)).toEqual(['USER', world.ids.dev]);

        const res = await sendWith({ mine: true }).expect(200);

        expect(data(res)).toMatchObject({ sent: 1 });
        expect(await textOf(res)).toContain(`(1 reply; read it with koda_list_mock_comments and commentId ${theirs.id})`);
        expect(await textOf(res)).not.toContain('Mei asks for bold');
        expect((await rows()).find((row) => row.id === unsent.id)?.sentAt).toBeNull();
      });

      it('carries a comment the caller reopened', async () => {
        const { theirs } = await sentByDev();
        await resolve(theirs.id, true, meiToken);
        await resolve(theirs.id, false);

        const res = await sendWith({ mine: true }).expect(200);

        expect(data(res)).toMatchObject({ sent: 1 });
        expect(await textOf(res)).toContain('Mei asks for red');
      });

      it("carries the caller's own comment that another person returned", async () => {
        const own = await add({ body: 'Make it blue' });
        await sendWith(undefined).expect(200);
        await add({ body: 'Which blue?', parentId: own.id }, meiToken);
        expect(await lastActor(own.id)).toEqual(['USER', meiId]);

        const res = await sendWith({ mine: true }).expect(200);

        expect(data(res)).toMatchObject({ sent: 1 });
        expect(await textOf(res)).toContain('Make it blue');
      });

      it('carries it again after its message is discarded', async () => {
        const { theirs } = await sentByDev();
        await add({ body: 'Darker, please', parentId: theirs.id });
        const first = data<{ messageId: string }>(await sendWith({ mine: true }).expect(200));

        await request(server).post(`/api/projects/web/threads/${threadId}/messages/${first.messageId}/discard`).set(as()).expect(200);
        const again = await sendWith({ mine: true }).expect(200);

        expect(data(again)).toMatchObject({ sent: 1 });
        expect(data<{ messageId: string }>(again).messageId).not.toBe(first.messageId);
        expect(await textOf(again)).toContain('Mei asks for red');
      });

      it('goes by the last person to reply to a comment that was never sent', async () => {
        const theirs = await add({ body: 'Mei asks for red' }, meiToken);
        const carriedFor = async (id: string) => (await withTestActor({ type: 'USER', id: world.ids.dev }, () =>
          app.get(MockCommentsService, { strict: false }).openUnsent({ kind: 'project', projectId: world.projectId }, mockId, 50, { type: 'USER', id })))
          .map((comment) => comment.id);

        await add({ body: 'Darker, please', parentId: theirs.id });
        expect(await carriedFor(world.ids.dev)).toEqual([theirs.id]);
        expect(await carriedFor(meiId)).toEqual([theirs.id]);

        await add({ body: 'Much darker', parentId: theirs.id }, world.tokens.root);
        expect(await lastActor(theirs.id)).toEqual(['USER', world.ids.root]);
        expect(await carriedFor(world.ids.dev)).toEqual([]);
        expect(await carriedFor(world.ids.root)).toEqual([theirs.id]);
        expect(data(await sendWith({ mine: true }).expect(200))).toEqual({ sent: 0, messageId: null, changed: 0 });
      });

      it('leaves a comment that someone else wrote and returned', async () => {
        const { theirs } = await sentByDev();
        await add({ body: 'Darker, please', parentId: theirs.id }, meiToken);

        expect(data(await sendWith({ mine: true }).expect(200))).toEqual({ sent: 0, messageId: null, changed: 0 });
      });
    });

    it('sends and marks the comments a held mine send was requested for, once approved', async () => {
      const other = await add({ body: 'from a person' });
      const own = await add({ body: 'from the agent' }, senderAgent.apiKey);
      await seedWaitPolicy(prisma, 'thread.message.send', world.projectId);

      const ask = data<{ id: string }>(await sendWith({ mine: true }, senderAgent.apiKey).expect(202));
      await request(server).post(`/api/approvals/${ask.id}/decisions`).set(as(world.tokens.root)).send({ decision: 'approve' }).expect(200);

      const [message, ...rest] = await messages();
      expect(rest).toEqual([]);
      expect(message.content).toContain('from the agent');
      expect(message.content).not.toContain('from a person');
      expect((await rows()).map((row) => [row.id, row.sentMessageId, row.pendingSendId]))
        .toEqual([[other.id, null, null], [own.id, message.id, null]]);
    });

    it("takes an agent's own comments with mine", async () => {
      await add({ body: 'from a person' });
      const own = await add({ body: 'from the agent' }, senderAgent.apiKey);

      expect(data(await sendWith({ mine: true }, senderAgent.apiKey).expect(200))).toMatchObject({ sent: 1 });

      expect((await rows()).filter((row) => row.sentAt !== null).map((row) => row.id)).toEqual([own.id]);
    });

    it.each([undefined, {}, { mine: false }])('sends everyone\'s comments with the body %j', async (body) => {
      await add({ body: 'first' }, meiToken);
      await add({ body: 'second' });

      expect(data(await sendWith(body).expect(200))).toMatchObject({ sent: 2 });
    });

    it('answers 400 mocks.input for a mine that is not a boolean, and sends nothing', async () => {
      await add();

      for (const mine of ['true', 'false', 1, 0, null, {}, []]) {
        const res = await sendWith({ mine });
        expect([mine, res.status]).toEqual([mine, 400]);
        expect(res.body.message).toContain('Invalid mock request: mine');
      }

      expect(await messages()).toEqual([]);
      expect(await unmarked()).toBe(true);
    });

    it('answers 404 for a mock of another project', async () => {
      await add();

      const res = await request(server).post(`${comments(mockId, 'ops')}/send`).set(as(world.tokens.root)).send({}).expect(404);

      expect(res.body.message).toContain('Mock not found');
      expect(await messages()).toEqual([]);
      expect(await unmarked()).toBe(true);
    });

    it('lets an own-row sender send in a thread they created', async () => {
      await prisma.chatThread.update({ where: { id: threadId }, data: { createdById: ownId } });
      await add({ body: 'Mine to send' }, ownToken);

      const result = data<{ sent: number; messageId: string }>(await send(ownToken).expect(200));

      const [message] = await messages();
      expect(result).toEqual({ sent: 1, messageId: message.id, changed: 0 });
      expect(message).toMatchObject({ authorUserId: ownId });
      expect((await rows())[0].sentMessageId).toBe(message.id);
    });

    it('produces one message for two concurrent sends', async () => {
      await add();

      const answers = await Promise.all([send(), send()]);

      expect(answers.map((res) => res.status).sort()).toEqual([200, 409]);
      expect(await messages()).toHaveLength(1);
      expect((await rows())[0].sentMessageId).toBe((await messages())[0].id);
    });

    it("unmarks two messages' comments in one call, counts both, and touches no other comment", async () => {
      const [first, second, other] = [await add({ body: 'first' }), await add({ body: 'second' }), await add({ body: 'other' })];
      const sentAt = new Date();
      for (const [id, sentMessageId] of [[first.id, 'message-1'], [second.id, 'message-2'], [other.id, 'message-3']]) {
        await prisma.mockComment.update({ where: { id }, data: { sentAt, sentMessageId } });
      }
      const service = app.get(MockCommentsService, { strict: false });

      expect(await withTestActor({ type: 'USER', id: world.ids.dev }, () =>
        service.unmarkForMessages(['message-1', 'message-2']))).toBe(2);

      expect((await rows()).map((row) => [row.id, row.sentAt, row.sentMessageId])).toEqual([
        [first.id, null, null], [second.id, null, null], [other.id, sentAt, 'message-3'],
      ]);
    });

    it('answers 403 without both mock.comment and thread.message.send', async () => {
      await add();

      await send(meiToken).expect(403);
      await send(sendOnlyToken).expect(403);

      expect(await messages()).toEqual([]);
      expect(await unmarked()).toBe(true);
    });

    it("marks nothing when the thread refuses the caller's message", async () => {
      await add();

      // An own-row sender in another person's thread: the message route's refusal.
      await send(ownToken).expect(403);

      expect(await messages()).toEqual([]);
      expect(await unmarked()).toBe(true);
    });

    it('refuses an archived mock and an archived thread before sending', async () => {
      await add();
      await prisma.mock.update({ where: { id: mockId }, data: { status: 'ARCHIVED' } });
      expect((await send().expect(409)).body.message).toContain('Mock is archived');
      await prisma.mock.update({ where: { id: mockId }, data: { status: 'ACTIVE' } });
      await prisma.chatThread.update({ where: { id: threadId }, data: { status: 'ARCHIVED', archivedAt: new Date() } });
      expect((await send().expect(409)).body.message).toContain('archived');

      expect(await messages()).toEqual([]);
      expect(await unmarked()).toBe(true);
    });

    it('passes a held send through as 202 and marks nothing', async () => {
      await add();
      await prisma.approvalPolicy.create({ data: {
        selector: `${world.projectId}|thread.message.send|type:AGENT`, projectId: world.projectId,
        permissionPattern: 'thread.message.send', principalType: 'AGENT', mode: 'human',
        updatedByType: 'SYSTEM', updatedById: 'test',
      } });

      const held = await send(senderAgent.apiKey).expect(202);

      expect(data(held)).toMatchObject({ permissionKey: 'thread.message.send', projectId: world.projectId });
      expect(await messages()).toEqual([]);
      expect(await unmarked()).toBe(true);
    });

    it('marks the comments of a held send when the request is approved', async () => {
      const first = await add({ body: 'Make it blue' });
      const second = await add({ body: 'Bigger title' });
      await seedWaitPolicy(prisma, 'thread.message.send', world.projectId);
      const listed = async () => (await list(readOnlyToken)).map((row) => [row.id, row.pendingSend, row.sentAt !== null]);

      const ask = data<{ id: string }>(await send(senderAgent.apiKey).expect(202));

      expect(await listed()).toEqual([[first.id, true, false], [second.id, true, false]]);
      const counted = await request(server).get(`/api/projects/web/mocks/${mockId}`).set(as(readOnlyToken)).expect(200);
      expect(data(counted)).toMatchObject({ unsentComments: 2 });
      await request(server).post(`/api/approvals/${ask.id}/decisions`).set(as(world.tokens.root)).send({ decision: 'approve' }).expect(200);

      const [message, ...rest] = await messages();
      expect(rest).toEqual([]);
      expect(await listed()).toEqual([[first.id, false, true], [second.id, false, true]]);
      expect((await rows()).map((row) => [row.sentMessageId, row.pendingSendId])).toEqual([[message.id, null], [message.id, null]]);
      expect((await send(senderAgent.apiKey).expect(409)).body.message).toContain('no open comments to send');
    });

    const approve = (id: string) => request(server)
      .post(`/api/approvals/${id}/decisions`).set(as(world.tokens.root)).send({ decision: 'approve' }).expect(200);

    it('counts the comments when a direct send follows a held one for the same comments', async () => {
      await add({ body: 'Make it blue' });
      await add({ body: 'Bigger title' });
      await prisma.approvalPolicy.create({ data: {
        selector: `${world.projectId}|thread.message.send|type:AGENT`, projectId: world.projectId,
        permissionPattern: 'thread.message.send', principalType: 'AGENT', mode: 'human',
        updatedByType: 'SYSTEM', updatedById: 'test',
      } });
      await send(senderAgent.apiKey).expect(202);

      const result = data<{ sent: number; messageId: string }>(await send().expect(200));

      const [message, ...rest] = await messages();
      expect(rest).toEqual([]);
      expect(result).toEqual({ sent: 2, messageId: message.id, changed: 0 });
      const entries = await prisma.auditEntry.findMany({ where: { key: 'mock.comment', resourceType: 'mock', resourceId: mockId } });
      expect(entries.map((entry) => entry.summary)).toEqual([`sent 2 comments on mock ${mockId} as message ${message.id}`]);
    });

    it('leaves a comment edited during the hold unsent, and sends its new text next', async () => {
      const first = await add({ body: 'Make it blue' });
      const second = await add({ body: 'Bigger title' });
      await seedWaitPolicy(prisma, 'thread.message.send', world.projectId);
      const ask = data<{ id: string }>(await send(senderAgent.apiKey).expect(202));

      await request(server).patch(`${comments()}/${first.id}`).set(as()).send({ body: 'Make it green' }).expect(200);
      await approve(ask.id);

      expect((await list()).map((row) => [row.id, row.pendingSend, row.sentAt !== null]))
        .toEqual([[first.id, false, false], [second.id, false, true]]);
      await prisma.approvalPolicy.deleteMany();
      const next = data<{ sent: number; messageId: string }>(await send().expect(200));
      expect(next.sent).toBe(1);
      const sent = await prisma.chatMessage.findUniqueOrThrow({ where: { id: next.messageId } });
      expect(sent.content).toContain('Make it green');
      expect(sent.content).not.toContain('Bigger title');
    });

    describe('when a comment changes while its send is in flight', () => {
      /** The send has read and composed its comments; `act` lands before it hands the text to the thread. */
      const beforeDelivery = (act: () => Promise<unknown>) => {
        const gate = app.get(ApprovalRouteGate, { strict: false });
        const run = gate.run.bind(gate);
        return vi.spyOn(gate, 'run').mockImplementationOnce(async (call) => {
          await act();
          return run(call);
        });
      };
      const contentOf = async (id: string) => (await prisma.chatMessage.findUniqueOrThrow({ where: { id } })).content;
      const state = async () => (await rows()).filter((row) => row.parentId === null)
        .map((row) => [row.id, row.sentAt !== null, row.pendingSendId, row.sendSeq]);
      const changes: [string, (id: string) => Promise<unknown>, string][] = [
        ['edited', (id) => request(server).patch(`${comments()}/${id}`).set(as()).send({ body: 'Make it green' }).expect(200),
          'Make it green'],
        ['replied to', (id) => add({ body: 'Darker, please', parentId: id }), '(1 reply; read it'],
      ];
      afterEach(() => { vi.restoreAllMocks(); });

      it.each(changes)('leaves a comment %s mid-send unsent, and the next mine send carries it', async (_name, act, carried) => {
        const first = await add({ body: 'Make it blue' });
        const second = await add({ body: 'Bigger title' });
        const spy = beforeDelivery(() => act(first.id));

        const result = data<{ sent: number; changed: number; messageId: string }>(await sendWith({ mine: true }).expect(200));

        expect(spy).toHaveBeenCalled();
        expect(result).toMatchObject({ sent: 1, changed: 1 });
        expect(await contentOf(result.messageId)).toContain('Make it blue');
        expect(await state()).toEqual([[first.id, false, null, 1], [second.id, true, null, 0]]);
        const next = data<{ sent: number; messageId: string }>(await sendWith({ mine: true }).expect(200));
        expect(next.sent).toBe(1);
        expect(await contentOf(next.messageId)).toContain(carried);
        expect(await state()).toEqual([[first.id, true, null, 1], [second.id, true, null, 0]]);
      });

      it.each(changes)('does not hold a comment %s before the held send records it, nor mark it on approval', async (_name, act, carried) => {
        const first = await add({ body: 'Make it blue' });
        const second = await add({ body: 'Bigger title' });
        await seedWaitPolicy(prisma, 'thread.message.send', world.projectId);
        const spy = beforeDelivery(() => act(first.id));

        const ask = data<{ id: string }>(await send(senderAgent.apiKey).expect(202));

        expect(spy).toHaveBeenCalled();
        expect((await list()).map((row) => [row.id, row.pendingSend])).toEqual([[first.id, false], [second.id, true]]);
        await approve(ask.id);
        expect(await state()).toEqual([[first.id, false, null, 1], [second.id, true, null, 0]]);
        await prisma.approvalPolicy.deleteMany();
        const next = data<{ sent: number; messageId: string }>(await send().expect(200));
        expect(next.sent).toBe(1);
        expect(await contentOf(next.messageId)).toContain(carried);
      });
    });

    it('refuses a public message under a reserved id, so a held send cannot be forged as delivered', async () => {
      await add();
      await seedWaitPolicy(prisma, 'thread.message.send', world.projectId);
      await send(senderAgent.apiKey).expect(202);
      const [{ pendingSendId }] = await rows();
      await prisma.approvalPolicy.deleteMany();

      for (const clientMessageId of ['mock-send-abc', pendingSendId as string]) {
        const res = await request(server).post(`/api/projects/web/threads/${threadId}/messages`).set(as())
          .send({ text: 'nothing to do with the comments', clientMessageId }).expect(400);
        expect(res.body.message).toContain('clientMessageId');
      }

      expect(await messages()).toEqual([]);
      expect(await unmarked()).toBe(true);
    });
  });
});
