import { randomUUID } from 'node:crypto';
import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-pipeline-awareness US-007 — the wake turn over PG.
 *
 * One `fleet_thread_outcome` record with `wake: true` published through the app's own `FanOutPublisher` reaches
 * `ThreadOutcomeSubscriber`, which stores the note and its ledger row and inserts the `origin: 'wake'` waiting
 * message as the event's requester. `THREAD_WAITING_CHECK` then reaches the real `ThreadWaitingListener` ->
 * `ThreadsService.startWaitingTurn`, which applies the send's own checks and refusals as the lead message's stored
 * author — so a wake turn refused for the cost cap, a paused budget, an offline runner or another principal's live
 * session errors the wake message and leaves the note for a later permitted turn.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/thread-outcome-wake.integration.spec.ts
 */
import type { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, type PrismaClient } from '../../../src/generated/prisma/client';
import { bootHttpApp } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';
import { FLEET_CAPS, insertRunner, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { FanOutPublisher } from '../../../src/outbox/fan-out-publisher';
import { FLEET_THREAD_OUTCOME, THREAD_WAKE_TEXT, type ThreadOutcomeRequester } from '../../../src/fleet/common/thread-outcome-events';
import { PrismaChatThreadRepository } from '../../../src/fleet/threads/prisma-chat-thread.repository';
import { ThreadsService } from '../../../src/fleet/threads/threads.service';
import { PrismaFleetJobRepository } from '../../../src/fleet/jobs/prisma-fleet-job.repository';
import { PrismaThreadOutcomeRepository } from '../../../src/fleet/assistant/outcomes/prisma-thread-outcome.repository';
import { DELIVERY_HEADER } from '../../../src/fleet/assistant/actions/outcome-delivery';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

const NOTE = 'Job j1 (RUN f in acme/app) ended FAILED: checkout: no prd.json at ref. Cost $0.';
const ENV = ['FLEET_THREADS_ENABLED'] as const;

describeIntegration('thread outcome wake (PG, thread-pipeline-awareness US-007)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let publisher: FanOutPublisher;
  let threadsRepo: PrismaChatThreadRepository;
  let threadsService: ThreadsService;
  let jobs: PrismaFleetJobRepository;
  let outcomes: PrismaThreadOutcomeRepository;
  let runnerId: string;
  /** A pinned runner nobody has heard from for ten minutes: a turn on it is refused offline. */
  let offlineRunnerId: string;
  let seq = 0;
  const saved: Record<string, string | undefined> = {};

  const uid = (prefix: string): string => `${prefix}-${++seq}`;
  const asDev = <T>(fn: () => Promise<T>) => withTestActor({ type: 'USER', id: world.ids.dev }, fn);

  /** The outbox record a producer enqueues: the fan-out publishes the payload the relay would hand it. */
  const outcomeRecord = (threadId: string, over: { wake?: boolean; requester?: ThreadOutcomeRequester } = {}) => ({
    id: randomUUID(), type: FLEET_THREAD_OUTCOME,
    payload: {
      eventId: uid('event'), threadId, projectId: world.projectId, note: NOTE,
      wake: over.wake ?? true, requester: over.requester ?? { type: 'USER', id: world.ids.dev },
    },
  }) as Parameters<FanOutPublisher['publish']>[0];

  /**
   * A REPO thread of the fixture's `web` project, created through the repository's own `create` so every field the
   * turn factory requires is filled in, pinned to a runner of this suite's own.
   */
  async function seedThread(over: { runnerId?: string; costUsd?: string; status?: string } = {}): Promise<string> {
    const runtime = over.runnerId ?? runnerId;
    const created = await asDev(() => threadsRepo.create({
      kind: 'REPO', projectId: world.projectId, repoId: world.repoId, baseRef: 'trunk', feature: uid('wake'),
      title: 'Wake', createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' }, skills: [], maxCostUsd: '5',
      ticketId: null,
    }));
    await prisma.chatThread.update({ where: { id: created.id }, data: {
      runnerId: runtime,
      ...(over.costUsd === undefined ? {} : { costUsd: new Prisma.Decimal(over.costUsd) }),
      ...(over.status === undefined ? {} : { status: over.status }),
    } });
    return created.id;
  }

  /** A live SESSION job another principal (`root`) started, which owns the thread's session. */
  async function liveSessionByRoot(threadId: string): Promise<string> {
    const job = await prisma.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${threadId}`,
      profiles: [], selectorLabels: [], maxCostUsd: new Prisma.Decimal(5), requestedById: world.ids.root,
      requestedByType: 'USER', state: 'RUNNING', runnerId, leaseEpoch: 1, firstStartedAt: new Date(), threadId,
    } });
    await prisma.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId, action: 'SESSION', instructions: 'go',
      backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
    } });
    return job.id;
  }

  /** A project-wide budget pause: every send and turn start of this project is refused `fleet.budgetPaused`. */
  async function pauseProjectBudget(): Promise<void> {
    const now = new Date();
    await prisma.budgetPolicy.create({ data: {
      scopeType: 'project', scopeId: world.projectId, scopeKey: `project:${world.projectId}`, projectId: world.projectId,
      windowKind: 'calendar_month_utc', amountUsd: new Prisma.Decimal(1), createdById: world.ids.root, updatedById: world.ids.root,
      pausedAt: now, pausedWindowStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    } });
  }

  const wakeMessageOf = (threadId: string) =>
    prisma.chatMessage.findFirstOrThrow({ where: { threadId, origin: 'wake' } });
  const noteMessageOf = (threadId: string) =>
    prisma.chatMessage.findFirstOrThrow({ where: { threadId, role: 'system' } });
  const ledgerOf = (threadId: string) => prisma.threadOutcome.findFirstOrThrow({ where: { threadId } });
  const threadJobs = (threadId: string) => prisma.fleetJob.findMany({ where: { threadId, command: 'THREAD' } });

  /** The later permitted turn: a plain send by `dev`, whose assign text is what the next session reads. */
  async function sendTurn(threadId: string, text: string): Promise<{ jobId: string; jobCount: number }> {
    const sent = await asDev(() => threadsService.sendMessage(world.projectId, threadId, world.ids.dev, {
      text, clientMessageId: uid('cm'),
    }));
    if (sent.jobId === null) throw new Error('the send queued no turn');
    return { jobId: sent.jobId, jobCount: await prisma.fleetJob.count({ where: { threadId, command: 'THREAD' } }) };
  }

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    prisma = fixtureDb(app);
    publisher = app.get(FanOutPublisher, { strict: false });
    threadsRepo = app.get(PrismaChatThreadRepository, { strict: false });
    threadsService = app.get(ThreadsService, { strict: false });
    jobs = app.get(PrismaFleetJobRepository, { strict: false });
    outcomes = app.get(PrismaThreadOutcomeRepository, { strict: false });
    world = await seedFleetHttpWorld(app.getHttpServer(), prisma);
    // A runner that hosts the thread's native backend: the send checks and the turn start need one.
    ({ id: runnerId } = await insertRunner(prisma, {
      capabilities: { ...FLEET_CAPS, threadWrite: true, threadBackends: { native: ['m1'], acp: [] } }, protocolVersion: 5,
    }));
    ({ id: offlineRunnerId } = await insertRunner(prisma, {
      capabilities: { ...FLEET_CAPS, threadWrite: true, threadBackends: { native: ['m1'], acp: [] } }, protocolVersion: 5,
      lastSeenAt: new Date(Date.now() - 600_000),
    }));
  }, 120_000);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      for (const key of ENV) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  // A paused policy refuses every later send of the project, so each case starts from none.
  beforeEach(async () => {
    await prisma.budgetPolicy.deleteMany();
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-12: wakeState returns the project thread ownership and scope projection', async () => {
    const thread = await asDev(() => threadsRepo.create({
      kind: 'PROJECT', projectId: world.projectId, repoId: null, baseRef: null, feature: null,
      title: 'Outcome projection', createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' },
      skills: [], maxCostUsd: '5', ticketId: null,
    }));

    await expect(outcomes.wakeState(thread.id)).resolves.toMatchObject({
      status: 'ACTIVE', wakePending: false, queuedInput: 0, kind: 'PROJECT', projectId: world.projectId,
      createdById: world.ids.dev, createdByType: 'USER',
    });
  });

  it('AC-9: a wake record starts one THREAD job as the event requester, its assign text carrying the note and the wake text', async () => {
    const threadId = await seedThread();
    const record = outcomeRecord(threadId, { requester: { type: 'USER', id: world.ids.dev } });

    await publisher.publish(record);
    await threadsService.startWaitingTurn(threadId);

    const ledger = await ledgerOf(threadId);
    const wake = await wakeMessageOf(threadId);
    expect(wake).toMatchObject({
      role: 'user', status: 'pending', origin: 'wake', content: THREAD_WAKE_TEXT,
      authorUserId: world.ids.dev, authorType: 'USER', clientMessageId: `wake-${ledger.id}`,
    });
    expect(await noteMessageOf(threadId)).toMatchObject({ status: 'complete', content: NOTE });
    expect(ledger).toMatchObject({ wake: true, content: NOTE, noteMessageId: (await noteMessageOf(threadId)).id });

    const found = await threadJobs(threadId);
    expect(found).toHaveLength(1);
    const job = found[0];
    expect(job).toMatchObject({ requestedById: world.ids.dev, requestedByType: 'USER' });
    const assign = await jobs.findThreadAssign((job as { id: string }).id);
    expect(assign?.initialMessage?.text).toBe(`${DELIVERY_HEADER}\n${NOTE}\n\n${THREAD_WAKE_TEXT}`);
  });

  it('AC-10: a wake on a thread at its cost cap errors the wake message, keeps the complete note and creates no THREAD job', async () => {
    const threadId = await seedThread({ costUsd: '5' });

    await publisher.publish(outcomeRecord(threadId));
    await threadsService.startWaitingTurn(threadId);

    expect(await wakeMessageOf(threadId)).toMatchObject({ status: 'errored', errorReason: 'threads.costCap' });
    expect(await noteMessageOf(threadId)).toMatchObject({ status: 'complete', content: NOTE });
    expect(await threadJobs(threadId)).toHaveLength(0);
    // The note was written and is still owed to the next turn the thread is allowed.
    expect(await ledgerOf(threadId)).toMatchObject({ content: NOTE, deliveredAt: null, deliveredMessageId: null });
  });

  it('AC-11: a paused budget errors the wake message fleet.budgetPaused and its note reaches the later turn', async () => {
    const threadId = await seedThread();
    await pauseProjectBudget();

    await publisher.publish(outcomeRecord(threadId));
    await threadsService.startWaitingTurn(threadId);

    expect(await wakeMessageOf(threadId)).toMatchObject({ status: 'errored', errorReason: 'fleet.budgetPaused' });
    expect(await noteMessageOf(threadId)).toMatchObject({ status: 'complete', content: NOTE });
    expect(await threadJobs(threadId)).toHaveLength(0);
    expect(await ledgerOf(threadId)).toMatchObject({ deliveredAt: null });

    // The later permitted turn: the budget is resumed and a plain send starts it with the retained note.
    await prisma.budgetPolicy.deleteMany();
    const { jobId } = await sendTurn(threadId, 'go on');
    expect((await jobs.findThreadAssign(jobId))?.initialMessage?.text).toBe(`${DELIVERY_HEADER}\n${NOTE}\n\ngo on`);
  });

  it('AC-12: an offline runner errors the wake message threads.runnerOffline and its note reaches the later turn', async () => {
    const threadId = await seedThread({ runnerId: offlineRunnerId });

    await publisher.publish(outcomeRecord(threadId));
    await threadsService.startWaitingTurn(threadId);

    expect(await wakeMessageOf(threadId)).toMatchObject({ status: 'errored', errorReason: 'threads.runnerOffline' });
    expect(await noteMessageOf(threadId)).toMatchObject({ status: 'complete', content: NOTE });
    expect(await threadJobs(threadId)).toHaveLength(0);
    expect(await ledgerOf(threadId)).toMatchObject({ deliveredAt: null });

    // The later permitted turn: the runner is heard from again and the send starts a turn with the retained note.
    await prisma.runner.update({ where: { id: offlineRunnerId }, data: { lastSeenAt: new Date() } });
    const { jobId } = await sendTurn(threadId, 'go on');
    expect((await jobs.findThreadAssign(jobId))?.initialMessage?.text).toBe(`${DELIVERY_HEADER}\n${NOTE}\n\ngo on`);
  });

  it('AC-13: another principal\'s live session errors the wake message threads.sessionOtherPrincipal and its note reaches the later turn', async () => {
    const threadId = await seedThread();
    const liveJobId = await liveSessionByRoot(threadId);

    await publisher.publish(outcomeRecord(threadId, { requester: { type: 'USER', id: world.ids.dev } }));
    await threadsService.startWaitingTurn(threadId);

    expect(await wakeMessageOf(threadId)).toMatchObject({ status: 'errored', errorReason: 'threads.sessionOtherPrincipal' });
    expect(await noteMessageOf(threadId)).toMatchObject({ status: 'complete', content: NOTE });
    // Only `root`'s live session job: the wake started no turn of its own.
    expect(await threadJobs(threadId)).toHaveLength(1);
    expect(await ledgerOf(threadId)).toMatchObject({ deliveredAt: null });

    // The later permitted turn: the other principal's session ended, and dev's send starts one with the note.
    await prisma.fleetJob.update({ where: { id: liveJobId }, data: { state: 'COMPLETED' } });
    const { jobId } = await sendTurn(threadId, 'go on');
    expect((await jobs.findThreadAssign(jobId))?.initialMessage?.text).toBe(`${DELIVERY_HEADER}\n${NOTE}\n\ngo on`);
  });
});
