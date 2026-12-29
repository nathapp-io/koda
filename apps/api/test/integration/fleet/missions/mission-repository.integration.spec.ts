import { Test, type TestingModule } from '@nestjs/testing';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { PrismaModule, PrismaService } from '@nathapp/nestjs-prisma';
import { ConflictAppException } from '../../../../src/common/exceptions/conflict-app.exception';
import { PrismaClient } from '../../../../src/generated/prisma/client';
import { createPgAdapter } from '../../../../src/prisma/pg-adapter';
import { PrismaMissionRepository } from '../../../../src/fleet/missions/prisma-mission.repository';
import type { CreateMission, MissionRecord } from '../../../../src/fleet/missions/domain/mission.domain';
import { seedFleetBase } from '../../../helpers/fleet-fixtures';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeDb = canRunDbTests() ? describe : describe.skip;

describeDb('PrismaMissionRepository', () => {
  let module: TestingModule;
  let prisma: PrismaClient;
  let repo: PrismaMissionRepository;

  beforeAll(async () => {
    await resetDb();
    module = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({
        client: PrismaClient,
        transaction: true,
        clientOptions: { adapter: createPgAdapter(process.env.DATABASE_URL) },
      })],
      providers: [PrismaMissionRepository],
    }).compile();
    await module.init();
    prisma = module.get<PrismaService<PrismaClient>>(PrismaService).client;
    repo = module.get(PrismaMissionRepository);
  }, 60_000);
  afterAll(async () => { await module?.close(); });

  /** A repository of its own for each test: a repository holds one live mission. */
  async function input(overrides: Partial<CreateMission> = {}): Promise<CreateMission> {
    const { projectId, repoId, adminId } = await seedFleetBase(prisma);
    return {
      projectId, repoId, name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md', model: 'provider/model',
      reviewModel: 'provider/reviewer', mergeAllowed: false,
      costCapUsd: '4.25', maxPhases: 50, phaseTimeoutSec: 3600, protectedPaths: ['.github/**'],
      createdByType: 'USER', createdById: adminId, ...overrides,
    };
  }
  const newMission = async (): Promise<MissionRecord> => repo.create(await input());

  async function phaseOf(missionId: string, number = 1) {
    const phase = await repo.claimPhase(missionId, number, 1);
    if (!phase) throw new Error('phase not claimed');
    return phase;
  }

  it('creates a pending mission with what the caller passed', async () => {
    const data = await input();
    const mission = await repo.create(data);
    expect(mission).toMatchObject({
      ...data, costCapUsd: '4.2500', spentUsd: '0.0000', state: 'PENDING',
      stopReason: null, stopDetail: null, approvalRequestId: null,
    });
    expect(await repo.findById(mission.id)).toEqual(mission);
    expect(await repo.findById('missing')).toBeNull();
  });

  it('two concurrent creates for one repository leave one live mission', async () => {
    const data = await input();
    const results = await Promise.allSettled([repo.create(data), repo.create({ ...data, name: 'other', branch: 'mission/other' })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [loser] = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(loser.reason).toBeInstanceOf(ConflictAppException);
    expect(loser.reason.prefix).toBe('fleet.missions.liveExists');
    expect(await prisma.fleetMission.count({ where: { repoId: data.repoId } })).toBe(1);
  });

  it.each(['PENDING', 'RUNNING', 'PAUSED'])('a %s mission holds the repository', async (state) => {
    const data = await input();
    const mission = await repo.create(data);
    await prisma.fleetMission.update({ where: { id: mission.id }, data: { state } });
    await expect(repo.create({ ...data, name: 'other' })).rejects.toMatchObject({ prefix: 'fleet.missions.liveExists' });
  });

  it('a stopped mission allows a new one', async () => {
    const data = await input();
    const first = await repo.create(data);
    await repo.setState(first.id, ['PENDING'], 'STOPPED', { reason: 'stopped_by_person' });
    await expect(repo.create({ ...data, name: 'second' })).resolves.toMatchObject({ name: 'second', state: 'PENDING' });
  });

  it('the same name cannot be used twice in a repository', async () => {
    const data = await input();
    const first = await repo.create(data);
    await repo.setState(first.id, ['PENDING'], 'STOPPED', { reason: 'stopped_by_person' });
    await expect(repo.create(data)).rejects.toMatchObject({ prefix: 'fleet.missions.nameTaken' });
  });

  it('claimPhase twice for one number and attempt creates one row', async () => {
    const mission = await newMission();
    const results = await Promise.all([repo.claimPhase(mission.id, 1, 1), repo.claimPhase(mission.id, 1, 1)]);
    expect(results.filter((phase) => phase !== null)).toHaveLength(1);
    expect(await repo.claimPhase(mission.id, 1, 1)).toBeNull();
    expect(await repo.phases(mission.id)).toEqual([{
      id: expect.any(String), missionId: mission.id, number: 1, attempt: 1, jobId: null, outcome: null,
      status: null, summary: null, unverified: [], progressed: false, headSha: null, givenItemIds: [],
    }]);
  });

  it('orders phases by number, then attempt', async () => {
    const mission = await newMission();
    for (const [number, attempt] of [[2, 1], [1, 2], [1, 1]]) await repo.claimPhase(mission.id, number, attempt);
    expect((await repo.phases(mission.id)).map((p) => [p.number, p.attempt])).toEqual([[1, 1], [1, 2], [2, 1]]);
  });

  it('records the job and the result of a phase', async () => {
    const mission = await newMission();
    const phase = await phaseOf(mission.id);
    const job = await prisma.fleetJob.create({ data: {
      projectId: mission.projectId, repoId: mission.repoId, ref: 'main', command: 'RUN', feature: 'demo',
      maxCostUsd: '1', profiles: [], selectorLabels: [], requestedById: mission.createdById,
    } });
    await repo.setPhaseJob(phase.id, job.id);
    const result = {
      outcome: 'green' as const, status: 'done' as const, summary: 'built', unverified: ['the live call'],
      progressed: true, headSha: 'abc123',
    };
    await repo.finishPhase(phase.id, result);
    expect(await repo.phases(mission.id)).toEqual([{ ...phase, jobId: job.id, ...result }]);
  });

  it('stores what was spent', async () => {
    const mission = await newMission();
    await repo.setSpent(mission.id, '1.5');
    expect((await repo.findById(mission.id))?.spentUsd).toBe('1.5000');
  });

  it('keeps the plan text off the record and answers it by mission id', async () => {
    const mission = await repo.create(await input({
      planThreadId: 'thread-1', planThreadVersion: 2, planSha256: 'b'.repeat(64), planText: '# the plan',
    }));

    expect(mission).toMatchObject({
      planThreadId: 'thread-1', planThreadVersion: 2, planSha256: 'b'.repeat(64), planBaseSha: null, branchReadyAt: null,
    });
    expect(mission).not.toHaveProperty('planText');
    expect(await repo.planText(mission.id)).toBe('# the plan');
    expect(await repo.planText((await newMission()).id)).toBeNull();
    expect(await repo.planText('missing')).toBeNull();
  });

  it('stores the plan base once and answers the stored one', async () => {
    const mission = await newMission();
    expect(mission.planBaseSha).toBeNull();

    expect(await repo.setPlanBase(mission.id, 'a'.repeat(40))).toBe('a'.repeat(40));
    expect(await repo.setPlanBase(mission.id, 'b'.repeat(40))).toBe('a'.repeat(40));

    expect((await repo.findById(mission.id))?.planBaseSha).toBe('a'.repeat(40));
  });

  it('marks the branch of a running mission ready once, and of no other mission', async () => {
    const mission = await newMission();
    const at = new Date(2_000);

    expect(await repo.markBranchReady(mission.id, at)).toBe(false);
    expect(await repo.setState(mission.id, ['PENDING'], 'RUNNING')).toBe(true);
    expect(await repo.markBranchReady(mission.id, at)).toBe(true);
    expect(await repo.markBranchReady(mission.id, new Date(3_000))).toBe(false);

    expect((await repo.findById(mission.id))?.branchReadyAt).toEqual(at);
  });

  it('changes the state only from a listed state, and stores the stop', async () => {
    const mission = await newMission();
    expect(await repo.setState(mission.id, ['RUNNING'], 'PAUSED')).toBe(false);
    expect((await repo.findById(mission.id))?.state).toBe('PENDING');
    expect(await repo.setState(mission.id, ['PENDING', 'RUNNING'], 'STOPPED', { reason: 'budget', detail: 'cap reached' })).toBe(true);
    expect(await repo.findById(mission.id)).toMatchObject({ state: 'STOPPED', stopReason: 'budget', stopDetail: 'cap reached' });
  });

  it('a second locker of a mission waits for the first', async () => {
    const mission = await newMission();
    const tx = module.get<ITransactionManager>(TRANSACTION_MANAGER);
    const order: string[] = [];
    let release: () => void = () => undefined;
    let locked: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const firstLocked = new Promise<void>((resolve) => { locked = resolve; });
    const first = tx.run(async () => {
      expect(await repo.lockById(mission.id)).toEqual(mission);
      expect(await repo.lockById('missing')).toBeNull();
      locked();
      await held;
      order.push('first ends');
    });
    await firstLocked;
    const second = tx.run(async () => {
      await repo.lockById(mission.id);
      order.push('second locked');
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(order).toEqual([]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first ends', 'second locked']);
  });

  it('lists a paused or stopped mission while its open phase has something to judge', async () => {
    await prisma.fleetMission.deleteMany();
    const make = async (state: string, job: 'none' | 'unrecorded') => {
      const mission = await newMission();
      const phase = await phaseOf(mission.id);
      if (job === 'unrecorded') {
        await prisma.fleetJob.create({ data: {
          projectId: mission.projectId, repoId: mission.repoId, ref: 'main', command: 'PHASE', feature: 'mission-demo',
          maxCostUsd: '1', profiles: [], selectorLabels: [], requestedById: mission.createdById,
          missionId: mission.id, missionPhaseId: phase.id,
        } });
      }
      await prisma.fleetMission.update({ where: { id: mission.id }, data: { state } });
      return mission.id;
    };
    const paused = await make('PAUSED', 'unrecorded');
    await make('PAUSED', 'none');
    const stopped = await make('STOPPED', 'unrecorded');
    const jobless = await make('STOPPED', 'none');
    expect((await repo.listAdvanceable(10, null)).map((m) => m.id)).toEqual([paused, stopped, jobless].sort());
  });

  it('adds up what the jobs of a mission cost, in decimals', async () => {
    const mission = await newMission();
    for (const [index, spent] of ['0.1000', '0.2000'].entries()) {
      await prisma.fleetJob.create({ data: {
        projectId: mission.projectId, repoId: mission.repoId, ref: 'main', command: 'PHASE', feature: `mission-${index}`,
        maxCostUsd: '1', profiles: [], selectorLabels: [], requestedById: mission.createdById, missionId: mission.id,
        costSpentUsd: spent, costCarriedUsd: '0.0001',
      } });
    }
    expect(await repo.sumCost(mission.id)).toBe('0.3002');
    expect(await repo.sumCost('missing')).toBe('0.0000');
  });

  it('knows when a creator can no longer act', async () => {
    const { createdById } = await newMission();
    const user = { createdByType: 'USER' as const, createdById };
    expect(await repo.creatorAccess(user)).toEqual({ exists: true, disabled: false });
    const agent = await prisma.agent.create({ data: { name: 'm', slug: 'mission-creator', apiKeyHash: 'mission-creator-hash' } });
    const ref = { createdByType: 'AGENT' as const, createdById: agent.id };
    expect(await repo.creatorAccess(ref)).toEqual({ exists: true, disabled: false });
    for (const status of ['PAUSED', 'OFFLINE']) {
      await prisma.agent.update({ where: { id: agent.id }, data: { status } });
      expect(await repo.creatorAccess(ref)).toEqual({ exists: true, disabled: true });
    }
    await prisma.agent.update({ where: { id: agent.id }, data: { status: 'ACTIVE', deletedAt: new Date() } });
    expect(await repo.creatorAccess(ref)).toEqual({ exists: false, disabled: false });
    expect(await repo.creatorAccess({ ...ref, createdById: 'missing' })).toEqual({ exists: false, disabled: false });
  });

  it('renews the age of a claim', async () => {
    const mission = await newMission();
    const phase = await phaseOf(mission.id);
    const later = new Date(Date.now() + 600_000);
    await repo.renewClaim(phase.id, later);
    expect(await repo.phaseClaimedBefore(phase.id, later)).toBe(false);
    expect(await repo.phaseClaimedBefore(phase.id, new Date(later.getTime() + 1))).toBe(true);
  });

  it('finishes a phase once', async () => {
    const mission = await newMission();
    const phase = await phaseOf(mission.id);
    const result = { outcome: 'green' as const, status: null, summary: null, unverified: [], progressed: false, headSha: null };
    expect(await repo.finishPhase(phase.id, result)).toBe(true);
    expect(await repo.finishPhase(phase.id, { ...result, outcome: 'red' })).toBe(false);
    expect((await repo.phases(mission.id))[0].outcome).toBe('green');
  });

  it('lists the missions of one project, newest first', async () => {
    const data = await input();
    const first = await repo.create(data);
    await repo.setState(first.id, ['PENDING'], 'STOPPED', { reason: 'stopped_by_person' });
    const second = await repo.create({ ...data, name: 'second' });
    await newMission();
    const page = await repo.list(data.projectId, { current: 1, size: 10 });
    expect(page.total).toBe(2);
    expect(page.records.map((mission) => mission.id)).toEqual([second.id, first.id]);
  });

  it('lists only the missions started from one thread', async () => {
    const data = await input();
    const fromThread = await repo.create({
      ...data, planThreadId: 'thread-1', planThreadVersion: 1, planSha256: 'c'.repeat(64), planText: '# the plan',
    });
    await repo.setState(fromThread.id, ['PENDING'], 'STOPPED', { reason: 'stopped_by_person' });
    const fromFile = await repo.create({ ...data, name: 'second' });

    expect((await repo.list(data.projectId, { current: 1, size: 10 }, { threadId: 'thread-1' })).records.map((m) => m.id))
      .toEqual([fromThread.id]);
    expect((await repo.list(data.projectId, { current: 1, size: 10 })).records.map((m) => m.id))
      .toEqual([fromFile.id, fromThread.id]);
  });

  it('lists running missions by id after a cursor', async () => {
    await prisma.fleetMission.deleteMany();
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const mission = await newMission();
      await repo.setState(mission.id, ['PENDING'], 'RUNNING');
      ids.push(mission.id);
    }
    await newMission();
    ids.sort();
    expect((await repo.listAdvanceable(2, null)).map((m) => m.id)).toEqual(ids.slice(0, 2));
    expect((await repo.listAdvanceable(2, ids[1])).map((m) => m.id)).toEqual(ids.slice(2));
  });

  it('claims a checkpoint with its number and the phase it covers', async () => {
    const mission = await newMission();
    const checkpoint = await repo.claimCheckpoint(mission.id, 1, 5);
    expect(checkpoint).toEqual({
      id: expect.any(String), missionId: mission.id, number: 1, phaseNumber: 5,
      headSha: null, baseSha: null, prNumber: null, prUrl: null,
      changes: [], violations: [], reviewAttempt: 1, reviewJobId: null, reviewed: false, findings: [],
      ciState: null, preparedAt: null, ciReadAt: null, waitSince: null,
      outcome: null, detail: null, mergeOutcome: null, mergeSha: null, createdAt: expect.any(Date), finishedAt: null,
    });
  });

  it('claims a checkpoint number once, even when two callers try at the same time', async () => {
    const mission = await newMission();
    const results = await Promise.all([repo.claimCheckpoint(mission.id, 1, 5), repo.claimCheckpoint(mission.id, 1, 5)]);
    expect(results.filter((checkpoint) => checkpoint !== null)).toHaveLength(1);
    expect(await repo.claimCheckpoint(mission.id, 1, 5)).toBeNull();
    expect(await repo.claimCheckpoint(mission.id, 2, 9)).toMatchObject({ number: 2, phaseNumber: 9 });
  });

  it('lists the checkpoints of a mission by number, with what was written to them', async () => {
    const mission = await newMission();
    const second = await repo.claimCheckpoint(mission.id, 2, 10);
    const first = await repo.claimCheckpoint(mission.id, 1, 5);
    if (!first || !second) throw new Error('checkpoint not claimed');
    const changes = [{ id: 'c1', kind: 'deleted_test' as const, path: 'apps/api/x.spec.ts' }];
    const findings = [{ severity: 'major' as const, source: 'review' as const, text: 'the test proves nothing' }];
    expect(await repo.updateCheckpoint(first.id, { changes, findings })).toBe(true);
    const listed = await repo.checkpoints(mission.id);
    expect(listed.map((checkpoint) => checkpoint.number)).toEqual([1, 2]);
    expect(listed[0]).toMatchObject({ changes, findings });
  });

  it('AC-8: returns merge outcome and SHA written to an open checkpoint', async () => {
    const mission = await newMission();
    const checkpoint = await repo.claimCheckpoint(mission.id, 1, 5);
    if (!checkpoint) throw new Error('checkpoint not claimed');
    expect(await repo.updateCheckpoint(checkpoint.id, { mergeOutcome: 'merged', mergeSha: 'merge-commit-sha' })).toBe(true);
    expect(await repo.checkpoints(mission.id)).toEqual([expect.objectContaining({
      id: checkpoint.id, mergeOutcome: 'merged', mergeSha: 'merge-commit-sha',
    })]);
  });

  it('changes an open checkpoint only', async () => {
    const mission = await newMission();
    const checkpoint = await repo.claimCheckpoint(mission.id, 1, 5);
    if (!checkpoint) throw new Error('checkpoint not claimed');
    const finishedAt = new Date();
    expect(await repo.updateCheckpoint(checkpoint.id, { outcome: 'clean', finishedAt, detail: 'all quiet' })).toBe(true);
    expect(await repo.updateCheckpoint(checkpoint.id, { detail: 'late' })).toBe(false);
    expect(await repo.updateCheckpoint('missing', { detail: 'nowhere' })).toBe(false);
    expect((await repo.checkpoints(mission.id))[0]).toMatchObject({ outcome: 'clean', finishedAt, detail: 'all quiet' });
  });

  it('prepares a checkpoint once: an unprepared write lands only while there is no head', async () => {
    const mission = await newMission();
    const checkpoint = await repo.claimCheckpoint(mission.id, 1, 5);
    if (!checkpoint) throw new Error('checkpoint not claimed');
    const preparedAt = new Date();
    expect(await repo.updateCheckpoint(checkpoint.id, { waitSince: preparedAt }, { unprepared: true })).toBe(true);
    expect(await repo.updateCheckpoint(checkpoint.id, { headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), preparedAt }))
      .toBe(true);
    // A pass that lost the race to prepare it stores nothing, and the preparation that won stands.
    expect(await repo.updateCheckpoint(checkpoint.id, { headSha: 'c'.repeat(40), waitSince: null }, { unprepared: true }))
      .toBe(false);
    expect((await repo.checkpoints(mission.id))[0]).toMatchObject({
      headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), preparedAt, outcome: null,
    });
  });

  it('fences the wait, the review and the CI of a checkpoint by what the pass read', async () => {
    const mission = await newMission();
    const checkpoint = await repo.claimCheckpoint(mission.id, 1, 5);
    if (!checkpoint) throw new Error('checkpoint not claimed');
    expect(await repo.updateCheckpoint(checkpoint.id, { headSha: 'a'.repeat(40), preparedAt: new Date() })).toBe(true);
    // The first wait stands: a pass that holds a snapshot from before it writes nothing.
    expect(await repo.updateCheckpoint(checkpoint.id, { waitSince: new Date(1_000) }, { waitSinceNull: true })).toBe(true);
    expect(await repo.updateCheckpoint(checkpoint.id, { waitSince: new Date(2_000) }, { waitSinceNull: true })).toBe(false);
    // The review: an attempt, its job and its verdict are each a compare-and-set.
    expect(await repo.updateCheckpoint(checkpoint.id, { reviewJobId: 'j1' },
      { reviewed: false, reviewAttempt: 1, reviewJobId: null })).toBe(true);
    expect(await repo.updateCheckpoint(checkpoint.id, { reviewJobId: 'j1-again' },
      { reviewed: false, reviewAttempt: 1, reviewJobId: null })).toBe(false);
    expect(await repo.updateCheckpoint(checkpoint.id, { reviewAttempt: 2, reviewJobId: null },
      { reviewed: false, reviewAttempt: 1, reviewJobId: 'j1' })).toBe(true);
    expect(await repo.updateCheckpoint(checkpoint.id, { reviewJobId: 'j2' },
      { reviewed: false, reviewAttempt: 1, reviewJobId: null })).toBe(false);
    expect(await repo.updateCheckpoint(checkpoint.id, { findings: [], reviewed: true },
      { reviewed: false, reviewAttempt: 2, reviewJobId: null })).toBe(true);
    // The CI settles once, and an ended checkpoint takes no further write.
    expect(await repo.updateCheckpoint(checkpoint.id, { outcome: 'clean', ciState: 'green', finishedAt: new Date() },
      { reviewed: true, ciStateNull: true })).toBe(true);
    expect(await repo.updateCheckpoint(checkpoint.id, { detail: 'late' }, { ciStateNull: true })).toBe(false);
    expect((await repo.checkpoints(mission.id))[0]).toMatchObject({
      waitSince: new Date(1_000), reviewAttempt: 2, reviewed: true, ciState: 'green', outcome: 'clean',
    });
  });

  it('finds the job dispatched under a review key', async () => {
    const mission = await newMission();
    const checkpoint = await repo.claimCheckpoint(mission.id, 1, 5);
    if (!checkpoint) throw new Error('checkpoint not claimed');
    const key = `${checkpoint.id}:1`;
    expect(await repo.reviewJobId(key)).toBeNull();
    const job = await prisma.fleetJob.create({ data: {
      projectId: mission.projectId, repoId: mission.repoId, ref: 'main', command: 'AGENT', feature: 'mission-demo',
      maxCostUsd: '1', profiles: [], selectorLabels: [], requestedById: mission.createdById, missionReviewKey: key,
    } });
    expect(await repo.reviewJobId(key)).toBe(job.id);
    expect(await repo.reviewJobId(`${checkpoint.id}:2`)).toBeNull();
  });

  it('keeps items, takes the first answer and delivers it once', async () => {
    const mission = await newMission();
    const phase = await phaseOf(mission.id);
    const other = await newMission();
    await repo.addItems([
      { missionId: mission.id, phaseId: phase.id, kind: 'question', text: 'Which port?' },
      { missionId: mission.id, phaseId: phase.id, kind: 'needs_person', text: 'Change the CI file' },
    ]);
    expect(await repo.undeliveredAnswers(mission.id)).toEqual([]);
    const { id } = await prisma.fleetMissionItem.findFirstOrThrow({ where: { missionId: mission.id, kind: 'question' } });
    const by = mission.createdById;

    expect(await repo.answerItem(other.id, id, { answer: 'wrong mission', answeredById: by })).toBe(false);
    expect(await repo.answerItem(mission.id, id, { answer: '8080', answeredById: by })).toBe(true);
    expect(await repo.answerItem(mission.id, id, { answer: '9090', answeredById: by })).toBe(false);
    expect(await repo.undeliveredAnswers(mission.id)).toEqual([{
      id, missionId: mission.id, phaseId: phase.id, kind: 'question', text: 'Which port?',
      answer: '8080', answeredById: by, deliveredPhase: null,
    }]);

    await repo.markDelivered([id], 2);
    expect(await repo.undeliveredAnswers(mission.id)).toEqual([]);
    expect((await prisma.fleetMissionItem.findUniqueOrThrow({ where: { id } })).deliveredPhase).toBe(2);
  });

  it('AC-14: addItems answers the stored items with their ids, in the order they were given', async () => {
    const mission = await newMission();
    const phase = await phaseOf(mission.id);
    const stored = await repo.addItems([
      { missionId: mission.id, phaseId: phase.id, kind: 'needs_person', text: 'Change the CI file' },
      { missionId: mission.id, phaseId: phase.id, kind: 'question', text: 'Which port?' },
    ]);
    expect(stored.map((item) => item.text)).toEqual(['Change the CI file', 'Which port?']);
    expect(stored).toEqual([
      {
        id: expect.any(String), missionId: mission.id, phaseId: phase.id, kind: 'needs_person',
        text: 'Change the CI file', answer: null, answeredById: null, deliveredPhase: null,
      },
      {
        id: expect.any(String), missionId: mission.id, phaseId: phase.id, kind: 'question',
        text: 'Which port?', answer: null, answeredById: null, deliveredPhase: null,
      },
    ]);
    expect(stored[0].id).not.toBe(stored[1].id);
    const rows = await prisma.fleetMissionItem.findMany({ where: { phaseId: phase.id } });
    expect(new Set(rows.map((row) => row.id))).toEqual(new Set(stored.map((item) => item.id)));
  });
});
