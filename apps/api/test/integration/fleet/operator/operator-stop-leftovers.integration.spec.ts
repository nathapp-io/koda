/**
 * operator-leftovers US-013 — the operator starts one stop of the leftovers of a finished job ten minutes
 * after it ended: one pending `stop_leftovers` action, its evidence and audit entry, the request on the
 * runner and the sync that carries it, and everything a held-back or rolled-back start never stores.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/operator/operator-stop-leftovers.integration.spec.ts
 */
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { OutboxService } from '@nathapp/nestjs-outbox';
import { FanOutPublisher } from '../../../../src/outbox/fan-out-publisher';
import { outboxRecord } from '../../../helpers/outbox-record';
import { Prisma, type PrismaClient } from '../../../../src/generated/prisma/client';
import type { IFleetConfig } from '../../../../src/config/fleet.config';
import { FLEET_CFG } from '../../../../src/config/fleet.config';
import { AuditRecorder } from '../../../../src/audit/audit-recorder.service';
import { CiRerunService } from '../../../../src/fleet/ci-runs/ci-rerun.service';
import { hashSecret } from '../../../../src/fleet/common/fleet-keys';
import type { JobLeftovers, RunnerCapabilities, SyncResponse } from '../../../../src/fleet/common/protocol';
import type { AttentionCheck } from '../../../../src/fleet/dashboard/dashboard.service';
import type { AttentionItem, AttentionKind } from '../../../../src/fleet/dashboard/dashboard.types';
import { FLEET_JOB_REPOSITORY, type IFleetJobRepository } from '../../../../src/fleet/jobs/domain/fleet-job.domain';
import { FleetJobsService } from '../../../../src/fleet/jobs/fleet-jobs.service';
import {
  OPERATOR_ACTION_REPOSITORY,
  type IOperatorActionRepository,
} from '../../../../src/fleet/operator/domain/operator-action.domain';
import { OperatorActions } from '../../../../src/fleet/operator/operator-actions';
import { OperatorTicker } from '../../../../src/fleet/operator/operator.ticker';
import { RunnersService } from '../../../../src/fleet/runners/runners.service';
import { FLEET_CAPS, seedFleetBase, syncBody } from '../../../helpers/fleet-fixtures';
import { fixtureDb } from '../../../helpers/action-context';
import { bootHttpApp, data } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 60_000 });

/** The capability a runner needs for the operator to ask it to stop leftovers (US-011). */
const LEFTOVER_CAPS: RunnerCapabilities = { ...FLEET_CAPS, leftovers: true };
/** The check a leftover stop is started for. */
const LEFTOVER_ON: ReadonlySet<AttentionKind> = new Set<AttentionKind>(['job_leftover']);
const AUDIT_KEY = 'system.operator.act';

