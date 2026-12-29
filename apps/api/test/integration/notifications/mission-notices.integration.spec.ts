/**
 * Missions attention US-003 — the `FleetMissionNotice` rows and a late delivery against PostgreSQL.
 * Run: cd apps/api && bun run test:scoped test/integration/notifications/mission-notices.integration.spec.ts
 */
import { NathApplication } from '@nathapp/nestjs-app';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { PrismaClient } from '../../../src/generated/prisma/client';
import type { FleetMissionNoticePayload } from '../../../src/notifications/fleet/fleet-notification-events';
import { FleetMissionNoticeSubscriber } from '../../../src/notifications/fleet/fleet-mission-notice.subscriber';
import { MissionNoticeTracker } from '../../../src/notifications/fleet/mission-notice-tracker.service';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { seedFleetBase } from '../../helpers/fleet-fixtures';
import { bootHttpApp } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 20_000 });

describeIntegration('mission notices (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let tracker: MissionNoticeTracker;
  let subscriber: FleetMissionNoticeSubscriber;
  let tx: ITransactionManager;
  let base: { adminId: string; projectId: string; projectSlug: string; repoId: string };
  /** A second repository: one repository holds one live mission, and one test closes a notice beside another mission. */
  let otherRepoId: string;
  let seq = 0;
  const at = (offsetMs = 0) => new Date(Date.parse('2027-02-01T12:00:00.000Z') + offsetMs);
  /** The writes of the tracker and the subscriber run as the system component the outbox uses. */
  const asNotice = <T>(fn: () => Promise<T>): Promise<T> =>
    withTestActor({ type: 'SYSTEM', id: 'notification' }, fn);

  const newMission = async (state = 'RUNNING', repoId = base.repoId): Promise<string> => {
    seq += 1;
    const row = await db.fleetMission.create({
      data: {
        projectId: base.projectId, repoId, name: `notice-m${seq}`, branch: `mission/notice-m${seq}`,
        planPath: 'docs/plan.md', model: 'provider/model', costCapUsd: '5', protectedPaths: [],
        state, createdByType: 'USER', createdById: base.adminId,
      },
    });
    return row.id;
  };

  const seedNotice = (id: string, missionId: string, kind: string, itemIds: string[] = [], closedAt: Date | null = null) =>
    db.fleetMissionNotice.create({ data: { id, missionId, kind, itemIds, closedAt } });

  const seedNotification = (noticeId: string) => db.notification.create({
    data: {
      userId: base.adminId, projectId: base.projectId, category: 'FLEET_NEEDS_YOU', kind: 'mission_items',
      title: 'Mission needs you', link: `/web/missions/${noticeId}`, sourceType: 'fleet_mission', sourceId: noticeId,
    },
  });

  const payload = (
    noticeId: string, missionId: string, notice: FleetMissionNoticePayload['notice'],
  ): FleetMissionNoticePayload => ({
    noticeId, missionId, projectId: base.projectId, mission: 'demo', approvalRequestId: null,
    creatorType: 'USER', creatorId: base.adminId, notice,
  });

  const handle = (p: FleetMissionNoticePayload) => asNotice(() => subscriber.handle(p));

  const notificationsOf = (noticeId: string) =>
    db.notification.findMany({ where: { sourceType: 'fleet_mission', sourceId: noticeId } });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    base = await seedFleetBase(db);
    otherRepoId = (await db.fleetRepo.create({
      data: {
        projectId: base.projectId, provider: 'github', owner: 'acme', name: 'other', defaultBranch: 'main',
        githubInstallationId: BigInt(78), createdById: base.adminId,
      },
    })).id;
    tracker = app.get(MissionNoticeTracker);
    subscriber = app.get(FleetMissionNoticeSubscriber);
    tx = app.get<ITransactionManager>(TRANSACTION_MANAGER);
  }, 120_000);

  afterAll(async () => { await app?.close(); });

  beforeEach(async () => {
    await db.notification.deleteMany();
    await db.fleetMissionNotice.deleteMany();
    await db.fleetMission.deleteMany();
  });

  it('AC-8: opening the same notice id twice keeps one row and does not throw', async () => {
    const missionId = await newMission();
    const notice = { id: 'n-same', missionId, kind: 'budget' as const, itemIds: [] };
    await asNotice(() => tracker.open(notice));
    await expect(asNotice(() => tracker.open(notice))).resolves.toBeUndefined();
    const rows = await db.fleetMissionNotice.findMany({ where: { id: 'n-same' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'n-same', missionId, kind: 'budget', itemIds: [], closedAt: null });
  });

  it('AC-9: closeOver for a RUNNING mission closes its paused row, resolves its notification, and leaves the rest', async () => {
    const missionId = await newMission('RUNNING');
    const otherId = await newMission('RUNNING', otherRepoId);
    await seedNotice('paused-n', missionId, 'paused');
    await seedNotice('items-n', missionId, 'items', ['i1']);
    await seedNotice('other-paused', otherId, 'paused');
    const pausedNote = await seedNotification('paused-n');
    const itemsNote = await seedNotification('items-n');
    const otherNote = await seedNotification('other-paused');
    const now = at();

    expect(await asNotice(() => tracker.closeOver(missionId, { state: 'RUNNING', openItemIds: ['i1'] }, now))).toBe(1);

    expect(await db.fleetMissionNotice.findUniqueOrThrow({ where: { id: 'paused-n' } })).toMatchObject({ closedAt: now });
    expect(await db.fleetMissionNotice.findUniqueOrThrow({ where: { id: 'items-n' } })).toMatchObject({ closedAt: null });
    expect(await db.fleetMissionNotice.findUniqueOrThrow({ where: { id: 'other-paused' } })).toMatchObject({ closedAt: null });
    expect(await db.notification.findUniqueOrThrow({ where: { id: pausedNote.id } }))
      .toMatchObject({ resolvedAt: now, readAt: now });
    for (const note of [itemsNote, otherNote]) {
      expect(await db.notification.findUniqueOrThrow({ where: { id: note.id } }))
        .toMatchObject({ resolvedAt: null, readAt: null });
    }
  });

  it('AC-10: a delivery of a notice whose row is closed leaves one resolved notification', async () => {
    const missionId = await newMission();
    await seedNotice('closed-n', missionId, 'paused', [], at(-1_000));
    await handle(payload('closed-n', missionId, { kind: 'paused', reason: 'budget', detail: null }));
    const rows = await notificationsOf('closed-n');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      userId: base.adminId, kind: 'mission_paused', readAt: expect.any(Date), resolvedAt: expect.any(Date),
    });
  });

  it('AC-11: a completed notice, which has no row, leaves its notification unresolved', async () => {
    const missionId = await newMission('COMPLETED');
    await handle(payload('completed-n', missionId, { kind: 'completed' }));
    const rows = await notificationsOf('completed-n');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'mission_completed', resolvedAt: null });
  });

  it('AC-12: a notice whose row is open leaves the notification unresolved and unread', async () => {
    const missionId = await newMission();
    await seedNotice('open-n', missionId, 'items', ['i1']);
    await handle(payload('open-n', missionId, { kind: 'items', count: 1, text: 'Which port?' }));
    const rows = await notificationsOf('open-n');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'mission_items', resolvedAt: null, readAt: null });
  });

  it('AC-13: a delivery waits for an in-flight close and resolves the notification after the commit', async () => {
    const missionId = await newMission('RUNNING');
    await seedNotice('racing-n', missionId, 'paused');
    let release!: () => void;
    let locked!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const acquired = new Promise<void>((resolve) => { locked = resolve; });
    const closing = tx.run(async () => {
      await asNotice(() => tracker.closeOver(missionId, { state: 'RUNNING', openItemIds: [] }, at()));
      locked();
      await hold;
    }, { timeout: 15_000 });
    await acquired;

    let handled!: Promise<void>;
    let handlerSettled = false;
    try {
      handled = handle(payload('racing-n', missionId, { kind: 'paused', reason: 'budget', detail: null }))
        .then(() => { handlerSettled = true; });
      // The delivery is stored; its isClosed read waits on the row's share lock until the close commits.
      let delivered = false;
      for (let attempt = 0; attempt < 200 && !delivered; attempt += 1) {
        delivered = (await notificationsOf('racing-n')).length === 1;
        if (!delivered) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(delivered).toBe(true);
      let waiting = false;
      for (let attempt = 0; attempt < 100 && !waiting; attempt += 1) {
        const [{ count }] = await db.$queryRaw<Array<{ count: bigint }>>`
          SELECT count(*) FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%FleetMissionNotice%' AND state = 'active'`;
        waiting = count > 0n;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      expect(handlerSettled).toBe(false);
      expect((await notificationsOf('racing-n'))[0]).toMatchObject({ resolvedAt: null, readAt: null });
    } finally {
      release();
      await closing;
    }
    await handled;

    expect((await notificationsOf('racing-n'))[0])
      .toMatchObject({ resolvedAt: expect.any(Date), readAt: expect.any(Date) });
  });
});
