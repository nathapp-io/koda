import { canRunDbTests } from '../../helpers/test-environment';
/**
 * Fleet #425 US-002 — the dashboard dry-run judges a queued THREAD job (PG).
 *
 * A queued THREAD job whose turn no runner can host is reported as `job_unplaceable` with the reason each
 * runner gave, so the thread page can explain why the turn waits.
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/dashboard-thread-unplaceable.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FleetHttpWorld, insertRunner, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { PrismaDashboardRepository } from '../../../src/fleet/dashboard/prisma-dashboard.repository';
import { PrismaFleetJobRepository } from '../../../src/fleet/jobs/prisma-fleet-job.repository';
import { placementThreadOf } from '../../../src/fleet/jobs/placement-rules';
import { FLEET_CFG, IFleetConfig } from '../../../src/config/fleet.config';
import { expectGuardActive, fixtureDb } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface Item {
  key: string;
  kind: string;
  severity: string;
  subjectId: string;
  verdict?: string;
  reasons?: Array<{ runnerName: string; reason: string }>;
}
interface Snapshot {
  attention: Item[];
}

describeIntegration('fleet dashboard explains a queued THREAD job (PG, US-002)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let repo: PrismaDashboardRepository;
  let world: FleetHttpWorld;
  let runnerId: string;
  let jobId: string;
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

  const cfg = () => app.get<IFleetConfig>(FLEET_CFG, { strict: false });

  const admin = async () => data<Snapshot>(await request(server).get('/api/fleet/dashboard')
    .set('Authorization', `Bearer ${world.tokens.root}`).expect(200));

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    repo = app.get(PrismaDashboardRepository);
    // The thread kill switch is on: the turn waits for a runner, it is not switched off.
    cfg().threadsEnabled = true;
    // A protocol-4 runner that offers no thread backend at all, so the turn's backend is unhostable.
    runnerId = (await insertRunner(prisma, { name: 'thread-box', protocolVersion: 4, threadCapacity: 3 })).id;
    const thread = await prisma.chatThread.create({ data: {
      projectId: world.projectId, repoId: world.repoId, kind: 'REPO', feature: 'thread-turn', title: 'A thread',
      createdById: world.ids.root, backend: { kind: 'native', model: 'm1' }, skills: [],
    } });
    const job = await prisma.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'main', command: 'THREAD', feature: 'thread-turn', profiles: [],
      maxCostUsd: new Prisma.Decimal(2), selectorLabels: [], requestedById: world.ids.root, state: 'QUEUED',
      queuedAt: minutesAgo(5), threadId: thread.id,
    } });
    jobId = job.id;
    await prisma.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId: thread.id, action: 'SESSION', instructions: '', backend: { kind: 'native', model: 'm1' },
      skills: [], resume: false, mode: 'read',
    } });
  }, 30_000);

  afterAll(async () => {
    await app?.close();
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-12: a queued THREAD job no runner can host is reported as job_unplaceable', async () => {
    const snapshot = await admin();
    const item = snapshot.attention.find((a) => a.key === `job_unplaceable:${jobId}`);
    expect(item).toMatchObject({ kind: 'job_unplaceable', severity: 'warning', subjectId: jobId });
    expect(item?.reasons).toEqual([{ runnerName: 'thread-box', reason: 'thread_backend' }]);
  });

  it('AC-13: findRunners answers each runner\'s protocol version and thread capacity', async () => {
    const runners = await repo.findRunners();
    expect(runners.find((r) => r.id === runnerId)).toMatchObject({ name: 'thread-box', protocolVersion: 4, threadCapacity: 3 });
  });

  it('AC-14: findQueuedWindow answers the THREAD row\'s turn (backend, action, mode and thread kind)', async () => {
    const window = await repo.findQueuedWindow(50);
    const row = window.find((j) => j.id === jobId);
    expect(row?.command).toBe('THREAD');
    expect(row?.threadTurn).toEqual({
      backend: { kind: 'native', model: 'm1' }, action: 'SESSION', kind: 'REPO', mode: 'read', images: false, worktreeCount: 0,
    });
  });

  let turns = 0;
  /** A queued THREAD job of its own thread, with the turn started by `initialMessageId`. */
  const queueTurn = async (kind: 'REPO' | 'PROJECT', over: Partial<Prisma.FleetThreadTurnUncheckedCreateInput> = {}) => {
    // One active job per repository and feature.
    const feature = `turn-${++turns}`;
    const thread = await prisma.chatThread.create({ data: {
      projectId: world.projectId, ...(kind === 'REPO' ? { repoId: world.repoId, feature } : {}), kind, title: 'T',
      createdById: world.ids.root, backend: { kind: 'native', model: 'm1' }, skills: [],
    } });
    const job = await prisma.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'main', command: 'THREAD', feature, profiles: [],
      maxCostUsd: new Prisma.Decimal(2), selectorLabels: [], requestedById: world.ids.root, state: 'QUEUED',
      queuedAt: minutesAgo(5), threadId: thread.id,
    } });
    await prisma.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId: thread.id, action: 'SESSION', instructions: '', backend: { kind: 'native', model: 'm1' },
      skills: [], resume: false, mode: 'read', ...over,
    } });
    return { threadId: thread.id, jobId: job.id };
  };
  const message = (threadId: string, id: string, seq: number, batchLeadId: string | null = null) =>
    prisma.chatMessage.create({ data: { id, threadId, seq, role: 'user', content: 'hi', status: 'pending', batchLeadId } });
  const image = (threadId: string, messageId: string) => prisma.chatImage.create({ data: {
    uploaderId: world.ids.root, projectId: world.projectId, threadId, messageId, position: 0, mime: 'image/png', sizeBytes: 1,
    sha256: 'a'.repeat(64), storageKey: `k-${messageId}`,
  } });
  const turnOf = async (id: string) => (await repo.findQueuedWindow(50)).find((j) => j.id === id)?.threadTurn;
  /** The same facts from placement's own read, so a change to its batch or worktree filter fails here. */
  const placementFacts = async (id: string) => {
    const assign = await app.get(PrismaFleetJobRepository, { strict: false }).findThreadAssign(id);
    if (!assign) throw new Error(`no turn for ${id}`);
    const { images, worktreeCount } = placementThreadOf(assign, true);
    return { images: images === true, worktreeCount: worktreeCount ?? 0 };
  };
  const removeThreads = (...ids: string[]) => prisma.fleetJob.deleteMany({ where: { threadId: { in: ids } } })
    .then(() => prisma.chatThread.deleteMany({ where: { id: { in: ids } } }));

  it('#746: findQueuedWindow says a turn carries images when any message of its batch does', async () => {
    const onLead = await queueTurn('REPO', { initialMessageId: 'lead-1' });
    await message(onLead.threadId, 'lead-1', 1);
    await image(onLead.threadId, 'lead-1');
    const onJoined = await queueTurn('REPO', { initialMessageId: 'lead-2' });
    await message(onJoined.threadId, 'lead-2', 1);
    await message(onJoined.threadId, 'joined-2', 2, 'lead-2');
    await image(onJoined.threadId, 'joined-2');
    // The image belongs to another message of the thread, not to the batch this turn starts with.
    const elsewhere = await queueTurn('REPO', { initialMessageId: 'lead-3' });
    await message(elsewhere.threadId, 'lead-3', 1);
    await message(elsewhere.threadId, 'other-3', 2);
    await image(elsewhere.threadId, 'other-3');
    try {
      expect(await turnOf(onLead.jobId)).toMatchObject({ images: true });
      expect(await turnOf(onJoined.jobId)).toMatchObject({ images: true });
      expect(await turnOf(elsewhere.jobId)).toMatchObject({ images: false });
      expect(await turnOf(jobId)).toMatchObject({ images: false });
      for (const turn of [onLead, onJoined, elsewhere]) expect(await turnOf(turn.jobId)).toMatchObject(await placementFacts(turn.jobId));
    } finally {
      await removeThreads(onLead.threadId, onJoined.threadId, elsewhere.threadId);
    }
  });

  it('#746: findQueuedWindow counts the open worktrees of a PROJECT turn and leaves out removed ones', async () => {
    const turn = await queueTurn('PROJECT');
    const worktree = await prisma.threadWorktree.create({ data: {
      threadId: turn.threadId, repoId: world.repoId, feature: 'wt', baseRef: 'main', specPath: '.nax/features/wt/spec.md',
    } });
    try {
      expect(await turnOf(turn.jobId)).toMatchObject({ kind: 'PROJECT', worktreeCount: 1 });
      expect(await turnOf(turn.jobId)).toMatchObject(await placementFacts(turn.jobId));
      await prisma.threadWorktree.update({ where: { id: worktree.id }, data: { removedAt: new Date(), removedReason: 'idle' } });
      expect(await turnOf(turn.jobId)).toMatchObject({ kind: 'PROJECT', worktreeCount: 0 });
      expect(await turnOf(turn.jobId)).toMatchObject(await placementFacts(turn.jobId));
    } finally {
      await removeThreads(turn.threadId);
    }
  });
});
