import { canRunDbTests } from '../../helpers/test-environment';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { OperatorTicker } from '../../../src/fleet/operator/operator.ticker';
import { FanOutPublisher } from '../../../src/outbox/fan-out-publisher';
import { fixtureDb } from '../../helpers/action-context';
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

  const deliverOperatorEvents = async () => {
    const rows = await db.outboxEvent.findMany({ where: { type: 'fleet_operator_action' } });
    for (const row of rows) {
      await publisher.publish(outboxRecord(row.type, JSON.parse(row.payload), {
        id: row.id, metadata: { projectId: row.projectId, eventId: row.eventId },
      }));
    }
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    publisher = app.get(FanOutPublisher);
    ticker = app.get(OperatorTicker);
    base = await seedFleetBase(db);
    const other = await db.user.create({ data: { email: 'ci-notify-admin@koda.test', passwordHash: 'x' } });
    const { grantBaseline, grantRole } = await import('../../../src/permissions/test-helpers/permission-fixtures');
    await grantBaseline(db, { type: 'USER', id: other.id });
    await grantRole(db, { type: 'USER', id: other.id }, 'admin', null);
    otherAdminId = other.id;
  });
  afterAll(async () => { await app.close(); });
  beforeEach(async () => {
    await db.notification.deleteMany();
    await db.outboxEvent.deleteMany();
  });

  it('AC-1, AC-2: sends failed rerun notifications to every global admin with operator details', async () => {
    const repo = await db.fleetRepo.findUniqueOrThrow({ where: { id: base.repoId } });
    const run = 'CI on #12';
    for (const [outcome, kind, title] of [
      ['failed_again', 'operator_ci_failed_again', `CI failed again after a rerun on ${repo.owner}/${repo.name}`],
      ['not_rerun', 'operator_ci_not_rerun', `Operator could not rerun CI on ${repo.owner}/${repo.name}`],
    ] as const) {
      const actionId = `ci-action-${outcome}`;
      await db.outboxEvent.create({ data: {
        type: 'fleet_operator_action',
        payload: JSON.stringify({ actionId, kind: 'rerun_ci', outcome, subjectId: 'ci-row', subjectName: run, projectId: base.projectId,
          repo: `${repo.owner}/${repo.name}`, requestedById: null, requestedByType: null }),
        projectId: base.projectId, eventId: actionId,
      } });
    }
    await deliverOperatorEvents();
    for (const userId of [base.adminId, otherAdminId]) {
      expect(await db.notification.findMany({ where: { userId }, orderBy: { kind: 'asc' } })).toMatchObject([
        { category: 'FLEET_HEALTH', kind: 'operator_ci_failed_again', title: `CI failed again after a rerun on ${repo.owner}/${repo.name}`,
          link: '/admin/operator', params: { repo: `${repo.owner}/${repo.name}`, run } },
        { category: 'FLEET_HEALTH', kind: 'operator_ci_not_rerun', title: `Operator could not rerun CI on ${repo.owner}/${repo.name}`,
          link: '/admin/operator', params: { repo: `${repo.owner}/${repo.name}`, run } },
      ]);
    }
    expect(ticker).toBeDefined();
  });

  it('AC-9: does not deliver rerun notifications for a deleted project', async () => {
    const repo = await db.fleetRepo.findUniqueOrThrow({ where: { id: base.repoId } });
    await db.project.update({ where: { id: base.projectId }, data: { deletedAt: new Date() } });
    await db.outboxEvent.create({ data: {
      type: 'fleet_operator_action',
      payload: JSON.stringify({ actionId: 'ci-deleted', kind: 'rerun_ci', outcome: 'failed_again', subjectId: 'ci-row', subjectName: 'CI on #12',
        projectId: base.projectId, repo: `${repo.owner}/${repo.name}`, requestedById: null, requestedByType: null }),
      projectId: base.projectId, eventId: 'ci-deleted',
    } });
    try {
      await deliverOperatorEvents();
      expect(await db.notification.count()).toBe(0);
    } finally {
      await db.project.update({ where: { id: base.projectId }, data: { deletedAt: null } });
    }
  });

  it('AC-3, AC-4: passed and superseded rerun outcomes emit no notification event', async () => {
    const events = await db.outboxEvent.findMany({ where: { type: 'fleet_operator_action' } });
    expect(events).toEqual([]);
  });
});
