import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-steer US-004 — starting the waiting turn (PG).
 *
 * The whole path is exercised: `THREAD_WAITING_CHECK` is emitted on the application's own `EventEmitter2` (the bus
 * the ingest and the terminal transition publish on), the real `ThreadWaitingListener` receives it, and
 * `ThreadsService.startWaitingTurn` runs the lead author's send checks before it dispatches the batch. Waiting
 * messages, live turns and images are seeded straight into PG: the send that stores a message `waiting` is US-002's,
 * the start is this story's.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-waiting.integration.spec.ts
 */
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, type PrismaClient } from '../../../src/generated/prisma/client';
import type { NathApplication } from '@nathapp/nestjs-app';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { FLEET_JOB_REPOSITORY, type IFleetJobRepository } from '../../../src/fleet/jobs/domain/fleet-job.domain';
import { ThreadsService } from '../../../src/fleet/threads/threads.service';
import { THREAD_WAITING_CHECK, type ThreadWaitingCheckEvent } from '../../../src/fleet/threads/thread-waiting-check.event';
import { ThreadEventBus, type ThreadLiveEvent } from '../../../src/live/thread-event-bus';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp } from '../../helpers/http-app';
import { FLEET_CAPS, insertRunner, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 120_000;
const ENV = ['FLEET_ARTIFACT_DIR', 'FLEET_THREADS_ENABLED'] as const;

/** The start of the UTC month `back` months ago: the window a paused policy belongs to. */
const monthStart = (date: Date, back = 0): Date => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - back, 1));

interface StoredMessage { id: string; status: string; batchLeadId: string | null; errorReason: string | null }

