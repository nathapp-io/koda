import { canRunDbTests } from '../../helpers/test-environment';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { OperatorTicker } from '../../../src/fleet/operator/operator.ticker';
import { FanOutPublisher } from '../../../src/outbox/fan-out-publisher';
import { fixtureDb } from '../../helpers/action-context';
import { grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { seedFleetBase } from '../../helpers/fleet-fixtures';
import { bootHttpApp } from '../../helpers/http-app';
import { outboxRecord } from '../../helpers/outbox-record';
import { resetDb } from '../../helpers/reset-db';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('operator CI notifications (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let publisher: FanOutPublisher;
  let ticker: OperatorTicker;
  let base: Awaited<ReturnType<typeof seedFleetBase>>;
  let otherAdminId: string;
  let bootedAt: Date;
  const tickAt = (): Date => new Date(bootedAt.getTime() + 10 * 60_000);

  const deliverOperatorEvents = async () => {
    const rows = await db.outboxEvent.findMany({ where: { type: 'fleet_operator_action' } });
    for (const row of rows) {
      await publisher.publish(outboxRecord(row.type, JSON.parse(row.payload), {
        id: row.id, metadata: { projectId: row.projectId, eventId: row.eventId },
      }));
    }
  };

  const pendingRerun = async (caseId: string, outcome: 'failed_again' | 'not_rerun' | 'passed' | 'superseded') => {
    const finishedAt = tickAt();
    const startedAt = new Date(finishedAt.getTime() - 10 * 60_000);
    await db.fleetRepo.update({ where: { id: base.repoId }, data: {
      ciRerun: true, ciRerunEnabledAt: new Date(startedAt.getTime() - 60_000),
      ciCheckedAt: outcome === 'not_rerun' ? new Date(startedAt.getTime() + 5 * 60_000) : finishedAt,
    } });
    const row = await db.fleetCiRun.create({ data: {
      repoId: base.repoId, runId: `notify-${caseId}`, workflow: 'CI', prNumber: 12, headSha: 'sha-12',
      url: `https://github.com/acme/web/actions/runs/notify-${caseId}`, timedOutJobs: ['test'], blockedBy: null,
      endedAt: startedAt, attempt: outcome === 'passed' ? 2 : 1,
      status: 'completed',
      conclusion: outcome === 'passed' ? 'success' : 'cancelled',
      rerunRequestedAt: startedAt, clearedAt: outcome === 'superseded' || outcome === 'passed' ? finishedAt : null,
    } });
    const action = await db.operatorAction.create({ data: {
      kind: 'rerun_ci', key: `rerun_ci:${row.id}`, subjectId: row.id, subjectName: 'CI on #12',
      projectId: base.projectId, evidence: { repo: 'acme/web', prNumber: 12, url: row.url, jobs: ['test'] },
      outcome: 'pending', startedAt, finishedAt: null,
    } });
    return { action, row, startedAt, finishedAt };
  };

  beforeAll(async () => {
    bootedAt = new Date();
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    publisher = app.get(FanOutPublisher);
    ticker = app.get(OperatorTicker);
    base = await seedFleetBase(db);
    const other = await db.user.create({ data: { email: 'ci-notify-admin@koda.test', passwordHash: 'x' } });
    await grantBaseline(db, { type: 'USER', id: other.id });
    await grantRole(db, { type: 'USER', id: other.id }, 'admin', null);
    otherAdminId = other.id;
  });
  afterAll(async () => { await app.close(); });
  beforeEach(async () => {
    await db.notification.deleteMany();
    await db.outboxEvent.deleteMany();
    await db.operatorAction.deleteMany();
    await db.fleetCiRun.deleteMany();
    await db.fleetRepo.update({ where: { id: base.repoId }, data: { ciRerun: false, ciRerunEnabledAt: null, ciCheckedAt: null } });
  });

  it('AC-1: a rerun settled failed_again by OperatorTicker records and delivers one notification to every admin', async () => {
    const { action, row, finishedAt } = await pendingRerun('failure', 'failed_again');
    await db.fleetCiRun.update({ where: { id: row.id }, data: { attempt: 2, conclusion: 'failure' } });

    await ticker.run(finishedAt);
    const event = await db.outboxEvent.findFirstOrThrow({ where: { type: 'fleet_operator_action' } });
    expect(JSON.parse(event.payload)).toMatchObject({ actionId: action.id, kind: 'rerun_ci', outcome: 'failed_again',
      projectId: base.projectId, repo: 'acme/web', requestedById: null, requestedByType: null });
    await deliverOperatorEvents();

    for (const userId of [base.adminId, otherAdminId]) {
      expect(await db.notification.findMany({ where: { userId } })).toMatchObject([{
        category: 'FLEET_HEALTH', kind: 'operator_ci_failed_again', title: 'CI failed again after a rerun on acme/web',
        link: '/admin/operator', params: { repo: 'acme/web', run: 'CI on #12' }, sourceType: 'operator_action', sourceId: action.id,
      }]);
    }
  });

  it('AC-2: a GitHub-refused rerun settled not_rerun by OperatorTicker records and delivers its notice to every admin', async () => {
    const { action, finishedAt } = await pendingRerun('refused', 'not_rerun');

    await ticker.run(finishedAt);
    const event = await db.outboxEvent.findFirstOrThrow({ where: { type: 'fleet_operator_action' } });
    expect(JSON.parse(event.payload)).toMatchObject({ actionId: action.id, kind: 'rerun_ci', outcome: 'not_rerun',
      projectId: base.projectId, repo: 'acme/web', requestedById: null, requestedByType: null });
    await deliverOperatorEvents();

    for (const userId of [base.adminId, otherAdminId]) {
      expect(await db.notification.findMany({ where: { userId } })).toMatchObject([{
        category: 'FLEET_HEALTH', kind: 'operator_ci_not_rerun', title: 'Operator could not rerun CI on acme/web',
        link: '/admin/operator', params: { repo: 'acme/web', run: 'CI on #12' }, sourceType: 'operator_action', sourceId: action.id,
      }]);
    }
  });

  it('AC-3, AC-4: passed and superseded reruns settled by OperatorTicker record no notification event', async () => {
    const passed = await pendingRerun('passed', 'passed');
    const superseded = await pendingRerun('superseded', 'superseded');

    await ticker.run(tickAt());

    expect(await db.operatorAction.findUniqueOrThrow({ where: { id: passed.action.id } })).toMatchObject({ outcome: 'passed' });
    expect(await db.operatorAction.findUniqueOrThrow({ where: { id: superseded.action.id } })).toMatchObject({ outcome: 'superseded' });
    expect(await db.outboxEvent.count({ where: { type: 'fleet_operator_action' } })).toBe(0);
  });

  it('AC-9: does not deliver rerun notifications for a deleted project', async () => {
    const { action, row, finishedAt } = await pendingRerun('deleted', 'failed_again');
    await db.fleetCiRun.update({ where: { id: row.id }, data: { attempt: 2, conclusion: 'failure' } });
    await db.project.update({ where: { id: base.projectId }, data: { deletedAt: finishedAt } });
    try {
      await ticker.run(finishedAt);
      expect(await db.outboxEvent.count({ where: { type: 'fleet_operator_action' } })).toBe(1);
      await deliverOperatorEvents();
      expect(await db.notification.count()).toBe(0);
      expect(await db.operatorAction.findUniqueOrThrow({ where: { id: action.id } })).toMatchObject({ outcome: 'failed_again' });
    } finally {
      await db.project.update({ where: { id: base.projectId }, data: { deletedAt: null } });
    }
  });
});
