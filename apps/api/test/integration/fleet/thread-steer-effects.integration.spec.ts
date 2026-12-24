import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-steer US-003 — steer outcomes, rejected steers, batch fan-out and the waiting check (PG).
 *
 * Every case enters through the real path: a runner uploads `thread` stream lines (the ingest folds them through
 * `PUT /fleet/runner/jobs/:id/logs/thread`), a runner ack reaches `CommandAckProcessor`, and a THREAD job ends
 * through `JobTransitionsService`. `THREAD_WAITING_CHECK` is observed on the application's own `EventEmitter2`, the
 * bus `ThreadWaitingListener` (US-004) subscribes to, so each case asserts the event and its `{ threadId }` payload.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-steer-effects.integration.spec.ts
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { CommandAckProcessor } from '../../../src/fleet/sync/command-ack.processor';
import { JobTransitionsService } from '../../../src/fleet/jobs/job-transitions.service';
import { ThreadJobEffects } from '../../../src/fleet/threads/thread-job-effects';
import { THREAD_WAITING_CHECK } from '../../../src/fleet/threads/thread-waiting-check.event';
import { FLEET_JOB_REPOSITORY, type FleetCommandRecord, type FleetJobRecord, type IFleetJobRepository } from '../../../src/fleet/jobs/domain/fleet-job.domain';
import { FleetCommandType, FleetJobState } from '../../../src/common/enums';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { bootHttpApp } from '../../helpers/http-app';
import { enrollRunner, FLEET_CAPS, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { putThreadLines, seedThreadJobFor, type ThreadJobSeed } from '../../helpers/thread-fixtures';
import { resetDb } from '../../helpers/reset-db';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 120_000;
const ENV = ['FLEET_ARTIFACT_DIR', 'FLEET_THREADS_ENABLED'] as const;

/** The runner principal a direct effects call runs under, as the sync route runs it. */
const RUNNER_ORIGIN = (runnerId: string) => ({ type: 'RUNNER' as const, id: runnerId });

/** The suite runner's capabilities: a native thread backend (no threadSteer), so a recovered turn can be placed. */
const THREAD_CAPS: RunnerCapabilities = {
  ...FLEET_CAPS, threadWrite: true, projectThreads: true, threadModes: true, threadBackends: { native: ['m1'], acp: [] },
};

interface MessageRow { id: string; status: string; batchLeadId: string | null; errorReason: string | null }

describeIntegration('thread steer effects (PG, thread-steer US-003)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  /** Every `EventEmitter2` the app wires: a feature module that registers its own gets its own instance. */
  let emitters: EventEmitter2[];
  let acks: CommandAckProcessor;
  let effects: ThreadJobEffects;
  let transitions: JobTransitionsService;
  let txManager: ITransactionManager;
  let jobs: IFleetJobRepository;
  let artifactDir: string;
  let seq = 0;
  const saved: Record<string, string | undefined> = {};

  /** The one listener every case counts: `ThreadWaitingListener` is US-004, so this file supplies the receiving end. */
  const checks = vi.fn();

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-steer-effects-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'thread-steer-effects-runner');
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { protocolVersion: 4, lastSeenAt: new Date(), enabled: true, capabilities: THREAD_CAPS as object } });
    emitters = [...new Set(app.get(EventEmitter2, { each: true }))];
    acks = app.get(CommandAckProcessor, { strict: false });
    effects = app.get(ThreadJobEffects, { strict: false });
    transitions = app.get(JobTransitionsService, { strict: false });
    txManager = app.get<ITransactionManager>(TRANSACTION_MANAGER, { strict: false });
    jobs = app.get<IFleetJobRepository>(FLEET_JOB_REPOSITORY, { strict: false });
  }, TIMEOUT);

  beforeEach(() => {
    checks.mockClear();
    for (const emitter of emitters) emitter.on(THREAD_WAITING_CHECK, checks);
  });

  afterEach(() => {
    for (const emitter of emitters) emitter.off(THREAD_WAITING_CHECK, checks);
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      for (const key of ENV) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  /** A THREAD job RUNNING on the suite's runner at lease epoch 1, held by a fresh thread. */
  const fresh = (name: string): Promise<ThreadJobSeed> =>
    seedThreadJobFor(prisma, world, runner, { feature: `us003-${name}` });

  const put = (seed: ThreadJobSeed, lines: object[]): Promise<number> =>
    putThreadLines(server, seed.runnerKey, { id: seed.jobId }, lines.map((line) => JSON.stringify(line)));

  /** A user message seeded straight into PG: the send path is US-002's, the folds are this story's. */
  const userMessage = async (
    threadId: string, over: { status?: string; batchLeadId?: string; content?: string } = {},
  ): Promise<string> => (await prisma.chatMessage.create({ data: {
    threadId, seq: 100 + (++seq), role: 'user', authorUserId: world.ids.dev,
    content: over.content ?? 'hello', status: over.status ?? 'pending', batchLeadId: over.batchLeadId ?? null,
  } })).id;

  const message = (id: string): Promise<MessageRow> =>
    prisma.chatMessage.findUniqueOrThrow({ where: { id }, select: { id: true, status: true, batchLeadId: true, errorReason: true } });

  const steerResult = (messageId: string, applied: boolean): object =>
    ({ type: 'steer_result', at: new Date().toISOString(), messageId, applied });

  const start = (turnId: string): object => ({ type: 'turn_start', turnId });

  const end = (turnId: string): object => ({
    type: 'turn_end', turnId, status: 'completed', output: 'Done',
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0,
  });

  /** A queued command row of the fixture job, as the API's own dispatch would have written it. */
  const queueCommand = async (seed: ThreadJobSeed, type: FleetCommandType, payload: object): Promise<string> =>
    (await prisma.fleetCommand.create({ data: {
      runnerId: seed.runnerId, jobId: seed.jobId, type, leaseEpoch: 1, payload,
    } })).id;

  /** Acks one command through the real processor: one transaction per ack, then whatever follows the commit. */
  const ack = async (seed: ThreadJobSeed, commandId: string, result: 'ok' | 'rejected', detail: string): Promise<void> => {
    await withTestActor(RUNNER_ORIGIN(seed.runnerId), () => acks.process(
      seed.runnerId, 'boot-1', [{ commandId, leaseEpoch: 1, result, ...(detail ? { detail } : {}) }], new Date(),
    ));
  };

  /** The THREAD_INPUT commands queued for the fixture job: what a started waiting batch dispatched. */
  const inputsOf = (jobId: string) => prisma.fleetCommand.findMany({ where: { jobId, type: 'THREAD_INPUT' } });

  /** The fixture job as the domain record the transitions and the effects read. */
  const jobRecord = async (jobId: string): Promise<FleetJobRecord> => {
    const record = await jobs.findById(jobId);
    if (!record) throw new Error(`missing job ${jobId}`);
    return record;
  };

  const command = (over: Partial<FleetCommandRecord>): FleetCommandRecord => ({
    id: 'cmd', runnerId: runner.runnerId, jobId: 'job', type: FleetCommandType.THREAD_INPUT, leaseEpoch: 1, payload: {},
    createdAt: new Date(), deliveredAt: null, ackedAt: null, ackResult: null, ...over,
  });

  it('AC-1: a steer_result with applied true sets its steering message steered', async () => {
    const seed = await fresh('ac1');
    const id = await userMessage(seed.threadId, { status: 'steering' });

    await put(seed, [steerResult(id, true)]);

    await expect(message(id)).resolves.toMatchObject({ status: 'steered' });
  });

  it('AC-2: a steer_result with applied false leaves its steering message waiting for the next turn', async () => {
    const seed = await fresh('ac2');
    const id = await userMessage(seed.threadId, { status: 'steering' });

    await put(seed, [steerResult(id, false)]);

    // The verdict is `waiting`, never `steered`; thread-steer US-004's listener is what starts it, from the check the
    // same commit emits, so the message a rejected steer recovered is the next turn's lead rather than left queued.
    // STEER-PERF-1: the fold fires that check without awaiting it, so the started turn lands after `put` returns.
    await vi.waitFor(async () => {
      await expect(message(id)).resolves.toMatchObject({ status: 'pending', batchLeadId: null });
    }, { timeout: 5000 });
    const inputs = await inputsOf(seed.jobId);
    expect(inputs).toHaveLength(1);
    expect(inputs[0].payload).toMatchObject({ messageId: id });
  });

  it('AC-3: a late steer_result with applied true makes an already waiting message steered', async () => {
    const seed = await fresh('ac3');
    const id = await userMessage(seed.threadId, { status: 'waiting' });

    await put(seed, [steerResult(id, true)]);

    // STEER-BUG-6: the turn took the steer the ack had already parked `waiting`, so the message belongs to that turn
    // rather than to the next one — it is `steered`, and it leads no batch.
    await expect(message(id)).resolves.toMatchObject({ status: 'steered', batchLeadId: null });
  });

  it('AC-4: a steer_result naming another thread\'s message changes no message', async () => {
    const mine = await fresh('ac4-mine');
    const other = await fresh('ac4-other');
    const foreign = await userMessage(other.threadId, { status: 'steering' });

    await put(mine, [steerResult(foreign, true)]);

    await expect(message(foreign)).resolves.toMatchObject({ status: 'steering' });
    expect(await prisma.chatMessage.count({ where: { threadId: mine.threadId } })).toBe(0);
  });

  it('AC-5: a rejected THREAD_STEER ack leaves its steering message waiting for the next turn', async () => {
    const seed = await fresh('ac5');
    const id = await userMessage(seed.threadId, { status: 'steering' });
    const commandId = await queueCommand(seed, FleetCommandType.THREAD_STEER, { messageId: id, text: 'go left' });

    await ack(seed, commandId, 'rejected', 'turn_over');

    // As AC-2: the ack recovers the message as `waiting`, and the check that follows its commit (US-004) starts it.
    await expect(message(id)).resolves.toMatchObject({ status: 'pending', batchLeadId: null });
    const inputs = await inputsOf(seed.jobId);
    expect(inputs).toHaveLength(1);
    expect(inputs[0].payload).toMatchObject({ messageId: id, text: 'hello' });
  });

  it('AC-6: ending a THREAD job recovers its steering message, errors its pending one and starts the batch', async () => {
    const seed = await fresh('ac6');
    const steering = await userMessage(seed.threadId, { status: 'steering', content: 'steer me' });
    const waiting = await userMessage(seed.threadId, { status: 'waiting', content: 'queued' });
    const pending = await userMessage(seed.threadId, { status: 'pending', content: 'open' });

    // The runner ends the job: RUNNING -> UPLOADING -> COMPLETED, each transition in its own transaction.
    for (const to of [FleetJobState.UPLOADING, FleetJobState.COMPLETED]) {
      await withTestActor(RUNNER_ORIGIN(seed.runnerId), async () => txManager.run(async () => transitions.apply({
        job: await jobRecord(seed.jobId), to, by: 'runner', now: new Date(), actor: RUNNER_ORIGIN(seed.runnerId),
      })));
    }

    // The ended turn's open message fails; the steer it never took is recovered as `waiting` and the check that follows
    // the end starts it as a new THREAD job, led by it and carrying the queued message.
    await expect(message(pending)).resolves.toMatchObject({ status: 'errored', errorReason: 'completed' });
    await vi.waitFor(async () => {
      await expect(message(steering)).resolves.toMatchObject({ status: 'pending', batchLeadId: null });
    }, { timeout: 5000 });
    await expect(message(waiting)).resolves.toMatchObject({ status: 'pending', batchLeadId: steering });
    const next = await prisma.fleetJob.findFirstOrThrow({ where: { threadId: seed.threadId, id: { not: seed.jobId }, command: 'THREAD' } });
    await expect(prisma.fleetThreadTurn.findUniqueOrThrow({ where: { jobId: next.id }, select: { initialMessageId: true } }))
      .resolves.toEqual({ initialMessageId: steering });
    expect(await inputsOf(seed.jobId)).toHaveLength(0);
  });

  it('AC-7: a batch that folds turn_end lines emits one THREAD_WAITING_CHECK for the thread', async () => {
    const seed = await fresh('ac7');

    // Two turns in one batch: the check is per batch, not per line.
    await put(seed, [start('t1'), end('t1'), start('t2'), end('t2')]);

    expect(checks).toHaveBeenCalledTimes(1);
    expect(checks).toHaveBeenCalledWith({ threadId: seed.threadId });
  });

  it('AC-8: a batch whose steer_result leaves a message waiting emits THREAD_WAITING_CHECK', async () => {
    const seed = await fresh('ac8');
    const id = await userMessage(seed.threadId, { status: 'steering' });

    await put(seed, [steerResult(id, false)]);

    expect(checks).toHaveBeenCalledTimes(1);
    expect(checks).toHaveBeenCalledWith({ threadId: seed.threadId });
  });

  it('AC-9: a batch of text deltas alone emits no THREAD_WAITING_CHECK', async () => {
    const seed = await fresh('ac9');

    await put(seed, [start('t1'), { type: 'text_delta', turnId: 't1', round: 1, text: 'hi' }]);

    expect(checks).not.toHaveBeenCalled();
  });

  /**
   * branch fix B3: the person queues a follow-up while the first turn is still preparing (an MCP expansion), then Stops
   * that turn. It sends nothing, so the stream carries no `turn_end` — its own `turn_stopped` line is the ending, and
   * without it the queued follow-up waited for the stranded-waiting sweep or the session's close instead of starting.
   */
  it('B3: a stopped preparation ends the turn, so the follow-up queued behind it starts at once', async () => {
    const seed = await fresh('b3');
    const lead = await userMessage(seed.threadId, { status: 'pending', content: 'first' });
    const queued = await userMessage(seed.threadId, { status: 'waiting', content: 'follow-up' });

    // Exactly what a turn stopped during its expansion writes: the message completed, and the stopped turn's ending.
    await put(seed, [{ type: 'input_consumed', messageId: lead }, { type: 'turn_stopped', messageId: lead }]);

    // The ending is what asks for the check, once for the batch.
    expect(checks).toHaveBeenCalledTimes(1);
    expect(checks).toHaveBeenCalledWith({ threadId: seed.threadId });
    // And the check started the queued follow-up as the live session's next turn, on the job that already holds it.
    await vi.waitFor(async () => {
      await expect(message(queued)).resolves.toMatchObject({ status: 'pending', batchLeadId: null });
    }, { timeout: 5000 });
    await expect(message(lead)).resolves.toMatchObject({ status: 'complete' });
    const inputs = await inputsOf(seed.jobId);
    expect(inputs).toHaveLength(1);
    expect(inputs[0].payload).toMatchObject({ messageId: queued, text: 'follow-up' });
  });

  it('AC-10: a THREAD job\'s terminal transition emits THREAD_WAITING_CHECK with its threadId after commit', async () => {
    const seed = await fresh('ac10');
    const job = await jobRecord(seed.jobId);

    await withTestActor(RUNNER_ORIGIN(seed.runnerId), () => txManager.run(() => transitions.apply({
      job, to: FleetJobState.CRASHED, by: 'server', now: new Date(), reason: 'runner silent',
      actor: { type: 'SYSTEM', id: 'schedule' },
    })));

    expect(checks).toHaveBeenCalledTimes(1);
    expect(checks).toHaveBeenCalledWith({ threadId: seed.threadId });
  });

  it('AC-11: a rejected THREAD_STEER ack emits THREAD_WAITING_CHECK with the thread id, after its commit', async () => {
    const seed = await fresh('ac11');
    const id = await userMessage(seed.threadId, { status: 'steering' });
    const payload = { messageId: id, text: 'go' };
    const commandId = await queueCommand(seed, FleetCommandType.THREAD_STEER, payload);
    const record = command({ id: commandId, type: FleetCommandType.THREAD_STEER, jobId: seed.jobId, payload });

    await withTestActor(RUNNER_ORIGIN(seed.runnerId), () => txManager.run(async () => {
      await effects.onInputAck(record, 'rejected', 'turn_over');
      // Inside the owning transaction the check must not have gone out yet.
      expect(checks).not.toHaveBeenCalled();
    }));

    expect(checks).toHaveBeenCalledTimes(1);
    expect(checks).toHaveBeenCalledWith({ threadId: seed.threadId });
  });

  it('AC-12: an ok THREAD_STEER ack leaves only the message id in the command payload', async () => {
    const seed = await fresh('ac12');
    const id = await userMessage(seed.threadId, { status: 'steering' });
    const commandId = await queueCommand(seed, FleetCommandType.THREAD_STEER, { messageId: id, text: 'secret instruction' });

    await ack(seed, commandId, 'ok', '');

    const stored = await prisma.fleetCommand.findUniqueOrThrow({ where: { id: commandId }, select: { payload: true } });
    expect(stored.payload).toEqual({ messageId: id });
  });

  it('AC-13: input_consumed completes the lead and every pending message joined to it', async () => {
    const seed = await fresh('ac13');
    const lead = await userMessage(seed.threadId, { status: 'pending', content: 'lead' });
    const joined = await userMessage(seed.threadId, { status: 'pending', content: 'joined', batchLeadId: lead });

    await put(seed, [{ type: 'input_consumed', messageId: lead }]);

    await expect(message(lead)).resolves.toMatchObject({ status: 'complete' });
    await expect(message(joined)).resolves.toMatchObject({ status: 'complete' });
  });

  it('AC-14: a rejected THREAD_INPUT errors its message and the messages joined to it', async () => {
    const seed = await fresh('ac14');
    const lead = await userMessage(seed.threadId, { status: 'pending', content: 'lead' });
    const joined = await userMessage(seed.threadId, { status: 'pending', content: 'joined', batchLeadId: lead });
    const commandId = await queueCommand(seed, FleetCommandType.THREAD_INPUT, { messageId: lead, text: 'lead' });

    await ack(seed, commandId, 'rejected', 'input_failed');

    // The ack reached the thread effects: the command is settled and its text is gone from the row.
    await expect(prisma.fleetCommand.findUniqueOrThrow({ where: { id: commandId }, select: { ackedAt: true, ackResult: true, payload: true } }))
      .resolves.toMatchObject({ ackResult: 'rejected', payload: { messageId: lead } });
    await expect(message(lead)).resolves.toMatchObject({ status: 'errored', errorReason: 'input_failed' });
    await expect(message(joined)).resolves.toMatchObject({ status: 'errored', errorReason: 'input_failed' });
  });

  it('AC-15: ending a THREAD job errors a pending batch lead and the message joined to it', async () => {
    const seed = await fresh('ac15');
    const lead = await userMessage(seed.threadId, { status: 'pending', content: 'lead' });
    const joined = await userMessage(seed.threadId, { status: 'pending', content: 'joined', batchLeadId: lead });

    await withTestActor(RUNNER_ORIGIN(seed.runnerId), async () =>
      effects.onJobEnded({ ...(await jobRecord(seed.jobId)), state: 'CRASHED', finishedAt: new Date() }));

    await expect(message(lead)).resolves.toMatchObject({ status: 'errored' });
    await expect(message(joined)).resolves.toMatchObject({ status: 'errored' });
  });
});
