import { canRunDbTests } from '../../../helpers/test-environment';
/**
 * Operator actions US-004 — `cancelForOperator`: which silent jobs the operator may stop. The job is re-read
 * under its row lock, gets `cancelRequestedAt` and one CANCEL command for its runner, or answers null and
 * writes nothing.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/jobs/cancel-for-operator.integration.spec.ts
 */
import { NathApplication } from '@nathapp/nestjs-app';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { Prisma, PrismaClient } from '../../../../src/generated/prisma/client';
import { resetDb } from '../../../helpers/reset-db';
import { bootHttpApp } from '../../../helpers/http-app';
import { insertRunner, seedFleetBase } from '../../../helpers/fleet-fixtures';
import { FleetJobsService } from '../../../../src/fleet/jobs/fleet-jobs.service';
import { fixtureDb, withTestActor } from '../../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

/** The limit US-005 passes: every job silent for longer than this qualifies. */
const SILENT_BEFORE = new Date('2026-11-19T12:00:00.000Z');
const NOW = new Date('2026-11-19T12:20:00.000Z');
/** A heartbeat and a start well before the limit; and one that arrived after it. */
const QUIET = new Date('2026-11-19T11:00:00.000Z');
const RECENT = new Date('2026-11-19T12:10:00.000Z');

describeIntegration('cancelForOperator (PG)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let jobs: FleetJobsService;
  let tx: ITransactionManager;
  let base: Awaited<ReturnType<typeof seedFleetBase>>;
  let runnerId: string;
  let flowId: string;
  let n = 0;

  /** A held, silent RUN job unless the case says otherwise. */
  const insertJob = (over: Partial<Prisma.FleetJobUncheckedCreateInput> = {}) => prisma.fleetJob.create({
    data: {
      projectId: base.projectId, repoId: base.repoId, ref: 'main', command: 'RUN', feature: `op${++n}`, profiles: [],
      maxCostUsd: new Prisma.Decimal(5), selectorLabels: [], requestedById: base.adminId,
      state: 'RUNNING', runnerId, leaseEpoch: 1, startedAt: QUIET, lastHeartbeatAt: QUIET, ...over,
    },
  });
  // `cancelForOperator` is reached from the operator ticker, which runs as a system component.
  const stop = (jobId: string) => withTestActor({ type: 'SYSTEM', id: 'seed' }, () => tx.run(() => jobs.cancelForOperator(jobId, SILENT_BEFORE, NOW)));
  const reload = (id: string) => prisma.fleetJob.findUniqueOrThrow({ where: { id } });
  const cancelCommands = (jobId: string) => prisma.fleetCommand.count({ where: { jobId, type: 'CANCEL' } });

  /** The job the operator may not touch: still RUNNING, uncancelled, with no command for its runner. */
  const expectUntouched = async (id: string) => {
    expect(await reload(id)).toEqual(expect.objectContaining({
      state: 'RUNNING', cancelRequestedAt: null, cancelReason: null,
    }));
    expect(await cancelCommands(id)).toBe(0);
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    prisma = fixtureDb(app);
    jobs = app.get(FleetJobsService);
    tx = app.get<ITransactionManager>(TRANSACTION_MANAGER);
    base = await seedFleetBase(prisma);
    runnerId = (await insertRunner(prisma, { capacity: 10 })).id;
    flowId = (await prisma.fleetFlow.create({
      data: {
        projectId: base.projectId, repoId: base.repoId, entry: 'main', createdByType: 'USER', createdById: base.adminId,
        branch: 'main', specSha: 'a'.repeat(40), setSha: 'b'.repeat(40), reviewerRole: 'reviewer',
        supervisorRole: 'supervisor', costCapUsd: new Prisma.Decimal(5),
      },
      select: { id: true },
    })).id;
  });
  afterAll(async () => {
    await app.close();
  });

  it('AC-1: requests the cancel of a silent RUN job with the operator reason and one CANCEL command', async () => {
    const job = await insertJob();
    const result = await stop(job.id);
    expect(result).not.toBeNull();
    expect(await reload(job.id)).toEqual(expect.objectContaining({
      cancelRequestedAt: NOW, cancelReason: 'stopped by operator', state: 'RUNNING',
    }));
    expect(await cancelCommands(job.id)).toBe(1);
    const command = await prisma.fleetCommand.findFirstOrThrow({ where: { jobId: job.id, type: 'CANCEL' } });
    expect(command).toEqual(expect.objectContaining({ runnerId, leaseEpoch: 1 }));
  });

  it('AC-2: answers the job and a cancellation that lists the job under requested and its runner under wake', async () => {
    const job = await insertJob();
    const result = await stop(job.id);
    expect(result?.job).toEqual(expect.objectContaining({
      id: job.id, state: 'RUNNING', cancelRequestedAt: NOW, cancelReason: 'stopped by operator',
    }));
    expect(result?.cancellation).toEqual(expect.objectContaining({
      cancelled: [], requested: [job.id], wake: [runnerId],
    }));
    expect(result?.cancellation.live).toHaveLength(1);
  });

  it('AC-3: requests the cancel of a job with no heartbeat whose startedAt is before the limit', async () => {
    const job = await insertJob({ lastHeartbeatAt: null, startedAt: QUIET });
    const result = await stop(job.id);
    expect(result).not.toBeNull();
    expect(await reload(job.id)).toEqual(expect.objectContaining({
      cancelRequestedAt: NOW, cancelReason: 'stopped by operator',
    }));
    expect(await cancelCommands(job.id)).toBe(1);
    expect(result?.cancellation.requested).toEqual([job.id]);
  });

  it('AC-4: answers null and writes nothing for a silent RUN job of a flow', async () => {
    const job = await insertJob({ flowId });
    expect(await stop(job.id)).toBeNull();
    await expectUntouched(job.id);
  });

  it('AC-5: answers null and writes nothing for a silent RUN job of a mission', async () => {
    const job = await insertJob({ missionId: 'mission-op-1' });
    expect(await stop(job.id)).toBeNull();
    await expectUntouched(job.id);
  });

  it('AC-6: answers null and writes nothing for a silent mission review job', async () => {
    const job = await insertJob({ missionReviewKey: 'checkpoint-op-1:1' });
    expect(await stop(job.id)).toBeNull();
    await expectUntouched(job.id);
  });

  it('AC-7: answers null and writes nothing for a silent RUN job whose cancel was already requested', async () => {
    const job = await insertJob({ cancelRequestedAt: QUIET });
    expect(await stop(job.id)).toBeNull();
    expect(await reload(job.id)).toEqual(expect.objectContaining({
      state: 'RUNNING', cancelRequestedAt: QUIET, cancelReason: null,
    }));
    expect(await cancelCommands(job.id)).toBe(0);
  });

  it('AC-8: answers null and writes nothing for a silent job that sends no heartbeat other than RUN', async () => {
    const job = await insertJob({ command: 'THREAD' });
    expect(await stop(job.id)).toBeNull();
    await expectUntouched(job.id);
  });

  it('AC-9: answers null and writes nothing when the heartbeat arrived after the limit', async () => {
    const job = await insertJob({ lastHeartbeatAt: RECENT });
    expect(await stop(job.id)).toBeNull();
    await expectUntouched(job.id);
  });
});