describeIntegration('operator stop of leftovers (PG, operator-leftovers US-013)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let ticker: OperatorTicker;
  let tx: ITransactionManager;
  let jobs: FleetJobsService;
  let jobRepo: IFleetJobRepository;
  let runners: RunnersService;
  let outbox: OutboxService;
  let publisher: FanOutPublisher;
  let ciReruns: CiRerunService;
  let actionRepo: IOperatorActionRepository;
  let audit: AuditRecorder;
  let fleetCfg: IFleetConfig;
  let base: Awaited<ReturnType<typeof seedFleetBase>>;
  /** `owner/name` of the seeded repo, as the evidence records it. */
  let repoFullName: string;
  /** The start of the process: the boot grace is measured from it. */
  let started: Date;
  let n = 0;

  /** Ten minutes after the start: well past the boot grace of `runnerOfflineSec` (90 s under test). */
  const runAt = (): Date => new Date(started.getTime() + 10 * 60_000);

  /**
   * A runner that reported leftovers, with a key its sync can present: a `kr_` key whose HMAC is the row's
   * `apiKeyHash`, so the spec needs no enrollment round trip to reach `POST /fleet/runner/sync`.
   */
  const insertLeftoverRunner = async (
    now: Date,
    over: {
      leftovers?: JobLeftovers[];
      leftoversAt?: Date | null;
      lastSeenAt?: Date;
      capabilities?: RunnerCapabilities;
      leftoverStopJobIds?: string[];
      enabled?: boolean;
    } = {},
  ): Promise<{ id: string; name: string; apiKey: string }> => {
    const apiKey = `kr_${randomBytes(32).toString('hex')}`;
    return db.runner.create({
      data: {
        name: `op-leftover-${++n}`, apiKeyHash: hashSecret(process.env.API_KEY_SECRET as string, apiKey),
        os: 'linux', arch: 'x64', labels: ['linux'], capacity: 10,
        capabilities: (over.capabilities ?? LEFTOVER_CAPS) as object, daemonVersion: '0.1.0', protocolVersion: 1,
        bootId: 'boot-1', enabled: over.enabled ?? true, lastSeenAt: over.lastSeenAt ?? now,
        createdById: base.adminId,
        leftovers: (over.leftovers ?? []) as unknown as Prisma.InputJsonValue,
        leftoversAt: over.leftoversAt === undefined ? now : over.leftoversAt,
        leftoverStopJobIds: over.leftoverStopJobIds ?? [],
      },
      select: { id: true, name: true },
    }).then((row) => ({ ...row, apiKey }));
  };

  /** A COMPLETED job that ended `minutesAgo` minutes before `now`, with a lease epoch past the first. */
  const finishedJob = (now: Date, minutesAgo: number, over: Partial<Prisma.FleetJobUncheckedCreateInput> = {}) =>
    db.fleetJob.create({
      data: {
        projectId: base.projectId, repoId: base.repoId, ref: 'main', command: 'RUN', feature: `leftover${++n}`,
        profiles: [], maxCostUsd: new Prisma.Decimal(5), selectorLabels: [], requestedById: base.adminId,
        state: 'COMPLETED', leaseEpoch: 2, finishedAt: new Date(now.getTime() - minutesAgo * 60_000),
        ...over,
      },
    });

  /** The report a runner sends for one job: the count and the programs of its leftovers. */
  const report = (jobId: string): JobLeftovers[] => [{ jobId, processes: 2, programs: ['bun', 'node'] }];

  /** The `job_leftover` item the dashboard answers for that job, as OperatorActions.run receives it. */
  const leftoverItem = (
    runner: { id: string; name: string }, job: { id: string; feature: string }, now: Date,
  ): AttentionItem => ({
    key: `job_leftover:${runner.id}:${job.id}`,
    kind: 'job_leftover',
    severity: 'warning',
    subjectType: 'job',
    subjectId: job.id,
    subjectName: job.feature,
    projectSlug: base.projectSlug,
    since: new Date(now.getTime() - 11 * 60_000).toISOString(),
    runnerId: runner.id,
    runnerName: runner.name,
    leftover: { processes: 2, programs: ['bun', 'node'] },
  });

  const checkOf = (items: AttentionItem[]): AttentionCheck => ({ items, partialKinds: new Set<AttentionKind>() });

  /** The operator's actions over the real database, with an audit recorder a test may break. */
  const buildActions = (audit: Pick<AuditRecorder, 'record'>): OperatorActions =>
    new OperatorActions(actionRepo, tx, jobs, jobRepo, audit as AuditRecorder, fleetCfg, runners, outbox, ciReruns);

  /** The actions a stop stored, the oldest first. */
  const stopActions = () =>
    db.operatorAction.findMany({
      where: { kind: 'stop_leftovers' },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
    });

  /** What the runner row holds for the next sync: the ids still to stop and the stamp of the request. */
  const requestOf = (runnerId: string): Promise<{ leftoverStopJobIds: string[]; leftoverStopRequestedAt: Date | null }> =>
    db.runner.findUniqueOrThrow({
      where: { id: runnerId }, select: { leftoverStopJobIds: true, leftoverStopRequestedAt: true },
    });

  /** Keeps the runner online and its report fresh for a later run. */
  const keepFresh = (runnerId: string, now: Date) =>
    db.runner.update({ where: { id: runnerId }, data: { lastSeenAt: now, leftoversAt: now } });

  const sync = (apiKey: string) =>
    request(server).post('/api/fleet/runner/sync')
      .set({ Authorization: `Bearer ${apiKey}` }).send(syncBody()).expect(200);

  const deliverOperatorEvents = async (): Promise<void> => {
    const rows = await db.outboxEvent.findMany({ where: { type: 'fleet_operator_action' } });
    for (const row of rows) {
      await publisher.publish(outboxRecord(row.type, JSON.parse(row.payload), {
        id: row.id, metadata: { projectId: row.projectId, eventId: row.eventId },
      }));
    }
  };

  const savedSyncWait = process.env.FLEET_SYNC_WAIT_MS;

  beforeAll(async () => {
    // No long poll: each sync answers at once, so a queued stop travels in this very response.
    process.env.FLEET_SYNC_WAIT_MS = '0';
    started = new Date();
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
    ticker = app.get(OperatorTicker);
    tx = app.get<ITransactionManager>(TRANSACTION_MANAGER, { strict: false });
    jobs = app.get(FleetJobsService, { strict: false });
    jobRepo = app.get<IFleetJobRepository>(FLEET_JOB_REPOSITORY, { strict: false });
    runners = app.get(RunnersService, { strict: false });
    outbox = app.get(OutboxService, { strict: false });
    publisher = app.get(FanOutPublisher);
    ciReruns = app.get(CiRerunService, { strict: false });
    actionRepo = app.get<IOperatorActionRepository>(OPERATOR_ACTION_REPOSITORY, { strict: false });
    audit = app.get(AuditRecorder, { strict: false });
    fleetCfg = app.get<IFleetConfig>(FLEET_CFG, { strict: false });
    base = await seedFleetBase(db);
    const repo = await db.fleetRepo.findUniqueOrThrow({
      where: { id: base.repoId }, select: { owner: true, name: true },
    });
    repoFullName = `${repo.owner}/${repo.name}`;
  });
  afterAll(async () => {
    await app.close();
    if (savedSyncWait === undefined) delete process.env.FLEET_SYNC_WAIT_MS;
    else process.env.FLEET_SYNC_WAIT_MS = savedSyncWait;
  });
  beforeEach(async () => {
    await db.notification.deleteMany();
    await db.outboxEvent.deleteMany();
    await db.project.updateMany({ where: { deletedAt: { not: null } }, data: { deletedAt: null } });
    await db.operatorAction.deleteMany();
    await db.operatorActionSwitch.deleteMany();
    await db.operatorFinding.deleteMany();
    await db.operatorCheck.deleteMany();
    await db.auditEntry.deleteMany();
    // Cascades to the job's commands and events.
    await db.fleetJob.deleteMany();
    await db.runner.deleteMany();
  });

  it('AC-1: stores one pending stop_leftovers with its evidence, and the next sync of that runner carries the job', async () => {
    const now = runAt();
    const runner = await insertLeftoverRunner(now);
    const job = await finishedJob(now, 11, { runnerId: runner.id });
    await db.runner.update({ where: { id: runner.id }, data: { leftovers: report(job.id) as unknown as Prisma.InputJsonValue } });

    await ticker.run(now);

    const actions = await stopActions();
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      kind: 'stop_leftovers',
      key: `stop_leftovers:${runner.id}:${job.id}:2`,
      subjectId: job.id,
      subjectName: job.feature,
      projectId: base.projectId,
      outcome: 'pending',
      startedAt: now,
      finishedAt: null,
      evidence: {
        runnerId: runner.id,
        runnerName: runner.name,
        leaseEpoch: 2,
        repo: repoFullName,
        processes: 2,
        programs: ['bun', 'node'],
      },
    });

    const answer = data<SyncResponse>(await sync(runner.apiKey));

    expect(answer.stopLeftovers).toEqual([job.id]);
  });

  it('US-014: settles a started stop as cleaned from a newer report and audits the outcome once', async () => {
    const now = runAt();
    const runner = await insertLeftoverRunner(now);
    const job = await finishedJob(now, 11, { runnerId: runner.id });
    await db.runner.update({ where: { id: runner.id }, data: { leftovers: report(job.id) as unknown as Prisma.InputJsonValue } });

    await ticker.run(now);
    await db.runner.update({
      where: { id: runner.id },
      data: {
        leftovers: [] as unknown as Prisma.InputJsonValue,
        leftoversAt: new Date(now.getTime() + 1),
        leftoverStopJobIds: [],
        leftoverStopRequestedAt: null,
      },
    });
    await buildActions(audit).run(checkOf([]), new Set<AttentionKind>(), now);

    expect((await stopActions())[0]).toMatchObject({ outcome: 'cleaned', finishedAt: now });
    expect(await requestOf(runner.id)).toEqual({ leftoverStopJobIds: [], leftoverStopRequestedAt: null });
    const entries = await db.auditEntry.findMany({ where: { key: AUDIT_KEY, resourceId: job.id } });
    expect(entries.map((entry) => entry.summary)).toEqual(['leftover stop requested', 'leftover stop: cleaned']);
    expect(await db.outboxEvent.count({ where: { type: 'fleet_operator_action' } })).toBe(0);
    expect(await db.notification.count({ where: { kind: 'operator_leftovers_not_cleaned' } })).toBe(0);
  });

  it('US-015 AC-1: persists and fans out a not_cleaned event to admins with the runner and job details', async () => {
    const now = runAt();
    const runner = await insertLeftoverRunner(now);
    const job = await finishedJob(now, 11, { runnerId: runner.id });
    await db.runner.update({ where: { id: runner.id }, data: { leftovers: report(job.id) as unknown as Prisma.InputJsonValue } });
    await ticker.run(now);

    const settledAt = new Date(now.getTime() + 5 * 60_000 + 1);
    await buildActions(audit).run(checkOf([]), new Set<AttentionKind>(), settledAt);
    expect((await stopActions())[0]).toMatchObject({ outcome: 'not_cleaned', finishedAt: settledAt });
    const event = await db.outboxEvent.findFirstOrThrow({ where: { type: 'fleet_operator_action' } });
    expect(JSON.parse(event.payload)).toMatchObject({
      kind: 'stop_leftovers', outcome: 'not_cleaned', projectId: base.projectId, repo: repoFullName,
      requestedById: null, runner: runner.name, subjectId: job.id, subjectName: job.feature,
    });

    await deliverOperatorEvents();
    const notes = await db.notification.findMany({ where: { kind: 'operator_leftovers_not_cleaned' } });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      userId: base.adminId, category: 'FLEET_HEALTH', title: `Operator could not stop leftover processes on ${runner.name}`,
      projectId: base.projectId, link: `/${base.projectSlug}/fleet/jobs/${job.id}`,
      params: { runner: runner.name, feature: job.feature },
    });
  });

  it('US-015 AC-6: drops a not_cleaned event when its project was deleted before fan-out', async () => {
    const now = runAt();
    const runner = await insertLeftoverRunner(now);
    const job = await finishedJob(now, 11, { runnerId: runner.id });
    await db.runner.update({ where: { id: runner.id }, data: { leftovers: report(job.id) as unknown as Prisma.InputJsonValue } });
    await ticker.run(now);
    await buildActions(audit).run(checkOf([]), new Set<AttentionKind>(), new Date(now.getTime() + 5 * 60_000 + 1));

    await db.project.update({ where: { id: base.projectId }, data: { deletedAt: new Date() } });
    try {
      await deliverOperatorEvents();
      expect(await db.notification.count({ where: { kind: 'operator_leftovers_not_cleaned' } })).toBe(0);
    } finally {
      await db.project.update({ where: { id: base.projectId }, data: { deletedAt: null } });
    }
  });

  it('US-014: rolls back outcome and request cleanup when the settlement audit fails', async () => {
    const now = runAt();
    const runner = await insertLeftoverRunner(now);
    const job = await finishedJob(now, 11, { runnerId: runner.id });
    await db.runner.update({ where: { id: runner.id }, data: { leftovers: report(job.id) as unknown as Prisma.InputJsonValue } });
    await ticker.run(now);

    const failingActions = buildActions({ record: vi.fn(async () => { throw new Error('audit storage unavailable'); }) });
    const later = new Date(now.getTime() + 5 * 60_000 + 1);
    await failingActions.run(checkOf([]), new Set<AttentionKind>(), later);

    expect((await stopActions())[0]).toMatchObject({ outcome: 'pending', finishedAt: null });
    expect(await requestOf(runner.id)).toEqual({ leftoverStopJobIds: [job.id], leftoverStopRequestedAt: now });
    expect(await db.auditEntry.count({ where: { key: AUDIT_KEY, resourceId: job.id } })).toBe(1);
  });

  /**
   * Review B1: delivering the request empties `leftoverStopJobIds`, so the settlement must read presence from the
   * runner's stored report. A newer report that still names the job says the processes are still there: the action
   * stays pending until its five minutes pass, and then settles as `not_cleaned` with the admins told once.
   */
  it('US-014 AC-4, AC-5: a delivered stop whose newer report still names the job stays pending, then is not_cleaned', async () => {
    const now = runAt();
    const runner = await insertLeftoverRunner(now);
    const job = await finishedJob(now, 11, { runnerId: runner.id });
    await db.runner.update({ where: { id: runner.id }, data: { leftovers: report(job.id) as unknown as Prisma.InputJsonValue } });

    await ticker.run(now);

    // The runner takes the request in its next sync: the queue is emptied while the job is still reported.
    expect(data<SyncResponse>(await sync(runner.apiKey)).stopLeftovers).toEqual([job.id]);
    expect(await requestOf(runner.id)).toEqual({ leftoverStopJobIds: [], leftoverStopRequestedAt: null });

    // A newer report, written after the stop started, still names the job: the processes were not ended.
    const reportedAt = new Date(now.getTime() + 1_000);
    await db.runner.update({
      where: { id: runner.id },
      data: {
        leftovers: report(job.id) as unknown as Prisma.InputJsonValue,
        leftoversAt: reportedAt, lastSeenAt: reportedAt,
      },
    });

    // Before the five minutes are up everything else holds, so the action stays pending.
    await buildActions(audit).run(checkOf([]), new Set<AttentionKind>(), new Date(now.getTime() + 60_000));
    expect((await stopActions())[0]).toMatchObject({ outcome: 'pending', finishedAt: null });
    expect(await db.auditEntry.count({ where: { key: AUDIT_KEY, resourceId: job.id } })).toBe(1);
    expect(await db.notification.count({ where: { kind: 'operator_leftovers_not_cleaned' } })).toBe(0);

    // Past the deadline it is a failure, and every admin hears of it once.
    const settledAt = new Date(now.getTime() + 5 * 60_000 + 1);
    await buildActions(audit).run(checkOf([]), new Set<AttentionKind>(), settledAt);
    expect((await stopActions())[0]).toMatchObject({ outcome: 'not_cleaned', finishedAt: settledAt });
    await deliverOperatorEvents();
    const notes = await db.notification.findMany({ where: { kind: 'operator_leftovers_not_cleaned' } });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      userId: base.adminId, category: 'FLEET_HEALTH',
      params: { runner: runner.name, feature: job.feature }, link: `/${base.projectSlug}/fleet/jobs/${job.id}`,
    });
  });

  /**
   * Review B5: the delay is measured on the job the transaction reads, not on the item's snapshot. A retry that
   * started and ended between the dashboard read and the transaction is a new attempt: the stale item stores no
   * action, and the request it queued is rolled back with its transaction.
   */
  it('US-013: stores no action and no request when the job ended again with a higher epoch by the time the stop starts', async () => {
    const now = runAt();
    const runner = await insertLeftoverRunner(now);
    const restarted = await finishedJob(now, 11, { runnerId: runner.id });
    // The control: a second job of the same report that is still old enough is stopped by this very run.
    const due = await finishedJob(now, 11, { runnerId: runner.id });
    await db.runner.update({
      where: { id: runner.id },
      data: { leftovers: [...report(restarted.id), ...report(due.id)] as unknown as Prisma.InputJsonValue },
    });
    // The retry of the job started and finished just now, at a lease epoch of its own: the item is stale.
    await db.fleetJob.update({
      where: { id: restarted.id }, data: { leaseEpoch: 3, state: 'COMPLETED', finishedAt: now },
    });

    await buildActions(audit).run(
      checkOf([leftoverItem(runner, restarted, now), leftoverItem(runner, due, now)]), LEFTOVER_ON, now,
    );

    expect((await stopActions()).map((action) => action.subjectId)).toEqual([due.id]);
    // The request the stale item queued was rolled back; only the eligible job's request stands.
    expect(await requestOf(runner.id)).toEqual({ leftoverStopJobIds: [due.id], leftoverStopRequestedAt: now });
    expect(await db.auditEntry.findMany({ where: { key: AUDIT_KEY } }))
      .toEqual([expect.objectContaining({ resourceId: due.id, summary: 'leftover stop requested' })]);
  });

  it('AC-2: records exactly one audit entry system.operator.act of the fleet-job with summary leftover stop requested', async () => {
    const now = runAt();
    const runner = await insertLeftoverRunner(now);
    const job = await finishedJob(now, 11, { runnerId: runner.id });
    await db.runner.update({ where: { id: runner.id }, data: { leftovers: report(job.id) as unknown as Prisma.InputJsonValue } });

    await ticker.run(now);

    const entries = await db.auditEntry.findMany({ where: { key: AUDIT_KEY } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: AUDIT_KEY,
      resourceType: 'fleet-job',
      resourceId: job.id,
      projectId: base.projectId,
      summary: 'leftover stop requested',
    });
  });

  it('AC-3: stores nothing for a job that ended nine minutes ago under the default ten-minute limit', async () => {
    const now = runAt();
    const runner = await insertLeftoverRunner(now);
    const early = await finishedJob(now, 9, { runnerId: runner.id });
    // The control: a job of the same report that ended eleven minutes ago is past the limit and is stopped.
    const due = await finishedJob(now, 11, { runnerId: runner.id });
    await db.runner.update({
      where: { id: runner.id },
      data: { leftovers: [...report(early.id), ...report(due.id)] as unknown as Prisma.InputJsonValue },
    });

    await ticker.run(now);

    const actions = await stopActions();
    expect(actions.map((action) => action.subjectId)).toEqual([due.id]);
    expect(await requestOf(runner.id)).toEqual({ leftoverStopJobIds: [due.id], leftoverStopRequestedAt: now });
  });

  it('AC-4: stores nothing while the switch stop_leftovers is off', async () => {
    const now = runAt();
    const runner = await insertLeftoverRunner(now);
    const job = await finishedJob(now, 11, { runnerId: runner.id });
    await db.runner.update({ where: { id: runner.id }, data: { leftovers: report(job.id) as unknown as Prisma.InputJsonValue } });
    await db.operatorActionSwitch.create({ data: { id: 'stop_leftovers', enabled: false } });

    await ticker.run(now);

    expect(await stopActions()).toHaveLength(0);
    expect(await requestOf(runner.id)).toEqual({ leftoverStopJobIds: [], leftoverStopRequestedAt: null });
    expect(await db.auditEntry.count({ where: { key: AUDIT_KEY } })).toBe(0);

    // Switched on again, the very same report is stopped by the next run.
    await db.operatorActionSwitch.update({ where: { id: 'stop_leftovers' }, data: { enabled: true } });
    const later = new Date(now.getTime() + 60_000);
    await keepFresh(runner.id, later);
    await ticker.run(later);

    expect(await stopActions()).toHaveLength(1);
    expect(await requestOf(runner.id)).toEqual({ leftoverStopJobIds: [job.id], leftoverStopRequestedAt: later });
  });

  it('AC-6: stores no action and no request when the job runs again by the time the stop starts', async () => {
    const now = runAt();
    const runner = await insertLeftoverRunner(now);
    // The report still names the job and the row is fresh: only the job's own state says it is not finished.
    const rerun = await finishedJob(now, 11, { state: 'RUNNING', finishedAt: null, runnerId: runner.id });
    // The control: a second job of the same report that is still finished is stopped by this very run.
    const done = await finishedJob(now, 11, { runnerId: runner.id });
    await db.runner.update({
      where: { id: runner.id },
      data: { leftovers: [...report(rerun.id), ...report(done.id)] as unknown as Prisma.InputJsonValue },
    });

    const actions = buildActions(audit);
    await actions.run(checkOf([leftoverItem(runner, rerun, now), leftoverItem(runner, done, now)]), LEFTOVER_ON, now);

    expect((await stopActions()).map((action) => action.subjectId)).toEqual([done.id]);
    // The request the transaction of the running job wrote before it read the job is rolled back with it.
    expect(await requestOf(runner.id)).toEqual({ leftoverStopJobIds: [done.id], leftoverStopRequestedAt: now });
    expect(await db.auditEntry.findMany({ where: { key: AUDIT_KEY } }))
      .toEqual([expect.objectContaining({ resourceId: done.id, summary: 'leftover stop requested' })]);
  });

  it('AC-7: a second run with the same report after the action ended stores no second action and no request', async () => {
    const now = runAt();
    const runner = await insertLeftoverRunner(now);
    const job = await finishedJob(now, 11, { runnerId: runner.id });
    await db.runner.update({ where: { id: runner.id }, data: { leftovers: report(job.id) as unknown as Prisma.InputJsonValue } });

    await ticker.run(now);
    const [stored] = await stopActions();
    expect(stored).toBeDefined();

    // The runner took the request, and the action of that attempt ended.
    await db.runner.update({ where: { id: runner.id }, data: { leftoverStopJobIds: [], leftoverStopRequestedAt: null } });
    await db.operatorAction.update({ where: { id: stored.id }, data: { outcome: 'cleaned', finishedAt: now } });

    const later = new Date(now.getTime() + 60_000);
    await keepFresh(runner.id, later);
    await ticker.run(later);

    expect(await stopActions()).toHaveLength(1);
    expect((await stopActions())[0]).toMatchObject({ id: stored.id, outcome: 'cleaned' });
    // The request the second start wrote is rolled back with the action whose key exists already.
    expect(await requestOf(runner.id)).toEqual({ leftoverStopJobIds: [], leftoverStopRequestedAt: null });
    expect(await db.auditEntry.count({ where: { key: AUDIT_KEY } })).toBe(1);
  });

  it('AC-13: a start that fails after its writes rolls its request, action and audit entry back', async () => {
    const now = runAt();
    const runner = await insertLeftoverRunner(now);
    const job = await finishedJob(now, 11, { runnerId: runner.id });
    await db.runner.update({ where: { id: runner.id }, data: { leftovers: report(job.id) as unknown as Prisma.InputJsonValue } });

    // The audit entry is the last write of the transaction: a storage that refuses rolls all of them back.
    const actions = buildActions({
      record: vi.fn(async () => { throw new Error('audit storage unavailable'); }),
    });
    await expect(actions.run(checkOf([leftoverItem(runner, job, now)]), LEFTOVER_ON, now)).resolves.toBeUndefined();

    expect(await stopActions()).toHaveLength(0);
    expect(await requestOf(runner.id)).toEqual({ leftoverStopJobIds: [], leftoverStopRequestedAt: null });
    expect(await db.auditEntry.count({ where: { key: AUDIT_KEY } })).toBe(0);

    // The control: the same item and the same row, with an audit recorder that answers, store all three.
    await buildActions(audit).run(checkOf([leftoverItem(runner, job, now)]), LEFTOVER_ON, now);

    expect((await stopActions()).map((action) => action.subjectId)).toEqual([job.id]);
    expect(await requestOf(runner.id)).toEqual({ leftoverStopJobIds: [job.id], leftoverStopRequestedAt: now });
    expect(await db.auditEntry.count({ where: { key: AUDIT_KEY } })).toBe(1);
  });
});
