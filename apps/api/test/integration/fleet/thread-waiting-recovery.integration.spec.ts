import { canRunDbTests } from '../../helpers/test-environment';
/**
 * pre-release-fixes US-001 — a waiting send asks for its check, and a refused dispatch errors its batch (PG).
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-waiting-recovery.integration.spec.ts
 */
import request from 'supertest';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, type PrismaClient } from '../../../src/generated/prisma/client';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { ConflictAppException } from '../../../src/common/exceptions/conflict-app.exception';
import { FLEET_JOB_REPOSITORY, type IFleetJobRepository } from '../../../src/fleet/jobs/domain/fleet-job.domain';
import { ThreadsService } from '../../../src/fleet/threads/threads.service';
import { THREAD_WAITING_CHECK } from '../../../src/fleet/threads/thread-waiting-check.event';
import { grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { bootHttpApp } from '../../helpers/http-app';
import { FLEET_CAPS, insertRunner, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const TIMEOUT = 120_000;
const WITHIN = { timeout: 5000 };

describeIntegration('thread waiting recovery (PG, pre-release-fixes US-001)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runnerId: string;
  let jobs: IFleetJobRepository;
  let emitters: EventEmitter2[];
  let threadsService: ThreadsService;
  let previousThreadsEnabled: boolean;
  let config: IFleetConfig;
  let seq = 0;

  // A native thread backend, project and workspace threads, no threadSteer.
  const THREAD_CAPS: RunnerCapabilities = {
    ...FLEET_CAPS, threadWrite: true, projectThreads: true, workspaceThreads: true, threadModes: true,
    threadBackends: { native: ['m1'], acp: [] },
  };

  const auth = () => ({ Authorization: `Bearer ${world.tokens.dev}` });
  const server = () => app.getHttpServer();

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), prisma);
    config = app.get<IFleetConfig>(FLEET_CFG, { strict: false });
    previousThreadsEnabled = config.threadsEnabled;
    config.threadsEnabled = true;
    jobs = app.get<IFleetJobRepository>(FLEET_JOB_REPOSITORY, { strict: false });
    threadsService = app.get(ThreadsService, { strict: false });
    emitters = [...new Set(app.get(EventEmitter2, { each: true }))];
    ({ id: runnerId } = await insertRunner(prisma, { capabilities: THREAD_CAPS, protocolVersion: 4 }));
  }, TIMEOUT);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (config) config.threadsEnabled = previousThreadsEnabled;
    await app?.close();
  });

  const newThread = async (over: Partial<Prisma.ChatThreadUncheckedCreateInput> = {}): Promise<string> => {
    const feature = `recovery-${++seq}`;
    return (await prisma.chatThread.create({ data: {
      projectId: world.projectId, kind: 'REPO', repoId: world.repoId, baseRef: 'trunk',
      feature, specPath: `.nax/features/${feature}/spec.md`, title: feature,
      createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' }, skills: [],
      runnerId, ...over,
    } })).id;
  };

  const message = async (threadId: string, over: { content?: string; status?: string; role?: string } = {}): Promise<string> =>
    (await prisma.chatMessage.create({ data: {
      threadId, seq: 100 + (++seq), role: over.role ?? 'user', status: over.status ?? 'waiting',
      authorUserId: world.ids.dev, authorType: 'USER', content: over.content ?? 'wait',
    } })).id;

  const stored = (id: string) =>
    prisma.chatMessage.findUniqueOrThrow({ where: { id }, select: { id: true, status: true, batchLeadId: true, errorReason: true } });

  /** A RUNNING THREAD job with a live session started by the creator. */
  const liveJob = async (threadId: string): Promise<string> => {
    const job = await prisma.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${threadId}`,
      profiles: [], selectorLabels: [], maxCostUsd: new Prisma.Decimal(5),
      requestedById: world.ids.dev, requestedByType: 'USER',
      state: 'RUNNING', runnerId, leaseEpoch: 1, firstStartedAt: new Date(), threadId,
    } });
    await prisma.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId, action: 'SESSION', instructions: 'go',
      backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
    } });
    await prisma.chatThread.update({ where: { id: threadId }, data: { session: { jobId: job.id, state: 'live', resumed: false, contextReset: false, reason: null, at: new Date().toISOString() } } });
    return job.id;
  };

  const inputs = (jobId: string) => prisma.fleetCommand.findMany({ where: { jobId, type: 'THREAD_INPUT' } });

  const sendProject = (threadId: string, text: string, slug = 'web') => request(server())
    .post(`/api/projects/${slug}/threads/${threadId}/messages`).set(auth()).send({ text, clientMessageId: `c-${++seq}` });

  describe('a waiting send asks for its check', () => {
    it('AC-1/AC-2/AC-3: the idle live session takes M1 and the new message as one THREAD_INPUT', async () => {
      const threadId = await newThread();
      const jobId = await liveJob(threadId);
      const m1 = await message(threadId, { content: 'first' });

      const res = await sendProject(threadId, 'second');
      expect(res.status).toBe(201);
      const body = (res.body.data ?? res.body) as { message?: { id: string }; id?: string };
      const newId = body.message?.id ?? body.id ?? '';
      expect(newId).not.toBe('');

      await vi.waitFor(async () => {
        await expect(stored(m1)).resolves.toMatchObject({ status: 'pending', batchLeadId: null });
      }, WITHIN);
      await vi.waitFor(async () => {
        await expect(stored(newId)).resolves.toMatchObject({ status: 'pending', batchLeadId: m1 });
      }, WITHIN);
      await vi.waitFor(async () => {
        const commands = await inputs(jobId);
        expect(commands).toHaveLength(1);
        expect(commands[0]?.payload).toMatchObject({ messageId: m1, text: 'first\n\nsecond' });
      }, WITHIN);
    });

    it('AC-4: a workspace thread in the same setup takes M1 as one THREAD_INPUT', async () => {
      const threadId = await newThread({ kind: 'WORKSPACE', repoId: null, baseRef: null, feature: null, specPath: null });
      const jobId = await liveJob(threadId);
      const m1 = await message(threadId, { content: 'first' });

      await request(server()).post(`/api/threads/${threadId}/messages`).set(auth()).send({ text: 'second', clientMessageId: `c-${++seq}` }).expect(201);

      await vi.waitFor(async () => {
        const commands = await inputs(jobId);
        expect(commands).toHaveLength(1);
        expect(commands[0]?.payload).toMatchObject({ messageId: m1 });
      }, WITHIN);
    });

    it('AC-5: a send during a streaming message (no threadSteer) stays waiting', async () => {
      const threadId = await newThread();
      await liveJob(threadId);
      await message(threadId, { status: 'streaming', role: 'assistant', content: 'answering' });

      const res = await sendProject(threadId, 'later');
      expect(res.status).toBe(201);
      // AC-5: still waiting five seconds after the request answers.
      await new Promise((resolve) => setTimeout(resolve, 5000));

      const rows = await prisma.chatMessage.findMany({ where: { threadId, role: 'user' } });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe('waiting');
    });
  });

  describe('a refused dispatch errors its batch', () => {
    let noRepoProject: { id: string; slug: string };
    let noRepoThread: string;
    let first: string;
    let second: string;

    const emit = async (threadId: string): Promise<void> => {
      // The real listener runs under its own system writer context.
      for (const emitter of emitters) await emitter.emitAsync(THREAD_WAITING_CHECK, { threadId });
    };

    beforeEach(async () => {
      const slug = `norepo${++seq}`;
      const project = await prisma.project.create({ data: { name: slug, slug, key: `NR${seq}` } });
      await grantRole(prisma, { type: 'USER', id: world.ids.dev }, 'developer', project.id);
      noRepoProject = { id: project.id, slug };
      noRepoThread = (await prisma.chatThread.create({ data: {
        projectId: project.id, kind: 'PROJECT', title: 'no anchor', createdById: world.ids.dev,
        backend: { kind: 'native', model: 'm1' }, skills: [], runnerId,
      } })).id;
      first = await message(noRepoThread, { content: 'one' });
      second = await message(noRepoThread, { content: 'two' });
      await emit(noRepoThread);
    });

    it('AC-6: both messages are errored with threads.noFleetRepo', async () => {
      await expect(stored(first)).resolves.toMatchObject({ status: 'errored', errorReason: 'threads.noFleetRepo' });
      await expect(stored(second)).resolves.toMatchObject({ status: 'errored', errorReason: 'threads.noFleetRepo' });
    });

    it('AC-7: no FleetJob row exists for the thread', async () => {
      expect(await prisma.fleetJob.count({ where: { threadId: noRepoThread } })).toBe(0);
    });

    it('AC-8: a send after a fleet repo is restored is not stored waiting', async () => {
      await prisma.fleetRepo.create({ data: {
        projectId: noRepoProject.id, provider: 'github', owner: 'acme', name: `restored${seq}`, defaultBranch: 'trunk',
        githubInstallationId: BigInt(77), createdById: world.ids.root,
      } });
      const res = await sendProject(noRepoThread, 'again', noRepoProject.slug);
      expect(res.status).toBe(201);
      const rows = await prisma.chatMessage.findMany({ where: { threadId: noRepoThread, content: 'again' } });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).not.toBe('waiting');
    });

    it('AC-9/AC-10: a plain Error from createJob propagates and the message stays waiting', async () => {
      const threadId = await newThread();
      const only = await message(threadId, { content: 'keep' });
      vi.spyOn(jobs, 'createJob').mockRejectedValue(new Error('boom'));

      await expect(withTestActor({ type: 'SYSTEM', id: 'schedule' }, () => threadsService.startWaitingTurn(threadId))).rejects.toThrow('boom');

      await expect(stored(only)).resolves.toMatchObject({ status: 'waiting' });
    });

    it('AC-15: an AppException from the dispatch rolls its writes back and errors the batch', async () => {
      const threadId = await newThread();
      const only = await message(threadId, { content: 'refuse me' });
      const original = jobs.createJob.bind(jobs);
      vi.spyOn(jobs, 'createJob').mockImplementation(async (...args: Parameters<typeof original>) => {
        await original(...args);
        throw new ConflictAppException({}, 'threads.backendUnavailable');
      });

      await withTestActor({ type: 'SYSTEM', id: 'schedule' }, () => threadsService.startWaitingTurn(threadId));

      expect(await prisma.fleetJob.count({ where: { threadId } })).toBe(0);
      await expect(stored(only)).resolves.toMatchObject({ status: 'errored', errorReason: 'threads.backendUnavailable' });
    });
  });
});
