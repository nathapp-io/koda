import { canRunDbTests } from '../../helpers/test-environment';
/**
 * Operator actions US-010 — a settled operator action becomes a notification: the person who asked for a
 * job, or every global admin when an agent did or when the action failed, once per action, and nothing for
 * a deleted project.
 * Run: cd apps/api && bun run test:scoped test/integration/notifications/operator-action-notifications.integration.spec.ts
 */
import type { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, type PrismaClient } from '../../../src/generated/prisma/client';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';
import { OperatorTicker } from '../../../src/fleet/operator/operator.ticker';
import { FanOutPublisher } from '../../../src/outbox/fan-out-publisher';
import { grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb } from '../../helpers/action-context';
import { FLEET_CAPS, insertRunner, seedFleetBase } from '../../helpers/fleet-fixtures';
import { bootHttpApp } from '../../helpers/http-app';
import { outboxRecord } from '../../helpers/outbox-record';
import { resetDb } from '../../helpers/reset-db';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 60_000 });

/** operator-actions US-007: a runner a service manager supervises, so the operator may restart it. */
const RESTART_CAPS: RunnerCapabilities = { ...FLEET_CAPS, restart: true };

describeIntegration('operator action notifications (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let ticker: OperatorTicker;
  let publisher: FanOutPublisher;
  /** The start of the process: the boot grace is measured from it. */
  let started: Date;
  let base: Awaited<ReturnType<typeof seedFleetBase>>;
  /** A second global admin, so an admin's broadcast is told from the one person who asked. */
  let otherAdminId: string;
  /** `<owner>/<name>` of the fixture repo, as the action's evidence stores it. */
  let repoName: string;
  let n = 0;

  /** Ten minutes after the start: well past the boot grace of `runnerOfflineSec` (90 s under test). */
  const runAt = (): Date => new Date(started.getTime() + 10 * 60_000);
  const secondsBefore = (now: Date, sec: number): Date => new Date(now.getTime() - sec * 1000);
  const secondsAfter = (now: Date, sec: number): Date => new Date(now.getTime() + sec * 1000);

  const onlineRunner = (now: Date, name: string, over: { capabilities?: RunnerCapabilities } = {}) =>
    insertRunner(db, { name, lastSeenAt: now, capacity: 10, ...over });

  const keepOnline = (runnerId: string, now: Date) =>
    db.runner.update({ where: { id: runnerId }, data: { lastSeenAt: now } });

  /** A held RUN job of `runnerId` whose last heartbeat is `silentSec` before `now`. */
  const silentJob = (runnerId: string, silentSec: number, now: Date, over: Partial<Prisma.FleetJobUncheckedCreateInput> = {}) => {
    const beat = secondsBefore(now, silentSec);
    return db.fleetJob.create({
      data: {
        projectId: base.projectId, repoId: base.repoId, ref: 'main', command: 'RUN', feature: `notify${++n}`, profiles: [],
        maxCostUsd: new Prisma.Decimal(5), selectorLabels: [], requestedById: base.adminId,
        state: 'RUNNING', runnerId, leaseEpoch: 1, startedAt: beat, lastHeartbeatAt: beat, ...over,
      },
    });
  };

  /** A `RUNNING` job whose cancel was requested at `cancelAt` and that the runner ignores. */
  const jobWithCancel = (runnerId: string, cancelAt: Date) =>
    silentJob(runnerId, 0, cancelAt, { cancelRequestedAt: cancelAt, lastHeartbeatAt: cancelAt });

  const actionOf = (jobId: string) => db.operatorAction.findFirstOrThrow({ where: { subjectId: jobId } });
  const notesOf = (userId: string) =>
    db.notification.findMany({ where: { userId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });

  /** Runs every `fleet_operator_action` event the last run recorded through the app's own publisher. */
  const deliverOperatorEvents = async (): Promise<void> => {
    const rows = await db.outboxEvent.findMany({ where: { type: 'fleet_operator_action' }, orderBy: { createdAt: 'asc' } });
    for (const row of rows) {
      await publisher.publish(outboxRecord(row.type, JSON.parse(row.payload), {
        id: row.id, metadata: { projectId: row.projectId, eventId: row.eventId },
      }));
    }
  };

  beforeAll(async () => {
    started = new Date();
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    ticker = app.get(OperatorTicker);
    publisher = app.get(FanOutPublisher);
    base = await seedFleetBase(db);
    const repo = await db.fleetRepo.findUniqueOrThrow({ where: { id: base.repoId } });
    repoName = `${repo.owner}/${repo.name}`;
    const other = await db.user.create({ data: { email: 'other-admin@koda.test', passwordHash: 'x' } });
    await grantBaseline(db, { type: 'USER', id: other.id });
    await grantRole(db, { type: 'USER', id: other.id }, 'admin', null);
    otherAdminId = other.id;
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await db.notification.deleteMany();
    await db.outboxEvent.deleteMany();
    await db.operatorAction.deleteMany();
    await db.operatorActionSwitch.deleteMany();
    await db.operatorFinding.deleteMany();
    await db.operatorCheck.deleteMany();
    await db.auditEntry.deleteMany();
    // Cascades to the job's commands and events.
    await db.fleetJob.deleteMany();
    await db.runner.deleteMany();
  });

  it('AC-1: a stop that settles as stopped tells the user who asked for the job', async () => {
    const now = runAt();
    const runner = await onlineRunner(now, 'op-notify-requester');
    const job = await silentJob(runner.id, 1801, now);
    await ticker.run(now);

    const settleAt = secondsAfter(now, 60);
    await db.fleetJob.update({ where: { id: job.id }, data: { state: 'CANCELLED', finishedAt: settleAt } });
    await keepOnline(runner.id, settleAt);
    await ticker.run(settleAt);
    const action = await actionOf(job.id);
    expect(action.outcome).toBe('stopped');
    await deliverOperatorEvents();

    const notes = await notesOf(base.adminId);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      category: 'FLEET_NEEDS_YOU', kind: 'operator_job_stopped',
      title: `Operator stopped a silent job on ${repoName}`,
      link: `/${base.projectSlug}/fleet/jobs/${job.id}`,
      params: { repo: repoName, feature: job.feature },
      sourceType: 'operator_action', sourceId: action.id, projectId: base.projectId, readAt: null,
    });
    // The requester was a person: the other global admin is not told.
    expect(await notesOf(otherAdminId)).toHaveLength(0);
  });

  it('AC-2: a job an agent asked for tells every global admin', async () => {
    const now = runAt();
    const runner = await onlineRunner(now, 'op-notify-agent');
    const job = await silentJob(runner.id, 1801, now, { requestedById: 'agent-1', requestedByType: 'AGENT' });
    await ticker.run(now);

    const settleAt = secondsAfter(now, 60);
    await db.fleetJob.update({ where: { id: job.id }, data: { state: 'CANCELLED', finishedAt: settleAt } });
    await keepOnline(runner.id, settleAt);
    await ticker.run(settleAt);
    await deliverOperatorEvents();

    for (const userId of [base.adminId, otherAdminId]) {
      const notes = await notesOf(userId);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({
        category: 'FLEET_NEEDS_YOU', kind: 'operator_job_stopped',
        title: `Operator stopped a silent job on ${repoName}`,
        link: `/${base.projectSlug}/fleet/jobs/${job.id}`,
        sourceType: 'operator_action',
      });
    }
  });

  it('AC-3: a stop that settles as not_stopped tells every global admin', async () => {
    const now = runAt();
    const runner = await onlineRunner(now, 'op-notify-not-stopped');
    const job = await silentJob(runner.id, 1801, now);
    await ticker.run(now);

    // The job runs on with its cancel ignored past twice the runner cancel limit (600 s under test).
    const settleAt = secondsAfter(now, 1201);
    await keepOnline(runner.id, settleAt);
    await ticker.run(settleAt);
    const action = await actionOf(job.id);
    expect(action.outcome).toBe('not_stopped');
    await deliverOperatorEvents();

    for (const userId of [base.adminId, otherAdminId]) {
      const notes = await notesOf(userId);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({
        category: 'FLEET_HEALTH', kind: 'operator_job_not_stopped',
        title: `Operator could not stop a job on ${repoName}`,
        link: `/${base.projectSlug}/fleet/jobs/${job.id}`,
        params: { repo: repoName, feature: job.feature },
        sourceType: 'operator_action', sourceId: action.id,
      });
    }
  });

  it('AC-4: a restart that settles as not_restarted tells every global admin on the operator page', async () => {
    const now = runAt();
    const runner = await onlineRunner(now, 'op-notify-restart', { capabilities: RESTART_CAPS });
    await jobWithCancel(runner.id, secondsBefore(now, 601));
    await ticker.run(now);
    const pending = await db.operatorAction.findFirstOrThrow({ where: { subjectId: runner.id, kind: 'restart_runner' } });
    expect(pending.outcome).toBe('pending');

    // The runner keeps its boot id for five minutes: the restart never came.
    const settleAt = secondsAfter(now, 301);
    await keepOnline(runner.id, settleAt);
    await ticker.run(settleAt);
    const action = await db.operatorAction.findUniqueOrThrow({ where: { id: pending.id } });
    expect(action.outcome).toBe('not_restarted');
    await deliverOperatorEvents();

    for (const userId of [base.adminId, otherAdminId]) {
      const notes = await notesOf(userId);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({
        category: 'FLEET_HEALTH', kind: 'operator_runner_not_restarted',
        title: `Operator could not restart runner op-notify-restart`,
        link: '/admin/operator', params: { runner: 'op-notify-restart' },
        sourceType: 'operator_action', sourceId: action.id, projectId: null,
      });
    }
  });

  it('AC-6: delivering the same event twice leaves one notification for each user', async () => {
    const now = runAt();
    const runner = await onlineRunner(now, 'op-notify-twice');
    const job = await silentJob(runner.id, 1801, now, { requestedById: 'agent-1', requestedByType: 'AGENT' });
    await ticker.run(now);

    const settleAt = secondsAfter(now, 60);
    await db.fleetJob.update({ where: { id: job.id }, data: { state: 'CANCELLED', finishedAt: settleAt } });
    await keepOnline(runner.id, settleAt);
    await ticker.run(settleAt);

    await deliverOperatorEvents();
    await deliverOperatorEvents();

    expect(await notesOf(base.adminId)).toHaveLength(1);
    expect(await notesOf(otherAdminId)).toHaveLength(1);
  });

  it('AC-7: sends nothing for a stopped job whose project is deleted', async () => {
    const now = runAt();
    const runner = await onlineRunner(now, 'op-notify-deleted');
    // Control: the same stop on a live project does notify the person who asked for the job.
    const live = await silentJob(runner.id, 1801, now);
    await ticker.run(now);
    const liveAt = secondsAfter(now, 60);
    await db.fleetJob.update({ where: { id: live.id }, data: { state: 'CANCELLED', finishedAt: liveAt } });
    await keepOnline(runner.id, liveAt);
    await ticker.run(liveAt);
    expect((await actionOf(live.id)).outcome).toBe('stopped');
    await deliverOperatorEvents();
    expect(await notesOf(base.adminId)).toHaveLength(1);

    // A second silent job is stopped while it asked, and its project is deleted before the stop settles.
    const startAt = secondsAfter(now, 120);
    const job = await silentJob(runner.id, 1801, startAt);
    await ticker.run(startAt);
    const stopAt = secondsAfter(now, 180);
    await db.project.update({ where: { id: base.projectId }, data: { deletedAt: stopAt } });
    try {
      await db.fleetJob.update({ where: { id: job.id }, data: { state: 'CANCELLED', finishedAt: stopAt } });
      await keepOnline(runner.id, stopAt);
      await ticker.run(stopAt);
      expect((await actionOf(job.id)).outcome).toBe('stopped');
      await deliverOperatorEvents();
      // Only the control's notification stands: the deleted project's stop tells nobody.
      expect(await notesOf(base.adminId)).toHaveLength(1);
    } finally {
      await db.project.update({ where: { id: base.projectId }, data: { deletedAt: null } });
    }
  });
});
