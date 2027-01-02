/**
 * US-003: OperatorAction and OperatorActionSwitch rows against PostgreSQL.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/operator/operator-action-repository.integration.spec.ts
 */
import type {
  NewOperatorAction,
  RestartRunnerEvidence,
  StopJobEvidence,
} from '../../../../src/fleet/operator/domain/operator-action.domain';
import { PrismaOperatorActionRepository } from '../../../../src/fleet/operator/prisma-operator-action.repository';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';
import { createTestPrismaClient } from '../../../helpers/test-prisma';
import { backendPid, waitForBlockedWrite } from '../../../helpers/wait-for-blocked-write';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const T0 = new Date('2027-03-02T12:00:00.000Z');
const minutes = (n: number): Date => new Date(T0.getTime() + n * 60_000);

const stopEvidence: StopJobEvidence = {
  silentSec: 1801,
  leaseEpoch: 2,
  repo: 'acme/web',
  requestedById: 'u1',
  requestedByType: 'USER',
};

const restartEvidence: RestartRunnerEvidence = { ignoredCancels: 1, bootId: 'boot-1' };

const newStop = (over: Partial<NewOperatorAction> = {}): NewOperatorAction => ({
  kind: 'stop_job',
  key: 'stop_job:job-1:2',
  subjectId: 'job-1',
  subjectName: 'feature-a',
  projectId: null,
  evidence: stopEvidence,
  startedAt: T0,
  ...over,
});

const newRestart = (runnerId: string, over: Partial<NewOperatorAction> = {}): NewOperatorAction => ({
  kind: 'restart_runner',
  key: `restart_runner:${runnerId}:2027-03-02T11:49:00.000Z`,
  subjectId: runnerId,
  subjectName: `runner-${runnerId}`,
  projectId: null,
  evidence: restartEvidence,
  startedAt: T0,
  ...over,
});

