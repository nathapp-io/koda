import { randomUUID } from 'node:crypto';
import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-pipeline-awareness US-005 over PG: a `fleet_thread_outcome` event becomes a durable transcript note plus its
 * `ThreadOutcome` ledger row, and the note reaches the thread's next turn alongside the action outcomes.
 *
 * The fan-out half mirrors `assistant-action-outcome.integration.spec.ts` (publish through `FanOutPublisher`, assert
 * what the committed transaction left and the frames it published); the delivery half mirrors
 * `assistant-action-send-delivery.integration.spec.ts` (a send through `ThreadsService.sendMessage` and the ASSIGN the
 * new turn rebuilds). Acceptance setup: FLEET_THREADS_ENABLED=true before boot (the S5a kill switch, off in every test
 * run), so a send is judged on the thread's own state instead of answering `threads.disabled`.
 */
import type { NathApplication } from '@nathapp/nestjs-app';
import request from 'supertest';
import { bootHttpApp, data } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';
import { FLEET_CAPS, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { Prisma, type PrismaClient } from '../../../src/generated/prisma/client';
import { FanOutPublisher } from '../../../src/outbox/fan-out-publisher';
import { FLEET_THREAD_OUTCOME } from '../../../src/fleet/common/thread-outcome-events';
import { ThreadEventBus, type ThreadLiveEvent } from '../../../src/live/thread-event-bus';
import { PrismaChatThreadRepository } from '../../../src/fleet/threads/prisma-chat-thread.repository';
import { ThreadsService } from '../../../src/fleet/threads/threads.service';
import { PrismaFleetJobRepository } from '../../../src/fleet/jobs/prisma-fleet-job.repository';
import { DELIVERY_HEADER, deliveryText } from '../../../src/fleet/assistant/actions/outcome-delivery';
import { requestOutcomeNote } from '../../../src/fleet/assistant/requests/request-outcome-note';
import type { ApprovalRequestStatus } from '../../../src/approvals/domain/approval.domain';
import { THREAD_LIMITS } from '../../../src/fleet/common/thread-jobs';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

const TOOL = 'koda_add_comment';
const NOTE = 'Job j1 (RUN f in acme/app) ended FAILED: checkout: no prd.json at ref. Cost $0.';

describeIntegration('thread outcome notes and their delivery (PG, thread-pipeline-awareness US-005)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let publisher: FanOutPublisher;
  let bus: ThreadEventBus;
  let threadsRepo: PrismaChatThreadRepository;
  let threadsService: ThreadsService;
  let jobs: PrismaFleetJobRepository;
  let runnerId: string;
  let seq = 0;
  let savedThreadsEnabled: string | undefined;

  const uid = (prefix: string): string => `${prefix}-${++seq}`;
  const asDev = <T>(fn: () => Promise<T>) => withTestActor({ type: 'USER', id: world.ids.dev }, fn);

  /** The outbox record one producer enqueues: the fan-out publishes the payload the relay would hand it. */
  const outcomeRecord = (threadId: string, over: { eventId?: string; note?: string; wake?: boolean } = {}) => ({
    id: randomUUID(), type: FLEET_THREAD_OUTCOME,
    payload: {
      eventId: over.eventId ?? uid('event'), threadId, projectId: world.projectId,
      note: over.note ?? NOTE, wake: over.wake ?? false, requester: { type: 'USER', id: world.ids.dev },
    },
  }) as Parameters<FanOutPublisher['publish']>[0];

  /**
   * A REPO thread of the fixture's `web` project, created through the repository's own `create` so every field the
   * turn factory requires is filled in. With `live` it carries a RUNNING SESSION job on the seeded runner, so a send
   * queues a `THREAD_INPUT`; without one it is idle and a send creates a new turn.
   */
  async function seedThread(opts: { live?: boolean } = {}): Promise<{ threadId: string; jobId: string | null }> {
    const created = await asDev(() => threadsRepo.create({
      kind: 'REPO', projectId: world.projectId, repoId: world.repoId, baseRef: 'trunk', feature: uid('outcome'),
      title: 'Outcome', createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' }, skills: [], maxCostUsd: '5', ticketId: null,
    }));
    if (!opts.live) return { threadId: created.id, jobId: null };
    await prisma.chatThread.update({ where: { id: created.id }, data: { runnerId } });
    await prisma.runner.update({ where: { id: runnerId }, data: { lastSeenAt: new Date() } });
    const job = await prisma.fleetJob.create({
      data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${created.id}`,
        profiles: [], selectorLabels: [], maxCostUsd: new Prisma.Decimal(5), requestedById: world.ids.dev,
        state: 'RUNNING', runnerId, leaseEpoch: 3, threadId: created.id,
      },
    });
    await prisma.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId: created.id, action: 'SESSION', initialMessageId: null, instructions: 'go',
      backend: { kind: 'native', model: 'm1' } as Prisma.InputJsonValue, skills: [], resume: false,
    } });
    return { threadId: created.id, jobId: job.id };
  }

  /** An approval request and its assistant thread link, as the delivery path reads them. */
  async function seedAction(p: { threadId: string; status: ApprovalRequestStatus; createdAt: Date; result?: string }) {
    const result = p.status === 'executed' ? { text: p.result ?? '' } : null;
    const approval = await prisma.approvalRequest.create({ data: {
      permissionKey: 'comment.create', projectId: world.projectId, actorType: 'AGENT', actorId: world.ids.dev, origin: 'thread',
      correlationId: uid('corr'), input: {}, inputHash: uid('hash'), requiredMode: 'human', onTimeout: 'reject',
      approverMustHoldAction: true, requireDistinctApprover: false, status: p.status,
      expiresAt: new Date(Date.now() + 3_600_000), result: result as Prisma.InputJsonValue | null,
    } });
    await prisma.assistantActionRequest.create({ data: {
      requestId: approval.id, threadId: p.threadId, jobId: null, toolCallId: uid('tc'), tool: TOOL,
      preview: 'Add a comment', createdAt: p.createdAt,
    } });
    return { id: approval.id, tool: TOOL, status: p.status, result, createdAt: p.createdAt };
  }

  /** A ledger row seeded straight into PG, the shape the subscriber writes (`noteMessageId` null is allowed). */
  const seedOutcome = (threadId: string, p: { content: string; createdAt: Date }) => prisma.threadOutcome.create({
    data: { threadId, eventId: uid('event'), content: p.content, wake: false, createdAt: p.createdAt },
  });

  const noteOf = (row: { id: string; tool: string; status: ApprovalRequestStatus; result: unknown }): string =>
    requestOutcomeNote({ requestId: row.id, tool: row.tool, status: row.status, result: row.result });

  const send = (threadId: string, text: string, clientMessageId = uid('cm')) =>
    asDev(() => threadsService.sendMessage(world.projectId, threadId, world.ids.dev, { text, clientMessageId }));

  /** The `THREAD_INPUT` a live send queued: one command per send, named by the message it carries. */
  async function inputText(jobId: string | null, messageId: string): Promise<string> {
    if (jobId === null) throw new Error('the seeded thread has no live job');
    const commands = await prisma.fleetCommand.findMany({ where: { jobId, type: 'THREAD_INPUT' } });
    const command = commands.find((row) => (row.payload as { messageId?: string }).messageId === messageId);
    if (!command) throw new Error(`no THREAD_INPUT for message ${messageId} of job ${jobId}`);
    return (command.payload as unknown as { text: string }).text;
  }

  beforeAll(async () => {
    savedThreadsEnabled = process.env['FLEET_THREADS_ENABLED'];
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    prisma = fixtureDb(app);
    publisher = app.get(FanOutPublisher, { strict: false });
    bus = app.get(ThreadEventBus, { strict: false });
    threadsRepo = app.get(PrismaChatThreadRepository, { strict: false });
    threadsService = app.get(ThreadsService, { strict: false });
    jobs = app.get(PrismaFleetJobRepository, { strict: false });
    world = await seedFleetHttpWorld(app.getHttpServer(), prisma);
    runnerId = (await prisma.runner.create({
      data: {
        name: uid('runner'), apiKeyHash: uid('key'), os: 'linux', arch: 'x64', labels: [], capacity: 2,
        capabilities: { ...FLEET_CAPS, threadWrite: true, threadBackends: { native: ['m1'], acp: [] } } satisfies RunnerCapabilities as object, daemonVersion: '0.1.0',
        protocolVersion: 5, bootId: uid('boot'), enabled: true, lastSeenAt: new Date(), createdById: world.ids.root,
      },
    })).id;
  }, 120_000);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      if (savedThreadsEnabled === undefined) delete process.env['FLEET_THREADS_ENABLED'];
      else process.env['FLEET_THREADS_ENABLED'] = savedThreadsEnabled;
    }
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-1: a valid record writes one system note and one ledger row, then publishes after the commit', async () => {
    const { threadId } = await seedThread();
    const record = outcomeRecord(threadId);
    const frames: ThreadLiveEvent[] = [];
    const committed: Promise<number>[] = [];
    const unsubscribe = bus.subscribe(threadId, (frame) => {
      frames.push(frame);
      // The frames are published after the transaction committed, so the note is already readable here.
      committed.push(prisma.chatMessage.count({ where: { threadId } }));
    });
    try {
      await publisher.publish(record);
    } finally { unsubscribe(); }

    const messages = await prisma.chatMessage.findMany({ where: { threadId }, take: 10 });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ role: 'system', status: 'complete', content: NOTE });
    const ledger = await prisma.threadOutcome.findMany({ where: { threadId } });
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      eventId: (record.payload as { eventId: string }).eventId, noteMessageId: messages[0]?.id, content: NOTE, wake: false,
    });
    expect(frames).toEqual([
      expect.objectContaining({ type: 'message', threadId, messageId: messages[0]?.id }),
      expect.objectContaining({ type: 'thread', threadId }),
    ]);
    expect(await Promise.all(committed)).toEqual([1, 1]);
  });

  it('AC-2: the same record published twice writes no second message and no second ledger row', async () => {
    const { threadId } = await seedThread();
    const record = outcomeRecord(threadId);
    const frames: ThreadLiveEvent[] = [];
    const unsubscribe = bus.subscribe(threadId, (frame) => { frames.push(frame); });
    try {
      await publisher.publish(record);
      await publisher.publish(record);
    } finally { unsubscribe(); }

    expect(await prisma.chatMessage.count({ where: { threadId } })).toBe(1);
    expect(await prisma.threadOutcome.count({ where: { threadId } })).toBe(1);
    // The redelivery published nothing either: the first publish's two frames are all there are.
    expect(frames).toHaveLength(2);
  });

  it('AC-4: a valid record whose thread names no thread writes nothing and resolves', async () => {
    const record = outcomeRecord('no-such-thread');
    const eventId = (record.payload as { eventId: string }).eventId;

    await expect(publisher.publish(record)).resolves.toBeUndefined();

    expect(await prisma.threadOutcome.count({ where: { eventId } })).toBe(0);
    expect(await prisma.chatMessage.count({ where: { threadId: 'no-such-thread' } })).toBe(0);
  });

  it('AC-5: the note is handed to the next turn once, named by the sent message, and not again', async () => {
    const { threadId } = await seedThread();
    await publisher.publish(outcomeRecord(threadId, { note: NOTE }));

    const first = await send(threadId, 'hi', uid('cm'));
    if (first.jobId === null) throw new Error('the idle thread\'s send created no job');
    const assign = await jobs.findThreadAssign(first.jobId);

    expect(assign?.initialMessage?.text.startsWith(`${DELIVERY_HEADER}\n`)).toBe(true);
    expect(assign?.initialMessage?.text).toContain(NOTE);
    expect(assign?.initialMessage?.text).toBe(`${DELIVERY_HEADER}\n${NOTE}\n\nhi`);
    const ledger = await prisma.threadOutcome.findFirstOrThrow({ where: { threadId } });
    expect(ledger.deliveredMessageId).toBe(first.message.id);
    expect(ledger.deliveredAt).not.toBeNull();

    // Finish the turn, so the next send opens a new one at its own delivery point.
    await prisma.chatMessage.update({ where: { id: first.message.id }, data: { status: 'complete' } });
    await prisma.fleetJob.update({ where: { id: first.jobId }, data: { state: 'COMPLETED' } });
    const second = await send(threadId, 'again', uid('cm'));
    if (second.jobId === null) throw new Error('the second send created no job');

    expect((await jobs.findThreadAssign(second.jobId))?.initialMessage?.text).toBe('again');
  });

  it('AC-6: GET messages answers origin null for a plain message and origin wake for a wake message', async () => {
    const { threadId } = await seedThread();
    const plain = await prisma.chatMessage.create({
      data: { threadId, seq: 900, role: 'user', status: 'complete', content: 'hello', authorUserId: world.ids.dev },
    });
    const wake = await prisma.chatMessage.create({
      data: { threadId, seq: 901, role: 'user', status: 'waiting', origin: 'wake', content: 'Koda: ...', authorUserId: world.ids.dev },
    });

    const response = await request(app.getHttpServer()).get(`/api/projects/web/threads/${threadId}/messages?limit=100`)
      .set({ Authorization: `Bearer ${world.tokens.dev}` }).expect(200);
    const items = data<{ items: Array<{ id: string; origin: string | null }> }>(response).items;

    expect(items.find((item) => item.id === plain.id)?.origin).toBeNull();
    expect(items.find((item) => item.id === wake.id)?.origin).toBe('wake');
  });

  it('AC-7: 15 action links and 10 ledger rows deliver 20 notes, leave the 5 newest undelivered, and rebuild the text', async () => {
    const { threadId } = await seedThread();
    const actions = [] as Array<Awaited<ReturnType<typeof seedAction>>>;
    for (let i = 0; i < 15; i += 1) {
      actions.push(await seedAction({ threadId, status: 'executed', result: 'ok', createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)) }));
    }
    const outcomes = [] as Array<{ content: string; createdAt: Date }>;
    for (let i = 0; i < 10; i += 1) {
      const row = { content: `Job j${i} (RUN f in acme/app) ended FAILED. Cost $0.`, createdAt: new Date(Date.UTC(2026, 0, 2, 0, i)) };
      outcomes.push(row);
      await seedOutcome(threadId, row);
    }

    const { jobId } = await send(threadId, 'hello', uid('cm'));
    if (jobId === null) throw new Error('the idle thread\'s send created no job');
    const assign = await jobs.findThreadAssign(jobId);

    // The 15 action notes first, then the 5 oldest ledger rows.
    const deliveredNotes = [...actions.map((action) => noteOf(action)), ...outcomes.slice(0, 5).map((row) => row.content)];
    expect(deliveredNotes).toHaveLength(20);
    expect(assign?.initialMessage?.text).toBe(`${DELIVERY_HEADER}\n${deliveredNotes.join('\n')}\n\nhello`);
    expect(assign?.initialMessage?.text).toBe(deliveryText(deliveredNotes, 'hello', THREAD_LIMITS.messageMaxBytes).text);

    expect(await prisma.assistantActionRequest.count({ where: { threadId, deliveredAt: { not: null } } })).toBe(15);
    const undelivered = await prisma.threadOutcome.findMany({
      where: { threadId, deliveredAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(undelivered.map((row) => row.content)).toEqual(outcomes.slice(5).map((row) => row.content));
    expect(await prisma.threadOutcome.count({ where: { threadId, deliveredAt: { not: null } } })).toBe(5);
  });

  it('AC-8: with no undelivered ledger rows the live send text is deliveryText of the action notes alone', async () => {
    const { threadId, jobId } = await seedThread({ live: true });
    // Inserted newest first: the text must follow createdAt, not insertion order.
    const second = await seedAction({ threadId, status: 'failed', result: 'it broke', createdAt: new Date('2026-01-01T00:01:00.000Z') });
    const first = await seedAction({ threadId, status: 'executed', result: 'done', createdAt: new Date('2026-01-01T00:00:00.000Z') });
    // A ledger row another message already delivered: it is not undelivered, so it must not appear.
    const spent = await seedOutcome(threadId, { content: 'Job spent ended CANCELLED. Cost $0.', createdAt: new Date('2025-12-31T00:00:00.000Z') });
    await prisma.threadOutcome.update({ where: { id: spent.id }, data: { deliveredAt: new Date(), deliveredMessageId: 'other-message' } });

    const { message } = await send(threadId, 'hello', uid('cm'));

    const expected = deliveryText([noteOf(first), noteOf(second)], 'hello', THREAD_LIMITS.messageMaxBytes);
    expect(expected.delivered).toBe(2);
    expect(await inputText(jobId, message.id)).toBe(expected.text);
  });

  it('AC-8: the reconstructed assign text equals the same deliveryText on a new turn', async () => {
    const { threadId } = await seedThread();
    const action = await seedAction({ threadId, status: 'executed', result: 'done', createdAt: new Date('2026-01-01T00:00:00.000Z') });
    // Another message already took this ledger row, so no undelivered outcome row is left for this send.
    const spent = await seedOutcome(threadId, { content: 'Job spent ended CANCELLED. Cost $0.', createdAt: new Date('2025-12-31T00:00:00.000Z') });
    await prisma.threadOutcome.update({ where: { id: spent.id }, data: { deliveredAt: new Date(), deliveredMessageId: 'other-message' } });

    const { jobId } = await send(threadId, 'go', uid('cm'));
    if (jobId === null) throw new Error('the idle thread\'s send created no job');

    const expected = deliveryText([noteOf(action)], 'go', THREAD_LIMITS.messageMaxBytes);
    expect(expected.text).toBe(`${DELIVERY_HEADER}\n${noteOf(action)}\n\ngo`);
    expect((await jobs.findThreadAssign(jobId))?.initialMessage?.text).toBe(expected.text);
  });
});
