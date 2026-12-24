import { canRunDbTests } from '../../helpers/test-environment';
/**
 * US-010 — the two steer follow-ups the waiting batch and the ingest owe (PG).
 *
 *  - STEER-SEC-1 (AC-1 .. AC-5): starting a waiting batch re-checks the lead author's send key before it dispatches,
 *    because the turn runs as that author. A project thread asks for `thread.message.send` in the project; a workspace
 *    thread asks for `thread.workspace.message.send` and that the author is still its creator.
 *  - STEER-BUG-6 / STEER-BUG-3 (AC-6 .. AC-11): a late `steer_result` that the turn *did* apply completes a message
 *    the ack already parked `waiting`, hands a batch's lead on to the message behind it, and labels the message with
 *    the turn that took it.
 *
 * The waiting check's own listener is unregistered here: this suite drives `ThreadsService.startWaitingTurn` directly
 * (its event hop is thread-waiting.integration.spec.ts's subject), and it keeps the fold cases free of a turn started
 * behind their assertions.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-steer-follow-ups.integration.spec.ts
 */
import { EventEmitter2 } from '@nestjs/event-emitter';
import { MembershipService } from '../../../src/permissions/membership.service';
import { Prisma, type PrismaClient } from '../../../src/generated/prisma/client';
import type { NathApplication } from '@nathapp/nestjs-app';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { PrismaThreadIngestRepository } from '../../../src/fleet/threads/ingest/prisma-thread-ingest.repository';
import { THREAD_WAITING_CHECK } from '../../../src/fleet/threads/thread-waiting-check.event';
import { ThreadsService } from '../../../src/fleet/threads/threads.service';
import { grantRole, revokeProjectRoles } from '../../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { bootHttpApp } from '../../helpers/http-app';
import { FLEET_CAPS, insertRunner, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { seedThreadJobFor } from '../../helpers/thread-fixtures';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 120_000;
const ENV = ['FLEET_ARTIFACT_DIR', 'FLEET_THREADS_ENABLED'] as const;

/** A thread-capable, image-capable, steer-capable runner: native `m1`, ACP `claude`, protocol v4. */
const THREAD_CAPS: RunnerCapabilities = {
  ...FLEET_CAPS, threadWrite: true, projectThreads: true, workspaceThreads: true, threadModes: true,
  threadBackends: { native: ['m1'], acp: ['claude'] }, threadImages: true, threadSteer: true,
};

interface StoredMessage { id: string; status: string; batchLeadId: string | null; turnId: string | null; errorReason: string | null }

describeIntegration('thread steer follow-ups (PG, US-010)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runnerId: string;
  let seq = 0;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), prisma);
    app.get<IFleetConfig>(FLEET_CFG, { strict: false }).threadsEnabled = true;
    // The waiting check's listener starts a turn through the same service this suite calls; leaving it registered would
    // start a turn behind a fold assertion (AC-11's rejected steer asks for a check).
    for (const emitter of new Set(app.get(EventEmitter2, { each: true }))) emitter.removeAllListeners(THREAD_WAITING_CHECK);
    ({ id: runnerId } = await insertRunner(prisma, { capabilities: THREAD_CAPS, protocolVersion: 4 }));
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

  // A paused policy is a fleet-wide gate; none of these cases intends one.
  beforeEach(async () => {
    await prisma.budgetPolicy.deleteMany();
  });

  /** The waiting start the listener runs, as the system component whose key it writes under. */
  const startWaiting = (threadId: string): Promise<void> =>
    withTestActor({ type: 'SYSTEM', id: 'thread-waiting' }, () => app.get(ThreadsService, { strict: false }).startWaitingTurn(threadId));

  const newThread = async (over: Partial<Prisma.ChatThreadUncheckedCreateInput> = {}): Promise<string> => {
    const feature = `steer-follow-up-${++seq}`;
    return (await prisma.chatThread.create({ data: {
      projectId: world.projectId, kind: 'REPO', repoId: world.repoId, baseRef: 'trunk',
      feature, specPath: `.nax/features/${feature}/spec.md`, title: `Steer ${feature}`,
      createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' }, skills: [], runnerId,
      ...over,
    } })).id;
  };

  /** One stored message of a thread; the states a batch and a steer verdict start from. */
  const message = async (threadId: string, over: Partial<Prisma.ChatMessageUncheckedCreateInput> = {}): Promise<string> =>
    (await prisma.chatMessage.create({ data: {
      threadId, seq: 100 + (++seq), role: 'user', status: 'waiting',
      authorUserId: world.ids.dev, authorType: 'USER', content: 'hold',
      ...over,
    } })).id;

  const stored = (id: string): Promise<StoredMessage> =>
    prisma.chatMessage.findUniqueOrThrow({ where: { id }, select: { id: true, status: true, batchLeadId: true, turnId: true, errorReason: true } });

  const threadJobs = (threadId: string) => prisma.fleetJob.count({ where: { threadId, command: 'THREAD' } });

  /** The stored author a batch is judged by: the principal the message rows name. */
  const dev = (): { type: 'USER'; id: string } => ({ type: 'USER', id: world.ids.dev });

  const invalidatePermissions = () => app.get(MembershipService).invalidatePermissions();

  /**
   * STEER-SEC-1 — the lead author's send key is re-checked before the batch is dispatched. AC-1/AC-2: a project thread
   * whose lead author lost `thread.message.send` in the project errors every message of the batch and starts no job.
   */
  describe('a waiting batch re-checks its lead author (STEER-SEC-1)', () => {
    it('AC-1: a lead author without thread.message.send errors every message of the batch with permissions', async () => {
      const threadId = await newThread();
      const lead = await message(threadId, { content: 'first' });
      const joined = await message(threadId, { content: 'second' });
      try {
        // The author is demoted after the message was stored: the developer binding is gone, so neither the any-row
        // key nor `thread.message.send.own` is held in the project.
        await revokeProjectRoles(prisma, dev(), world.projectId);
        await invalidatePermissions();

        await startWaiting(threadId);

        expect(await stored(lead)).toMatchObject({ status: 'errored', errorReason: 'permissions' });
        expect(await stored(joined)).toMatchObject({ status: 'errored', errorReason: 'permissions' });
      } finally {
        await grantRole(prisma, dev(), 'developer', world.projectId);
        await invalidatePermissions();
      }
    });

    it('AC-2: that refused batch creates no turn job', async () => {
      const threadId = await newThread();
      await message(threadId, { content: 'first' });
      await message(threadId, { content: 'second' });
      try {
        await revokeProjectRoles(prisma, dev(), world.projectId);
        await invalidatePermissions();

        await startWaiting(threadId);

        expect(await threadJobs(threadId)).toBe(0);
      } finally {
        await grantRole(prisma, dev(), 'developer', world.projectId);
        await invalidatePermissions();
      }
    });

    it('AC-3: a workspace lead author without thread.workspace.message.send errors the batch with permissions', async () => {
      const threadId = await newThread({ kind: 'WORKSPACE', repoId: null, baseRef: null, feature: null, specPath: null, createdById: world.ids.dev });
      const lead = await message(threadId, { content: 'first' });
      const joined = await message(threadId, { content: 'second' });
      // Two grants carry the workspace send key: the global `member` baseline, and the developer's `thread.*.own` in
      // the project (which expands over the ownable workspace keys too). A demoted author holds neither.
      const baseline = await prisma.roleBinding.findFirstOrThrow({
        where: { principalType: 'USER', principalId: world.ids.dev, projectId: null, role: { key: 'member' } }, select: { id: true },
      });
      try {
        await prisma.roleBinding.delete({ where: { id: baseline.id } });
        await revokeProjectRoles(prisma, dev(), world.projectId);
        await invalidatePermissions();

        await startWaiting(threadId);

        expect(await stored(lead)).toMatchObject({ status: 'errored', errorReason: 'permissions' });
        expect(await stored(joined)).toMatchObject({ status: 'errored', errorReason: 'permissions' });
        expect(await threadJobs(threadId)).toBe(0);
      } finally {
        await grantRole(prisma, dev(), 'member', null);
        await grantRole(prisma, dev(), 'developer', world.projectId);
        await invalidatePermissions();
      }
    });

    it('AC-4: a workspace lead author who is not the thread creator errors the batch with permissions', async () => {
      // The creator is `dev`; the message was authored by the owner, who holds the workspace key in every project.
      const threadId = await newThread({ kind: 'WORKSPACE', repoId: null, baseRef: null, feature: null, specPath: null, createdById: world.ids.dev });
      const lead = await message(threadId, { content: 'first', authorUserId: world.ids.root });
      const joined = await message(threadId, { content: 'second', authorUserId: world.ids.root });

      await startWaiting(threadId);

      expect(await stored(lead)).toMatchObject({ status: 'errored', errorReason: 'permissions' });
      expect(await stored(joined)).toMatchObject({ status: 'errored', errorReason: 'permissions' });
      expect(await threadJobs(threadId)).toBe(0);
    });

    it('AC-5: a lead author who holds the key starts the turn job', async () => {
      const threadId = await newThread();
      const lead = await message(threadId, { content: 'first' });

      await startWaiting(threadId);

      expect(await threadJobs(threadId)).toBe(1);
      const job = await prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' }, select: { id: true, requestedById: true, requestedByType: true } });
      // The turn runs as the batch's author, never as the system component that started it.
      expect(job).toMatchObject({ requestedById: world.ids.dev, requestedByType: 'USER' });
      expect(await prisma.fleetThreadTurn.findUniqueOrThrow({ where: { jobId: job.id }, select: { action: true, initialMessageId: true } }))
        .toEqual({ action: 'SESSION', initialMessageId: lead });
      expect(await stored(lead)).toMatchObject({ status: 'pending', batchLeadId: null });
    });
  });

  /**
   * STEER-BUG-6 / STEER-BUG-3 — the late verdict. Rows are seeded straight into PG: what a send and a batch start write
   * is those stories' subject, and the fold is this one's.
   */
  describe('a late steer verdict is folded (STEER-BUG-6, STEER-BUG-3)', () => {
    let iteration = 0;

    /** A thread with a live RUNNING THREAD job at lease epoch 1, owned by `dev`. */
    const threadWithJob = (): Promise<{ threadId: string; jobId: string }> =>
      seedThreadJobFor(prisma, world, { runnerId, apiKey: 'unused' }, { feature: `steer-verdict-${++iteration}` })
        .then(({ threadId, jobId }) => ({ threadId, jobId }));

    /** Folds one `steer_result` line through the real ingest repository, as the ingestor's worker does. */
    const foldSteer = async (jobId: string, messageId: string, applied: boolean): Promise<void> => {
      const repo = app.get(PrismaThreadIngestRepository, { strict: false });
      const { offset } = await repo.readCursor(jobId, 1);
      await withTestActor({ type: 'SYSTEM', id: 'thread' }, () => repo.fold({
        jobId, leaseEpoch: 1, badLines: 0, endOffset: offset + 10,
        lines: [{ line: { type: 'steer_result', messageId, applied }, endOffset: offset + 10 }],
      }));
    };

    it('AC-6: an applied true verdict on a waiting message with no batch sets it steered', async () => {
      const { threadId, jobId } = await threadWithJob();
      const waiting = await message(threadId, { seq: 1, content: 'the turn took this' });

      await foldSteer(jobId, waiting, true);

      expect(await stored(waiting)).toMatchObject({ status: 'steered', batchLeadId: null });
    });

    it('AC-7/AC-8: an applied true verdict on a waiting batch lead hands the lead to the lower-seq joined message', async () => {
      const { threadId, jobId } = await threadWithJob();
      const lead = await message(threadId, { seq: 1, content: 'lead' });
      const lower = await message(threadId, { seq: 2, content: 'joined first', batchLeadId: lead });
      const higher = await message(threadId, { seq: 3, content: 'joined second', batchLeadId: lead });

      await foldSteer(jobId, lead, true);

      // AC-7: the lead the turn took is complete, not waiting for a turn that would repeat it.
      expect(await stored(lead)).toMatchObject({ status: 'steered' });
      // AC-8: the batch is not left pointing at a turn nobody will start — the lower-seq message leads the rest.
      expect(await stored(lower)).toMatchObject({ batchLeadId: null });
      expect(await stored(higher)).toMatchObject({ batchLeadId: lower });
    });

    it('AC-9: an applied true verdict on a joined waiting message sets it steered with batchLeadId null', async () => {
      const { threadId, jobId } = await threadWithJob();
      const lead = await message(threadId, { seq: 1, content: 'lead' });
      const joined = await message(threadId, { seq: 2, content: 'joined', batchLeadId: lead });

      await foldSteer(jobId, joined, true);

      expect(await stored(joined)).toMatchObject({ status: 'steered', batchLeadId: null });
      // The batch's lead is untouched: only the message the verdict names changes.
      expect(await stored(lead)).toMatchObject({ status: 'waiting', batchLeadId: null });
    });

    it('AC-10: an applied true verdict on a steering message takes the turnId of the highest-seq assistant message', async () => {
      const { threadId, jobId } = await threadWithJob();
      const steering = await message(threadId, { seq: 1, content: 'steer', status: 'steering' });
      await message(threadId, { seq: 2, role: 'assistant', status: 'complete', content: 'first turn', jobId, turnId: 'turn-first', authorUserId: null });
      await message(threadId, { seq: 3, role: 'assistant', status: 'streaming', content: 'second turn', jobId, turnId: 'turn-last', authorUserId: null });

      await foldSteer(jobId, steering, true);

      expect(await stored(steering)).toMatchObject({ status: 'steered', turnId: 'turn-last' });
    });

    it('AC-11: an applied false verdict leaves turnId unchanged', async () => {
      const { threadId, jobId } = await threadWithJob();
      const steering = await message(threadId, { seq: 1, content: 'steer', status: 'steering', turnId: 'turn-own' });
      await message(threadId, { seq: 2, role: 'assistant', status: 'streaming', content: 'turn', jobId, turnId: 'turn-last', authorUserId: null });

      await foldSteer(jobId, steering, false);

      // The turn did not take it, so it never relabels the message and the message waits for the next turn.
      expect(await stored(steering)).toMatchObject({ status: 'waiting', turnId: 'turn-own' });
    });
  });
});