describeIntegration('PrismaOperatorActionRepository (PG)', () => {
  const prisma = createTestPrismaClient();
  const repo = new PrismaOperatorActionRepository({ client: prisma } as never);

  beforeAll(async () => {
    await resetDb();
  });
  beforeEach(async () => {
    await prisma.operatorAction.deleteMany();
    await prisma.operatorActionSwitch.deleteMany();
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('AC-1: listSwitches answers every kind in order, all on, on an empty table', async () => {
    expect(await repo.listSwitches()).toEqual([
      { id: 'stop_job', enabled: true },
      { id: 'restart_runner', enabled: true },
      // operator-ci-rerun US-008: the CI rerun's switch, on without a row.
      { id: 'rerun_ci', enabled: true },
      // operator-leftovers US-013: the leftover stop's switch, on without a row.
      { id: 'stop_leftovers', enabled: true },
    ]);
    expect(await prisma.operatorActionSwitch.findMany()).toEqual([]);
  });

  it('AC-2: lockSwitch answers the stored value of the switch it locks', async () => {
    await repo.setSwitch('stop_job', false);

    expect(await repo.lockSwitch('stop_job')).toBe(false);
    expect(await repo.lockSwitch('restart_runner')).toBe(true);
    // The row a lock of a switch without one creates stays behind, on.
    expect(await prisma.operatorActionSwitch.findMany({ orderBy: { id: 'asc' } })).toEqual([
      { id: 'restart_runner', enabled: true },
      { id: 'stop_job', enabled: false },
    ]);
  });

  it('AC-3: create answers an id and stores a pending row without a finishedAt', async () => {
    const id = await repo.create(newStop());

    expect(typeof id).toBe('string');
    expect(id).not.toBe('');
    const row = await prisma.operatorAction.findUniqueOrThrow({ where: { id: id as string } });
    expect(row).toMatchObject({
      id,
      kind: 'stop_job',
      key: 'stop_job:job-1:2',
      subjectId: 'job-1',
      subjectName: 'feature-a',
      projectId: null,
      evidence: stopEvidence,
      outcome: 'pending',
      finishedAt: null,
    });
    expect(row.startedAt).toEqual(T0);
  });

  it('AC-4: a second create with the same key answers null and leaves one row', async () => {
    const first = await repo.create(newStop());
    const second = await repo.create(newStop({ subjectName: 'other' }));

    expect(first).not.toBeNull();
    expect(second).toBeNull();
    const rows = await prisma.operatorAction.findMany({ where: { key: 'stop_job:job-1:2' } });
    expect(rows).toHaveLength(1);
    expect(rows[0].subjectName).toBe('feature-a');
  });

  it('AC-5: finish answers true and stamps the outcome and finishedAt of a pending row', async () => {
    const id = await repo.create(newStop());

    const finishedAt = minutes(3);
    expect(await repo.finish(id as string, 'stopped', finishedAt)).toBe(true);

    const row = await prisma.operatorAction.findUniqueOrThrow({ where: { id: id as string } });
    expect(row.outcome).toBe('stopped');
    expect(row.finishedAt).toEqual(finishedAt);
  });

  it('AC-6: finish on a row that is not pending answers false and keeps its outcome', async () => {
    const id = await repo.create(newStop());
    const earlier = minutes(1);
    await repo.finish(id as string, 'ended', earlier);

    const later = minutes(5);
    expect(await repo.finish(id as string, 'not_stopped', later)).toBe(false);

    const row = await prisma.operatorAction.findUniqueOrThrow({ where: { id: id as string } });
    expect(row.outcome).toBe('ended');
    expect(row.finishedAt).toEqual(earlier);
  });

  it('AC-7: findPending answers the oldest pending action and leaves the others out', async () => {
    const older = await repo.create(newStop({ key: 'stop_job:job-old:1', subjectId: 'job-old', startedAt: minutes(-10) }));
    const newer = await repo.create(newStop({ key: 'stop_job:job-new:1', subjectId: 'job-new', startedAt: minutes(-1) }));
    const settled = await repo.create(newStop({ key: 'stop_job:job-done:1', subjectId: 'job-done', startedAt: minutes(-30) }));
    await repo.finish(settled as string, 'stopped', minutes(-20));

    const pending = await repo.findPending(1);

    expect(pending.map((action) => action.id)).toEqual([older]);
    expect(pending[0]).toMatchObject({
      kind: 'stop_job',
      key: 'stop_job:job-old:1',
      subjectId: 'job-old',
      evidence: stopEvidence,
      outcome: 'pending',
      startedAt: minutes(-10),
      finishedAt: null,
    });
    expect(newer).not.toBeNull();
  });

  it('AC-8: lastRestartAt answers the newest start of a restart of that runner, and null without one', async () => {
    await repo.create(newRestart('r1', { key: 'restart_runner:r1:1', startedAt: minutes(-30) }));
    await repo.create(newRestart('r1', { key: 'restart_runner:r1:2', startedAt: minutes(-10) }));
    await repo.create(newRestart('r2', { key: 'restart_runner:r2:1', startedAt: minutes(-5) }));
    // A stop of a job that carries the runner's id is not a restart of the runner.
    await repo.create(newStop({ key: 'stop_job:r1:1', subjectId: 'r1', startedAt: minutes(-1) }));

    expect(await repo.lastRestartAt('r1')).toEqual(minutes(-10));
    expect(await repo.lastRestartAt('r3')).toBeNull();
  });

  it('AC-9: findPage answers the newest startedAt first, and only one project with a projectId', async () => {
    const project = await prisma.project.create({ data: { name: 'action-proj', slug: 'action-proj', key: 'APJ' } });
    const other = await prisma.project.create({ data: { name: 'action-other', slug: 'action-other', key: 'AOT' } });
    await repo.create(newStop({ key: 'stop_job:old:1', subjectId: 'job-old', projectId: project.id, startedAt: minutes(-30) }));
    await repo.create(newStop({ key: 'stop_job:new:1', subjectId: 'job-new', projectId: other.id, startedAt: minutes(-1) }));
    await repo.create(newStop({ key: 'stop_job:mid:1', subjectId: 'job-mid', projectId: project.id, startedAt: minutes(-10) }));

    const all = await repo.findPage({}, { current: 1, size: 20 });
    expect(all.records.map((action) => action.subjectId)).toEqual(['job-new', 'job-mid', 'job-old']);

    const ofProject = await repo.findPage({ projectId: project.id }, { current: 1, size: 20 });
    expect(ofProject.records.map((action) => action.subjectId)).toEqual(['job-mid', 'job-old']);
    expect(ofProject.records[0]).toMatchObject({
      kind: 'stop_job',
      subjectId: 'job-mid',
      projectId: project.id,
      projectSlug: 'action-proj',
      outcome: 'pending',
      startedAt: minutes(-10),
      finishedAt: null,
    });
  });

  it('AC-10: findPage leaves out a row of a deleted project and keeps a row without a project', async () => {
    const gone = await prisma.project.create({ data: { name: 'gone-proj', slug: 'gone-proj', key: 'GON' } });
    await repo.create(newStop({ key: 'stop_job:gone:1', subjectId: 'job-gone', projectId: gone.id, startedAt: minutes(-10) }));
    await repo.create(newStop({ key: 'stop_job:loose:1', subjectId: 'job-loose', projectId: null, startedAt: minutes(-20) }));
    await prisma.project.update({ where: { id: gone.id }, data: { deletedAt: minutes(-5) } });

    const page = await repo.findPage({}, { current: 1, size: 20 });

    expect(page.records.map((action) => action.subjectId)).toEqual(['job-loose']);
    expect((await repo.findPage({ projectId: gone.id }, { current: 1, size: 20 })).records).toEqual([]);
  });

  it('AC-11: purgeFinished deletes a finished action before the date and keeps a pending one', async () => {
    const cutoff = minutes(-30);
    const old = await repo.create(newStop({ key: 'stop_job:finished:1', subjectId: 'job-finished', startedAt: minutes(-60) }));
    await repo.finish(old as string, 'stopped', minutes(-45));
    const kept = await repo.create(newStop({ key: 'stop_job:recent:1', subjectId: 'job-recent', startedAt: minutes(-50) }));
    await repo.finish(kept as string, 'ended', minutes(-10));
    const pending = await repo.create(newStop({ key: 'stop_job:pending:1', subjectId: 'job-pending', startedAt: minutes(-90) }));

    expect(await repo.purgeFinished(cutoff)).toBe(1);

    const rows = await prisma.operatorAction.findMany({ orderBy: { key: 'asc' } });
    expect(rows.map((row) => row.key)).toEqual(['stop_job:pending:1', 'stop_job:recent:1']);
    expect(rows.find((row) => row.key === 'stop_job:pending:1')?.outcome).toBe('pending');
    expect(pending).not.toBeNull();
  });

  it('AC-2: lockSwitch in a second transaction waits until the transaction holding the switch ends', async () => {
    await repo.setSwitch('stop_job', false);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let holdingPid: number | undefined;
    let locked: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { locked = resolve; });

    const holding = prisma.$transaction(async (tx) => {
      const txRepo = new PrismaOperatorActionRepository({ client: tx } as never);
      const on = await txRepo.lockSwitch('stop_job');
      holdingPid = await backendPid(tx);
      locked();
      await gate;
      return on;
    });
    await held;

    try {
      const waiting = prisma.$transaction(async (tx) => {
        const txRepo = new PrismaOperatorActionRepository({ client: tx } as never);
        return txRepo.lockSwitch('stop_job');
      });
      await waitForBlockedWrite(prisma, holdingPid as number, waiting, 'the second lockSwitch');
      release();
      await expect(waiting).resolves.toBe(false);
      await expect(holding).resolves.toBe(false);
    } finally {
      release();
    }
  });

  it('listSwitches answers a switch that was set off, and setSwitch on writes no second row', async () => {
    await repo.setSwitch('restart_runner', false);
    expect(await repo.listSwitches()).toEqual([
      { id: 'stop_job', enabled: true },
      { id: 'restart_runner', enabled: false },
      { id: 'rerun_ci', enabled: true },
      { id: 'stop_leftovers', enabled: true },
    ]);

    await repo.setSwitch('restart_runner', false);
    await repo.setSwitch('restart_runner', true);
    const rows = await prisma.operatorActionSwitch.findMany({ where: { id: 'restart_runner' } });
    expect(rows).toEqual([{ id: 'restart_runner', enabled: true }]);
  });
});