describeIntegration('thread waiting turn (PG, thread-steer US-004)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runnerId: string;
  let offlineRunnerId: string;
  /** A thread-capable runner that advertises no `threadImages`: it cannot receive an image turn. */
  let noImagesRunnerId: string;
  /** Every `EventEmitter2` the app wires: a feature module that registers its own gets its own instance. */
  let emitters: EventEmitter2[];
  let bus: ThreadEventBus;
  let jobs: IFleetJobRepository;
  let seq = 0;
  const saved: Record<string, string | undefined> = {};

  /** A steer-capable, thread-capable, image-capable runner: native `m1`, ACP `claude`, protocol v4. */
  const THREAD_CAPS: RunnerCapabilities = {
    ...FLEET_CAPS, threadWrite: true, projectThreads: true, workspaceThreads: true, threadModes: true,
    threadBackends: { native: ['m1'], acp: ['claude'] }, threadImages: true, threadSteer: true,
  };

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), prisma);
    app.get<IFleetConfig>(FLEET_CFG, { strict: false }).threadsEnabled = true;
    emitters = [...new Set(app.get(EventEmitter2, { each: true }))];
    bus = app.get(ThreadEventBus, { strict: false });
    jobs = app.get<IFleetJobRepository>(FLEET_JOB_REPOSITORY, { strict: false });
    ({ id: runnerId } = await insertRunner(prisma, { capabilities: THREAD_CAPS, protocolVersion: 4 }));
    // A pinned runner nobody has heard from for ten minutes: every send of the thread is refused offline.
    ({ id: offlineRunnerId } = await insertRunner(prisma, {
      capabilities: THREAD_CAPS, protocolVersion: 4, lastSeenAt: new Date(Date.now() - 600_000),
    }));
    // The same runner without the image capability: a turn carrying an image is refused on it.
    ({ id: noImagesRunnerId } = await insertRunner(prisma, {
      capabilities: { ...THREAD_CAPS, threadImages: undefined }, protocolVersion: 4,
    }));
  }, TIMEOUT);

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

  // A paused policy is a fleet-wide gate: the one AC-14b writes would refuse every later case too.
  beforeEach(async () => {
    await prisma.budgetPolicy.deleteMany();
  });

  /** Emits the check the way a producer does: on the app's bus, awaited so the listener's work has settled. */
  const start = async (threadId: string): Promise<void> => {
    for (const emitter of emitters) await emitter.emitAsync(THREAD_WAITING_CHECK, { threadId } satisfies ThreadWaitingCheckEvent);
  };

  const newThread = async (over: Partial<Prisma.ChatThreadUncheckedCreateInput> = {}): Promise<string> => {
    const feature = `waiting-${++seq}`;
    return (await prisma.chatThread.create({ data: {
      projectId: world.projectId, kind: 'REPO', repoId: world.repoId, baseRef: 'trunk',
      feature, specPath: `.nax/features/${feature}/spec.md`, title: `Waiting ${feature}`,
      createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' }, skills: [],
      ...over,
    } })).id;
  };

  /** A thread whose first turn is a live SESSION on `runner`: the state a waiting batch starts from. */
  const liveTurn = async (over: { requestedById?: string; requestedByType?: string; runnerId?: string } = {}): Promise<{ threadId: string; jobId: string }> => {
    const runtime = over.runnerId ?? runnerId;
    const threadId = await newThread({ runnerId: runtime });
    const job = await prisma.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${threadId}`,
      profiles: [], selectorLabels: [], maxCostUsd: new Prisma.Decimal(5),
      requestedById: over.requestedById ?? world.ids.dev, requestedByType: over.requestedByType ?? 'USER',
      state: 'RUNNING', runnerId: runtime, leaseEpoch: 1, firstStartedAt: new Date(), threadId,
    } });
    await prisma.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId, action: 'SESSION', instructions: 'go',
      backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
    } });
    return { threadId, jobId: job.id };
  };

  /** A user message seeded straight into PG; the waiting start is what this suite judges. */
  const message = async (threadId: string, over: { content?: string; status?: string; role?: string; authorUserId?: string; authorType?: string } = {}): Promise<string> =>
    (await prisma.chatMessage.create({ data: {
      threadId, seq: 100 + (++seq), role: over.role ?? 'user', status: over.status ?? 'waiting',
      authorUserId: over.authorUserId ?? world.ids.dev, authorType: over.authorType ?? 'USER',
      content: over.content ?? 'wait',
    } })).id;

  /** One attached image of a message, in `position` order. */
  const image = async (threadId: string, messageId: string, position: number): Promise<string> =>
    (await prisma.chatImage.create({ data: {
      uploaderId: world.ids.dev, projectId: world.projectId, threadId, messageId, position,
      mime: 'image/png', sizeBytes: 512, sha256: 'a'.repeat(64), storageKey: `waiting-image-${++seq}`,
      attachedAt: new Date(),
    } })).id;

  const stored = async (id: string): Promise<StoredMessage> =>
    prisma.chatMessage.findUniqueOrThrow({ where: { id }, select: { id: true, status: true, batchLeadId: true, errorReason: true } });

  const inputs = (jobId: string) => prisma.fleetCommand.findMany({ where: { jobId, type: 'THREAD_INPUT' } });

  it('AC-1: emitting THREAD_WAITING_CHECK reaches ThreadsService.startWaitingTurn with the thread id', async () => {
    const spy = vi.spyOn(ThreadsService.prototype, 'startWaitingTurn').mockResolvedValue(undefined);
    try {
      await start('thread-of-the-event');

      expect(spy).toHaveBeenCalledWith('thread-of-the-event');
    } finally {
      spy.mockRestore();
    }
  });

  it('AC-7: one author\'s two waiting messages queue one THREAD_INPUT at the lead with the texts joined by a blank line', async () => {
    const { threadId, jobId } = await liveTurn();
    const lead = await message(threadId, { content: 'first' });
    const second = await message(threadId, { content: 'second' });

    await start(threadId);

    const commands = await inputs(jobId);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ runnerId, jobId, leaseEpoch: 1, payload: { messageId: lead, text: 'first\n\nsecond' } });
    expect(await prisma.fleetJob.count({ where: { threadId } })).toBe(1);
  });

  it('AC-8: the lead becomes pending and the joined message becomes pending with batchLeadId equal to the lead', async () => {
    const { threadId } = await liveTurn();
    const lead = await message(threadId, { content: 'first' });
    const second = await message(threadId, { content: 'second' });

    await start(threadId);

    expect(await stored(lead)).toMatchObject({ status: 'pending', batchLeadId: null });
    expect(await stored(second)).toMatchObject({ status: 'pending', batchLeadId: lead });
  });

  it('AC-9: a thread with no active job starts one waiting message as a new THREAD job whose turn carries it', async () => {
    const threadId = await newThread({ runnerId });
    const only = await message(threadId, { content: 'start me' });

    await start(threadId);

    const job = await prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' } });
    expect(await prisma.fleetJob.count({ where: { threadId, command: 'THREAD' } })).toBe(1);
    expect(await prisma.fleetThreadTurn.findUniqueOrThrow({ where: { jobId: job.id }, select: { action: true, initialMessageId: true } }))
      .toEqual({ action: 'SESSION', initialMessageId: only });
    expect(await stored(only)).toMatchObject({ status: 'pending', batchLeadId: null });
  });

  it('AC-10: a streaming assistant message leaves the waiting message waiting and queues nothing', async () => {
    const { threadId, jobId } = await liveTurn();
    const streaming = await message(threadId, { status: 'streaming', content: 'answering', role: 'assistant' });
    const waiting = await message(threadId, { content: 'hold' });

    await start(threadId);

    expect((await stored(waiting)).status).toBe('waiting');
    expect(await inputs(jobId)).toHaveLength(0);
    expect(await prisma.fleetJob.count({ where: { threadId } })).toBe(1);

    // The control: the same check starts the batch the moment nothing is in flight, so the no-op above was the
    // start's own decision and not a start that never ran.
    await prisma.chatMessage.update({ where: { id: streaming }, data: { status: 'complete' } });
    await start(threadId);
    expect(await inputs(jobId)).toHaveLength(1);
  });

  it('AC-11: a steering message leaves the waiting messages waiting and queues nothing', async () => {
    const { threadId, jobId } = await liveTurn();
    const steering = await message(threadId, { status: 'steering', content: 'taken by the turn' });
    const waiting = await message(threadId, { content: 'hold' });

    await start(threadId);

    expect((await stored(steering)).status).toBe('steering');
    expect((await stored(waiting)).status).toBe('waiting');
    expect(await inputs(jobId)).toHaveLength(0);

    // The same control: once the steer is taken, the waiting message starts the next turn.
    await prisma.chatMessage.update({ where: { id: steering }, data: { status: 'steered' } });
    await start(threadId);
    expect(await inputs(jobId)).toHaveLength(1);
  });

  it('AC-12: the THREAD_INPUT images are the lead\'s refs and then the joined message\'s, in seq order', async () => {
    const { threadId, jobId } = await liveTurn();
    const lead = await message(threadId, { content: 'see this' });
    const leadImage = await image(threadId, lead, 0);
    const second = await message(threadId, { content: 'and this' });
    const secondImage = await image(threadId, second, 0);

    await start(threadId);

    const commands = await inputs(jobId);
    expect(commands).toHaveLength(1);
    const payload = commands[0].payload as { messageId: string; images: Array<{ id: string }> };
    expect(payload.messageId).toBe(lead);
    expect(payload.images.map(({ id }) => id)).toEqual([leadImage, secondImage]);
  });

  it('AC-12: a joined message\'s image is served-checked on the live runner, not skipped for a text-only lead', async () => {
    // The runner hosts the session but receives no images, and only the second message carries one: the batch's
    // images are the lead's refs *and* the joined ones, so the check is on the whole selected batch.
    const { threadId, jobId } = await liveTurn({ runnerId: noImagesRunnerId });
    const lead = await message(threadId, { content: 'text only' });
    const joined = await message(threadId, { content: 'this one has an image' });
    await image(threadId, joined, 0);

    await start(threadId);

    expect(await stored(lead)).toMatchObject({ status: 'errored', errorReason: 'threads.imagesUnsupported' });
    expect(await stored(joined)).toMatchObject({ status: 'errored', errorReason: 'threads.imagesUnsupported' });
    expect(await inputs(jobId)).toHaveLength(0);
  });

  it('AC-13: a dispatched batch publishes a message event per changed message and one thread event, after commit', async () => {
    const { threadId } = await liveTurn();
    const lead = await message(threadId, { content: 'first' });
    const joined = await message(threadId, { content: 'second' });
    const frames: ThreadLiveEvent[] = [];
    const seen: Array<Promise<StoredMessage>> = [];
    const unsubscribe = bus.subscribe(threadId, (frame) => {
      frames.push(frame);
      // Read at publish time: the row must already be committed, which is what "after commit" means here.
      if (frame.type === 'message') seen.push(stored(frame.messageId));
    });
    try {
      await start(threadId);
    } finally {
      unsubscribe();
    }

    const statuses = await Promise.all(seen);
    expect(frames.flatMap((frame) => (frame.type === 'message' ? [frame.messageId] : [])).sort()).toEqual([lead, joined].sort());
    expect(frames.filter((frame) => frame.type === 'thread')).toHaveLength(1);
    expect(statuses.map(({ status }) => status)).toEqual(['pending', 'pending']);
  });

  it.each([
    ['AC-14a', 'threads.costCap', (threadId: string) => prisma.chatThread.update({ where: { id: threadId }, data: { costUsd: new Prisma.Decimal(5) } })],
    ['AC-14b', 'fleet.budgetPaused', async (threadId: string) => {
      await prisma.budgetPolicy.create({ data: {
        scopeType: 'project', scopeId: world.projectId, scopeKey: `project:${world.projectId}`, projectId: world.projectId,
        windowKind: 'calendar_month_utc', amountUsd: new Prisma.Decimal(1), createdById: world.ids.root, updatedById: world.ids.root,
        pausedAt: new Date(), pausedWindowStart: monthStart(new Date()),
      } });
      return threadId;
    }],
  ])('%s: a refused batch errors every selected message with %s and dispatches nothing', async (_ac, errorKey, arrange) => {
    const { threadId, jobId } = await liveTurn();
    const lead = await message(threadId, { content: 'first' });
    const second = await message(threadId, { content: 'second' });
    await arrange(threadId);

    await start(threadId);

    expect(await stored(lead)).toMatchObject({ status: 'errored', errorReason: errorKey });
    expect(await stored(second)).toMatchObject({ status: 'errored', errorReason: errorKey });
    expect(await inputs(jobId)).toHaveLength(0);
    expect(await prisma.fleetCommand.count({ where: { jobId } })).toBe(0);
  });

  it('AC-14c: an offline pinned runner errors the batch with threads.runnerOffline', async () => {
    const { threadId, jobId } = await liveTurn({ runnerId: offlineRunnerId });
    const lead = await message(threadId, { content: 'first' });

    await start(threadId);

    expect(await stored(lead)).toMatchObject({ status: 'errored', errorReason: 'threads.runnerOffline' });
    expect(await prisma.fleetCommand.count({ where: { jobId } })).toBe(0);
  });

  it('AC-14d: a live session another principal started errors the batch with threads.sessionOtherPrincipal', async () => {
    const { threadId, jobId } = await liveTurn({ requestedById: world.ids.root });
    const lead = await message(threadId, { content: 'first' });

    await start(threadId);

    expect(await stored(lead)).toMatchObject({ status: 'errored', errorReason: 'threads.sessionOtherPrincipal' });
    expect(await prisma.fleetCommand.count({ where: { jobId } })).toBe(0);
  });

  it('AC-14e: no runner serving the thread\'s backend errors the batch with threads.backendUnavailable', async () => {
    const threadId = await newThread({ backend: { kind: 'native', model: 'nobody-hosts-me' } });
    const lead = await message(threadId, { content: 'first' });

    await start(threadId);

    expect(await stored(lead)).toMatchObject({ status: 'errored', errorReason: 'threads.backendUnavailable' });
    expect(await prisma.fleetJob.count({ where: { threadId } })).toBe(0);
  });

  it('AC-15: a new THREAD job\'s ASSIGN carries the batch\'s joined text and its images in order', async () => {
    const threadId = await newThread({ runnerId });
    const lead = await message(threadId, { content: 'alpha' });
    const leadImage = await image(threadId, lead, 0);
    const second = await message(threadId, { content: 'beta' });
    const secondImage = await image(threadId, second, 0);

    await start(threadId);

    const job = await prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' } });
    const assign = await jobs.findThreadAssign(job.id);
    expect(assign?.initialMessage).toMatchObject({ messageId: lead, text: 'alpha\n\nbeta' });
    expect(assign?.initialMessage?.images.map(({ id }) => id)).toEqual([leadImage, secondImage]);
  });

  /**
   * branch fix B1: a session that closed (or failed) can still be the thread's current RUNNING job for a moment, and an
   * input dispatched into it is refused by the runner — the message is errored instead of starting a turn. The start
   * leaves the message waiting for the job end's own check.
   */
  it.each(['closed', 'failed'] as const)('B1: a RUNNING job whose session already %s leaves the waiting message waiting', async (state) => {
    const { threadId, jobId } = await liveTurn();
    await prisma.chatThread.update({ where: { id: threadId }, data: { session: {
      jobId, state, resumed: false, contextReset: false, reason: 'idle', at: new Date().toISOString(),
    } } });
    const waiting = await message(threadId, { content: 'hold on' });

    await start(threadId);

    expect((await stored(waiting)).status).toBe('waiting');
    expect(await inputs(jobId)).toHaveLength(0);

    // The control: once the session is live again the same check dispatches, so the no-op was the snapshot's answer.
    await prisma.chatThread.update({ where: { id: threadId }, data: { session: {
      jobId, state: 'live', resumed: false, contextReset: false, reason: null, at: new Date().toISOString(),
    } } });
    await start(threadId);
    expect((await stored(waiting)).status).toBe('pending');
    expect(await inputs(jobId)).toHaveLength(1);
  });

  /**
   * branch fix B2: a refused batch errors its own messages and dispatches nothing, so the batch behind it must not be
   * left stranded — no later event may ever name it. The authors differ, so the two messages are two batches.
   */
  it('B2: the batch behind a refused one still starts, in the same check', async () => {
    const { threadId, jobId } = await liveTurn({ requestedById: world.ids.root });
    // The live session belongs to `root`, so `dev`'s message is the one refused (its batch is the lower seq).
    const refused = await message(threadId, { content: 'from the wrong principal' });
    const next = await message(threadId, { content: 'from the session owner', authorUserId: world.ids.root });

    await start(threadId);

    expect(await stored(refused)).toMatchObject({ status: 'errored', errorReason: 'threads.sessionOtherPrincipal' });
    expect(await stored(next)).toMatchObject({ status: 'pending', batchLeadId: null });
    const commands = await inputs(jobId);
    expect(commands).toHaveLength(1);
    expect(commands[0]?.payload).toMatchObject({ messageId: next, text: 'from the session owner' });
  });

  it('B2: every refused batch is errored, and nothing is left waiting', async () => {
    const threadId = await newThread({ runnerId });
    await prisma.chatThread.update({ where: { id: threadId }, data: { costUsd: new Prisma.Decimal(5) } });
    const first = await message(threadId, { content: 'one' });
    const second = await message(threadId, { content: 'two', authorUserId: world.ids.root });
    const third = await message(threadId, { content: 'three', authorUserId: world.ids.dev });

    await start(threadId);

    expect(await stored(first)).toMatchObject({ status: 'errored', errorReason: 'threads.costCap' });
    expect(await stored(second)).toMatchObject({ status: 'errored', errorReason: 'threads.costCap' });
    expect(await stored(third)).toMatchObject({ status: 'errored', errorReason: 'threads.costCap' });
    expect(await prisma.chatMessage.count({ where: { threadId, status: 'waiting' } })).toBe(0);
    expect(await prisma.fleetJob.count({ where: { threadId } })).toBe(0);
  });
});
