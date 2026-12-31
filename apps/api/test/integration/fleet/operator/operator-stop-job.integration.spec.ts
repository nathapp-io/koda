/**
 * Operator actions US-005 — the operator stops a silent job: one CANCEL command for its runner, one
 * pending `stop_job` action, one audit entry, and how a pending stop settles.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/operator/operator-stop-job.integration.spec.ts
 */
import type { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, type PrismaClient } from '../../../../src/generated/prisma/client';
import { OperatorTicker } from '../../../../src/fleet/operator/operator.ticker';
import { fixtureDb } from '../../../helpers/action-context';
import { insertRunner, seedFleetBase } from '../../../helpers/fleet-fixtures';
import { bootHttpApp } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 60_000 });

describeIntegration('operator stop of a silent job (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let ticker: OperatorTicker;
  /** The start of the process: the boot grace is measured from it. */
  let started: Date;
  let base: Awaited<ReturnType<typeof seedFleetBase>>;
  /** `<owner>/<name>` of the fixture repo, as the action's evidence stores it. */
  let repoName: string;
  let n = 0;

  /** Ten minutes after the start: well past the boot grace of `runnerOfflineSec` (90 s under test). */
  const runAt = (): Date => new Date(started.getTime() + 10 * 60_000);
  const secondsBefore = (now: Date, sec: number): Date => new Date(now.getTime() - sec * 1000);

  /** A runner the dashboard reads as online at `now`. */
  const onlineRunner = (now: Date, name: string): Promise<string> =>
    insertRunner(db, { name, lastSeenAt: now, capacity: 10 }).then((runner) => runner.id);

  /** A held RUN job of `runnerId` whose last heartbeat is `silentSec` before `now`. */
  const silentJob = (runnerId: string, silentSec: number, now: Date, over: Partial<Prisma.FleetJobUncheckedCreateInput> = {}) => {
    const beat = secondsBefore(now, silentSec);
    return db.fleetJob.create({
      data: {
        projectId: base.projectId, repoId: base.repoId, ref: 'main', command: 'RUN', feature: `stop${++n}`, profiles: [],
        maxCostUsd: new Prisma.Decimal(5), selectorLabels: [], requestedById: base.adminId,
        state: 'RUNNING', runnerId, leaseEpoch: 1, startedAt: beat, lastHeartbeatAt: beat, ...over,
      },
    });
  };

  const keepOnline = (runnerId: string, now: Date) =>
    db.runner.update({ where: { id: runnerId }, data: { lastSeenAt: now } });
  const cancelCommands = (jobId: string) => db.fleetCommand.count({ where: { jobId, type: 'CANCEL' } });
  const actionOf = (jobId: string) => db.operatorAction.findFirstOrThrow({ where: { subjectId: jobId } });

  beforeAll(async () => {
    started = new Date();
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    ticker = app.get(OperatorTicker);
    base = await seedFleetBase(db);
    const repo = await db.fleetRepo.findUniqueOrThrow({ where: { id: base.repoId } });
    repoName = `${repo.owner}/${repo.name}`;
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await db.operatorAction.deleteMany();
    await db.operatorActionSwitch.deleteMany();
    await db.operatorFinding.deleteMany();
    await db.operatorCheck.deleteMany();
    await db.auditEntry.deleteMany();
    // Cascades to the job's commands and events.
    await db.fleetJob.deleteMany();
    await db.runner.deleteMany();
  });

  it('AC-1: stores one CANCEL command for a job silent for 1801 seconds and none for one silent for 1700', async () => {
    const now = runAt();
    const runnerId = await onlineRunner(now, 'op-silent');
    const silent = await silentJob(runnerId, 1801, now);
    const mild = await silentJob(runnerId, 1700, now);

    await ticker.run(now);

    expect(await cancelCommands(silent.id)).toBe(1);
    expect(await cancelCommands(mild.id)).toBe(0);
  });

  it('AC-2: stores one pending stop_job action with silentSec 1801 and one audit entry', async () => {
    const now = runAt();
    const runnerId = await onlineRunner(now, 'op-action');
    const job = await silentJob(runnerId, 1801, now);

    await ticker.run(now);

    expect(await db.operatorAction.count()).toBe(1);
    expect(await actionOf(job.id)).toMatchObject({
      kind: 'stop_job',
      key: `stop_job:${job.id}:1`,
      subjectId: job.id,
      subjectName: job.feature,
      projectId: base.projectId,
      outcome: 'pending',
      startedAt: now,
      finishedAt: null,
      evidence: { silentSec: 1801, leaseEpoch: 1, repo: repoName, requestedById: base.adminId, requestedByType: 'USER' },
    });

    const entries = await db.auditEntry.findMany({ where: { key: 'system.operator.act' } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: 'system.operator.act',
      resourceType: 'fleet-job',
      resourceId: job.id,
      projectId: base.projectId,
      summary: 'stop requested',
      actorType: 'SYSTEM',
      actorId: 'operator',
    });
  });

  it('AC-3: a second run stores no second action', async () => {
    const now = runAt();
    const runnerId = await onlineRunner(now, 'op-twice');
    await silentJob(runnerId, 1801, now);
    await ticker.run(now);

    const later = new Date(now.getTime() + 60_000);
    await keepOnline(runnerId, later);
    await ticker.run(later);

    expect(await db.operatorAction.count()).toBe(1);
  });

  it('AC-4: a job whose cancel request was cleared stays unrequested and gets no second CANCEL command', async () => {
    const now = runAt();
    const runnerId = await onlineRunner(now, 'op-cleared');
    const job = await silentJob(runnerId, 1801, now);
    await ticker.run(now);
    await db.fleetJob.update({ where: { id: job.id }, data: { cancelRequestedAt: null, cancelReason: null } });

    const later = new Date(now.getTime() + 60_000);
    await keepOnline(runnerId, later);
    await ticker.run(later);

    expect(await db.fleetJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      state: 'RUNNING', cancelRequestedAt: null, cancelReason: null,
    });
    expect(await cancelCommands(job.id)).toBe(1);
    expect(await db.operatorAction.count()).toBe(1);
  });

  it('AC-5: stores no action for a silent job while the switch stop_job is off, and one once it is on', async () => {
    const now = runAt();
    const runnerId = await onlineRunner(now, 'op-switch-off');
    const job = await silentJob(runnerId, 1801, now);
    await db.operatorActionSwitch.create({ data: { id: 'stop_job', enabled: false } });

    await ticker.run(now);
    expect(await db.operatorAction.count()).toBe(0);
    expect(await cancelCommands(job.id)).toBe(0);

    // Switched on again, the same silent job is stopped by the next run.
    await db.operatorActionSwitch.update({ where: { id: 'stop_job' }, data: { enabled: true } });
    const later = new Date(now.getTime() + 60_000);
    await keepOnline(runnerId, later);
    await ticker.run(later);

    expect(await db.operatorAction.count()).toBe(1);
    expect(await cancelCommands(job.id)).toBe(1);
  });

  it('AC-6: stores no action for a silent job while the check job_silent is off, and one once it is on', async () => {
    const now = runAt();
    const runnerId = await onlineRunner(now, 'op-check-off');
    const job = await silentJob(runnerId, 1801, now);
    await db.operatorCheck.create({ data: { id: 'job_silent', enabled: false } });

    await ticker.run(now);
    expect(await db.operatorAction.count()).toBe(0);
    expect(await cancelCommands(job.id)).toBe(0);

    await db.operatorCheck.update({ where: { id: 'job_silent' }, data: { enabled: true } });
    const later = new Date(now.getTime() + 60_000);
    await keepOnline(runnerId, later);
    await ticker.run(later);

    expect(await db.operatorAction.count()).toBe(1);
    expect(await cancelCommands(job.id)).toBe(1);
  });

  it('AC-8: a pending stop becomes stopped when its job is CANCELLED', async () => {
    const now = runAt();
    const runnerId = await onlineRunner(now, 'op-cancelled');
    const job = await silentJob(runnerId, 1801, now);
    await ticker.run(now);

    const later = new Date(now.getTime() + 60_000);
    await keepOnline(runnerId, later);
    await db.fleetJob.update({ where: { id: job.id }, data: { state: 'CANCELLED', finishedAt: later } });
    await ticker.run(later);

    expect(await actionOf(job.id)).toMatchObject({ outcome: 'stopped', finishedAt: later });
    expect(await db.auditEntry.findFirst({ where: { key: 'system.operator.act', summary: 'stop: stopped' } }))
      .toMatchObject({ resourceType: 'fleet-job', resourceId: job.id, projectId: base.projectId });
  });

  it('AC-8: a pending stop becomes stopped when its job is CRASHED with the operator reason', async () => {
    const now = runAt();
    const runnerId = await onlineRunner(now, 'op-crashed');
    const job = await silentJob(runnerId, 1801, now);
    await ticker.run(now);

    const later = new Date(now.getTime() + 60_000);
    await keepOnline(runnerId, later);
    await db.fleetJob.update({
      where: { id: job.id },
      data: { state: 'CRASHED', cancelReason: 'stopped by operator', finishedAt: later },
    });
    await ticker.run(later);

    expect(await actionOf(job.id)).toMatchObject({ outcome: 'stopped', finishedAt: later });
  });

  it('AC-9: a pending stop becomes stopped when its job is QUEUED with a higher leaseEpoch', async () => {
    const now = runAt();
    const runnerId = await onlineRunner(now, 'op-requeued');
    const job = await silentJob(runnerId, 1801, now);
    await ticker.run(now);

    const later = new Date(now.getTime() + 60_000);
    await keepOnline(runnerId, later);
    await db.fleetJob.update({
      where: { id: job.id },
      data: { state: 'QUEUED', leaseEpoch: 2, cancelRequestedAt: null, cancelReason: null, finishedAt: null },
    });
    await ticker.run(later);

    expect(await actionOf(job.id)).toMatchObject({ outcome: 'stopped', finishedAt: later });
  });

  it('AC-11: a pending stop of a still RUNNING job stays pending at 1200 seconds and is not_stopped at 1201', async () => {
    const now = runAt();
    const runnerId = await onlineRunner(now, 'op-still-running');
    const job = await silentJob(runnerId, 1801, now);
    await ticker.run(now);

    const at1200 = new Date(now.getTime() + 1_200_000);
    await ticker.run(at1200);
    expect(await actionOf(job.id)).toMatchObject({ outcome: 'pending', finishedAt: null });

    const at1201 = new Date(now.getTime() + 1_201_000);
    await ticker.run(at1201);
    expect(await actionOf(job.id)).toMatchObject({ outcome: 'not_stopped', finishedAt: at1201 });
  });
});
