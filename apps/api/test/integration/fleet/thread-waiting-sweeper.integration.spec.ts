import { canRunDbTests } from '../../helpers/test-environment';
/**
 * pre-release-fixes US-002 — the waiting sweeper recovers stranded waiting turns (PG).
 *
 * A send stored `waiting` asks for one check (US-001). When that check is lost (a crash, a restart, a listener whose
 * work failed) nothing else names the thread, so the turn never starts. `ThreadWaitingSweeper` is the floor: every
 * tick takes the threads whose oldest `waiting` message has been stranded longer than `WAITING_STALE_MS`, oldest
 * first and at most `WAITING_SWEEP_LIMIT` of them, and runs the production start on each one. These cases drive
 * `ThreadWaitingSweeper.tick` — the sweeper's own entry point — never a test-only query or a direct repository call.
 *
 * Fixture (shared with US-001): the fleet world of `seedFleetHttpWorld`, one enabled online runner advertising a
 * native thread backend with project threads and no `threadSteer`, and REPO threads pinned to that runner whose
 * messages are authored by the thread's creator.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-waiting-sweeper.integration.spec.ts
 */
import type { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, type PrismaClient } from '../../../src/generated/prisma/client';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { ThreadWaitingSweeper, WAITING_SWEEP_LIMIT } from '../../../src/fleet/threads/thread-waiting.sweeper';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp } from '../../helpers/http-app';
import { FLEET_CAPS, insertRunner, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 120_000;
const ENV = ['FLEET_THREADS_ENABLED'] as const;

/** One tick's own clock, so every seeded `createdAt` is relative to the same instant. */
const NOW = new Date('2026-10-05T10:00:00Z');
const minutesBefore = (minutes: number): Date => new Date(NOW.getTime() - minutes * 60_000);

describeIntegration('thread waiting sweeper (PG, pre-release-fixes US-002)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let sweeper: ThreadWaitingSweeper;
  let runnerId: string;
  let config: IFleetConfig;
  let previousThreadsEnabled: boolean;
  let seq = 0;
  const saved: Record<string, string | undefined> = {};

  // A native thread backend, project and workspace threads, no threadSteer: the shared US-001/US-002 fixture.
  const THREAD_CAPS: RunnerCapabilities = {
    ...FLEET_CAPS, threadWrite: true, projectThreads: true, workspaceThreads: true, threadModes: true,
    threadBackends: { native: ['m1'], acp: [] },
  };

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), prisma);
    config = app.get<IFleetConfig>(FLEET_CFG, { strict: false });
    previousThreadsEnabled = config.threadsEnabled;
    config.threadsEnabled = true;
    // The sweeper as the application registers it: `sweepEnabled` is off under test, so no interval runs and each
    // case drives its own tick.
    sweeper = app.get(ThreadWaitingSweeper, { strict: false });
    ({ id: runnerId } = await insertRunner(prisma, { capabilities: THREAD_CAPS, protocolVersion: 4 }));
  }, TIMEOUT);

  afterAll(async () => {
    try {
      if (config) config.threadsEnabled = previousThreadsEnabled;
      await app?.close();
    } finally {
      for (const key of ENV) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  // The sweeper's work list spans every thread, so a case starts from no stranded message at all: what an earlier
  // case left behind would otherwise be swept (or counted) again.
  beforeEach(async () => {
    await prisma.chatMessage.deleteMany({ where: { status: 'waiting' } });
  });

  const newThread = async (): Promise<string> => {
    const feature = `swept-${++seq}`;
    return (await prisma.chatThread.create({ data: {
      projectId: world.projectId, kind: 'REPO', repoId: world.repoId, baseRef: 'trunk',
      feature, specPath: `.nax/features/${feature}/spec.md`, title: feature,
      createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' }, skills: [], runnerId,
    } })).id;
  };

  /** A `waiting` message seeded straight into PG, authored by the thread's creator. */
  const message = async (threadId: string, createdAt: Date): Promise<string> =>
    (await prisma.chatMessage.create({ data: {
      threadId, seq: 100 + (++seq), role: 'user', status: 'waiting',
      authorUserId: world.ids.dev, authorType: 'USER', content: 'start me', createdAt,
    } })).id;

  const status = async (messageId: string): Promise<string> =>
    (await prisma.chatMessage.findUniqueOrThrow({ where: { id: messageId }, select: { status: true } })).status;

  const threadJobs = (threadId: string) => prisma.fleetJob.count({ where: { threadId, command: 'THREAD' } });

  it('AC-1: a two-minute-old waiting message of an idle thread is left pending by the tick', async () => {
    const threadId = await newThread();
    const only = await message(threadId, minutesBefore(2));

    const result = await sweeper.tick(NOW);

    expect(result).toEqual({ checked: 1, failed: 0 });
    expect(await status(only)).toBe('pending');
  });

  it('AC-2: the same tick starts one THREAD job whose turn message is the stranded message', async () => {
    const threadId = await newThread();
    const only = await message(threadId, minutesBefore(2));

    await sweeper.tick(NOW);

    expect(await threadJobs(threadId)).toBe(1);
    const job = await prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' }, select: { id: true } });
    expect(await prisma.fleetThreadTurn.findUniqueOrThrow({
      where: { jobId: job.id }, select: { action: true, initialMessageId: true },
    })).toEqual({ action: 'SESSION', initialMessageId: only });
  });

  it('AC-3: a ten-second-old waiting message is left to its own event', async () => {
    const threadId = await newThread();
    const fresh = await message(threadId, new Date(NOW.getTime() - 10_000));

    const result = await sweeper.tick(NOW);

    expect(result).toEqual({ checked: 0, failed: 0 });
    expect(await status(fresh)).toBe('waiting');
    expect(await threadJobs(threadId)).toBe(0);
  });

  it('counts a thread that holds two stranded messages once in the work list', async () => {
    const single = await newThread();
    await message(single, minutesBefore(3));
    const doubled = await newThread();
    await message(doubled, minutesBefore(3));
    await message(doubled, minutesBefore(2));

    const result = await sweeper.tick(NOW);

    expect(result).toEqual({ checked: 2, failed: 0 });
    expect(await threadJobs(doubled)).toBe(1);
  });

  /**
   * One more thread than a tick takes, each holding a waiting message 3 minutes old down to just over 2 minutes old.
   * Index 0 holds the oldest message, the last one the newest; every message is past the stale window already.
   */
  const seedStranded = async (): Promise<Array<{ threadId: string; messageId: string }>> => {
    const stranded: Array<{ threadId: string; messageId: string }> = [];
    for (let index = 0; index < WAITING_SWEEP_LIMIT + 1; index += 1) {
      const threadId = await newThread();
      stranded.push({ threadId, messageId: await message(threadId, new Date(minutesBefore(3).getTime() + index * 1_000)) });
    }
    return stranded;
  };

  it('AC-4: with 51 stranded threads, one tick leaves exactly 50 messages pending', async () => {
    const stranded = await seedStranded();
    const ids = stranded.map(({ threadId }) => threadId);

    const result = await sweeper.tick(NOW);

    expect(result).toEqual({ checked: WAITING_SWEEP_LIMIT, failed: 0 });
    expect(await prisma.chatMessage.count({ where: { threadId: { in: ids }, status: 'pending' } })).toBe(WAITING_SWEEP_LIMIT);
    expect(await prisma.fleetJob.count({ where: { threadId: { in: ids }, command: 'THREAD' } })).toBe(WAITING_SWEEP_LIMIT);
  }, TIMEOUT);

  it('AC-5: in that tick the thread left waiting is the one whose message is newest', async () => {
    const stranded = await seedStranded();
    const ids = stranded.map(({ threadId }) => threadId);

    await sweeper.tick(NOW);

    const stillWaiting = await prisma.chatMessage.findMany({
      where: { threadId: { in: ids }, status: 'waiting' }, select: { threadId: true },
    });
    expect(stillWaiting.map(({ threadId }) => threadId)).toEqual([stranded[stranded.length - 1]?.threadId]);
  }, TIMEOUT);
});
