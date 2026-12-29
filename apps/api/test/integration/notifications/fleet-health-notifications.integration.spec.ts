import request from 'supertest';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { NotificationsRepository } from '../../../src/notifications/notifications.repository';
import { FleetHealthAlertsRepository } from '../../../src/notifications/fleet/fleet-health-alerts.repository';
import { asTestActor } from '../../helpers/action-context';
import { data } from '../../helpers/http-app';
import { canRunDbTests } from '../../helpers/test-environment';
/**
 * Fleet S4a §2.4 — health episodes on PG: one alert and one notification per episode, closed on recovery,
 * a second outage is a new episode; expiring credentials; closed alerts purged after 30 days.
 * Run: cd apps/api && bun run test:scoped test/integration/notifications/fleet-health-notifications.integration.spec.ts
 */
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { expectGuardActive, fixtureDb } from '../../helpers/action-context';
import { FLEET_CAPS, FleetHttpWorld, insertRunner, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { outboxRecord } from '../../helpers/outbox-record';
import { FanOutPublisher } from '../../../src/outbox/fan-out-publisher';
import { FleetHealthDetector } from '../../../src/notifications/fleet/fleet-health.detector';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 20_000 });

describeIntegration('fleet health notifications (PG)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let detector: FleetHealthDetector;
  let publisher: FanOutPublisher;
  let notifications: NotificationsRepository;
  let alerts: FleetHealthAlertsRepository;
  // Past the detector's boot grace (runnerOfflineSec = 90 under test config).
  const later = (ms = 0) => new Date(Date.now() + 120_000 + ms);

  const deliver = async (): Promise<void> => {
    for (const row of await prisma.outboxEvent.findMany({ where: { type: 'fleet_health_alert' }, orderBy: { createdAt: 'asc' } })) {
      await publisher.publish(outboxRecord(row.type, JSON.parse(row.payload), { id: row.id, metadata: { projectId: row.projectId, eventId: row.eventId } }));
    }
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true });
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), prisma);
    detector = app.get(FleetHealthDetector);
    publisher = app.get(FanOutPublisher);
    notifications = asTestActor(app.get(NotificationsRepository), { type: 'SYSTEM', id: 'seed' });
    alerts = app.get(FleetHealthAlertsRepository);
  });
  afterAll(async () => {
    await app.close();
  });
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    await prisma.runner.deleteMany();
    await prisma.fleetHealthAlert.deleteMany();
    await prisma.outboxEvent.deleteMany();
    await prisma.notification.deleteMany();
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('offline -> one episode and one admin notification; back online closes it; a second outage is new', async () => {
    const r = await insertRunner(prisma, { name: 'wk-mac', lastSeenAt: new Date(Date.now() - 3_600_000), createdById: world.ids.root });
    expect(await detector.detect(later())).toEqual({ opened: 1, closed: 0 });
    expect(await detector.detect(later(60_000))).toEqual({ opened: 0, closed: 0 });
    await deliver();
    await deliver();
    expect((await prisma.notification.findMany({ where: { userId: world.ids.root } })).map((x) => x.kind)).toEqual(['runner_offline']);
    expect(await prisma.notification.count({ where: { userId: world.ids.dev } })).toBe(0);

    await prisma.runner.update({ where: { id: r.id }, data: { lastSeenAt: later(60_000) } });
    expect(await detector.detect(later(60_000))).toEqual({ opened: 0, closed: 1 });
    await prisma.runner.update({ where: { id: r.id }, data: { lastSeenAt: new Date(Date.now() - 3_600_000) } });
    expect(await detector.detect(later(120_000))).toEqual({ opened: 1, closed: 0 });
    expect(await prisma.outboxEvent.count({ where: { type: 'fleet_health_alert', projectId: null } })).toBe(2);
  });

  const seedNotification = (sourceId: string, userId = world.ids.root, readAt: Date | null = null, sourceType = 'fleet_health_alert') =>
    prisma.notification.create({ data: {
      userId, category: 'FLEET_HEALTH', kind: 'runner_offline', title: 'Runner is offline', link: '/admin/fleet/runners',
      sourceType, sourceId, readAt,
    } });

  it('AC-1: resolves and reads every matching notification across users', async () => {
    const first = await seedNotification('a1');
    const second = await seedNotification('a1', world.ids.dev);
    const now = later();
    expect(await notifications.resolveBySource('fleet_health_alert', ['a1'], now)).toBe(2);
    expect(await prisma.notification.findMany({ where: { id: { in: [first.id, second.id] } } }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: first.id, readAt: now, resolvedAt: now }), expect.objectContaining({ id: second.id, readAt: now, resolvedAt: now })]));
  });

  it('AC-2: preserves earlier readAt and resolvedAt on repeated resolution', async () => {
    const earlier = new Date('2026-10-01T00:00:00Z');
    const row = await seedNotification('a1', world.ids.root, earlier);
    const now = later();
    expect(await notifications.resolveBySource('fleet_health_alert', ['a1'], now)).toBe(1);
    expect(await notifications.resolveBySource('fleet_health_alert', ['a1'], later(60_000))).toBe(0);
    expect(await prisma.notification.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ readAt: earlier, resolvedAt: now });
  });

  it('AC-3: leaves a2 and another source type unchanged', async () => {
    await seedNotification('a1');
    const other = await seedNotification('a2');
    const otherType = await seedNotification('a1', world.ids.root, null, 'fleet_job');
    const before = await prisma.notification.findMany({ where: { id: { in: [other.id, otherType.id] } } });
    expect(await notifications.resolveBySource('fleet_health_alert', ['a1'], later())).toBe(1);
    expect(await prisma.notification.findMany({ where: { id: { in: [other.id, otherType.id] } } })).toEqual(before);
  });

  it('AC-4: empty source ids return zero and issue no updates', async () => {
    await seedNotification('a1');
    const before = await prisma.notification.findMany();
    expect(await notifications.resolveBySource('fleet_health_alert', [], later())).toBe(0);
    expect(await prisma.notification.findMany()).toEqual(before);
  });

  it('AC-7: the admin inbox returns read and resolved history after recovery', async () => {
    const r = await insertRunner(prisma, { lastSeenAt: new Date(0), createdById: world.ids.root });
    await detector.detect(later());
    await deliver();
    const row = await prisma.notification.findFirstOrThrow({ where: { userId: world.ids.root } });
    const now = later();
    await prisma.runner.update({ where: { id: r.id }, data: { lastSeenAt: now } });
    expect(await detector.detect(now)).toEqual({ opened: 0, closed: 1 });
    const response = await request(app.getHttpServer()).get('/api/me/notifications').set('Authorization', `Bearer ${world.tokens.root}`).expect(200);
    expect(data<{ records: unknown[] }>(response).records).toContainEqual(expect.objectContaining({ id: row.id, readAt: now.toISOString(), resolvedAt: now.toISOString() }));
  });

  it('AC-12: a purged or absent alert is closed', async () => {
    expect(await alerts.isClosed('missing-alert')).toBe(true);
  });

  it('AC-13: closing without notifications commits and resolves zero rows', async () => {
    const r = await insertRunner(prisma, { lastSeenAt: later(), createdById: world.ids.root });
    const alert = await prisma.fleetHealthAlert.create({ data: { kind: 'runner_offline', subjectKey: r.id } });
    // `MissionNoticeStoreModule` provides NotificationsRepository for itself (missions-attention US-003),
    // so the detector holds its own module's instance: spy on the class, so either instance is intercepted.
    const resolve = vi.spyOn(NotificationsRepository.prototype, 'resolveBySource');
    const now = later();
    expect(await detector.detect(now)).toEqual({ opened: 0, closed: 1 });
    expect(resolve).toHaveBeenCalledExactlyOnceWith('fleet_health_alert', [alert.id], now);
    expect(await resolve.mock.results[0].value).toBe(0);
    expect(await prisma.fleetHealthAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({ closedAt: now });
    expect(await prisma.notification.count()).toBe(0);
  });

  it('AC-14: resolution failure rolls back close and audit, then the next tick retries', async () => {
    const r = await insertRunner(prisma, { lastSeenAt: later(), createdById: world.ids.root });
    const alert = await prisma.fleetHealthAlert.create({ data: { kind: 'runner_offline', subjectKey: r.id } });
    await seedNotification(alert.id);
    const before = await prisma.auditEntry.count({ where: { key: 'system.health.detect' } });
    const resolve = vi.spyOn(NotificationsRepository.prototype, 'resolveBySource').mockRejectedValueOnce(new Error('resolution failed'));
    await expect(detector.detect(later())).rejects.toThrow('resolution failed');
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(await prisma.fleetHealthAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({ closedAt: null });
    expect(await prisma.auditEntry.count({ where: { key: 'system.health.detect' } })).toBe(before);
    resolve.mockRestore();
    expect(await detector.detect(later())).toEqual({ opened: 0, closed: 1 });
    expect(await prisma.auditEntry.count({ where: { key: 'system.health.detect' } })).toBe(before + 1);
  });

  it('AC-15: delivery after close immediately reconciles the late notification', async () => {
    const r = await insertRunner(prisma, { lastSeenAt: new Date(0), createdById: world.ids.root });
    await detector.detect(later());
    await prisma.runner.update({ where: { id: r.id }, data: { lastSeenAt: later() } });
    expect(await detector.detect(later())).toEqual({ opened: 0, closed: 1 });
    expect(await prisma.notification.count()).toBe(0);
    await deliver();
    expect(await prisma.notification.findFirstOrThrow({ where: { userId: world.ids.root } }))
      .toMatchObject({ resolvedAt: expect.any(Date), readAt: expect.any(Date) });
  });

  it('F1: a mixed close race resolves only the alert closed by this detector', async () => {
    const now = later();
    const recovered = await insertRunner(prisma, { lastSeenAt: now, createdById: world.ids.root });
    const stillOffline = await insertRunner(prisma, { lastSeenAt: new Date(0), createdById: world.ids.root });
    const lost = await prisma.fleetHealthAlert.create({ data: { kind: 'runner_offline', subjectKey: recovered.id } });
    const won = await prisma.fleetHealthAlert.create({ data: { kind: 'credential_expiring', subjectKey: `${recovered.id}:old-provider` } });
    const open = await prisma.fleetHealthAlert.create({ data: { kind: 'runner_offline', subjectKey: stillOffline.id } });
    const lostNote = await seedNotification(lost.id);
    const wonNote = await seedNotification(won.id);
    const openNote = await seedNotification(open.id);
    const close = alerts.close.bind(alerts);
    let release!: () => void;
    let reached!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const planned = new Promise<void>((resolve) => { reached = resolve; });
    vi.spyOn(alerts, 'close').mockImplementationOnce(async (ids, at) => {
      expect([...ids].sort()).toEqual([lost.id, won.id].sort());
      reached();
      await hold;
      return close(ids, at);
    });
    const resolve = vi.spyOn(NotificationsRepository.prototype, 'resolveBySource');
    const auditsBefore = await prisma.auditEntry.count({ where: { key: 'system.health.detect', summary: 'closed 1' } });
    const detecting = detector.detect(now);
    await planned;
    const competingAt = new Date(now.getTime() - 1_000);
    let result: { opened: number; closed: number } | undefined;
    try {
      // A separate transaction wins one ID after this detector planned its batch, before its close SQL.
      await app.get<ITransactionManager>(TRANSACTION_MANAGER).run(async () => {
        await prisma.fleetHealthAlert.update({ where: { id: lost.id }, data: { closedAt: competingAt } });
      });
    } finally {
      release();
      result = await detecting;
    }
    expect(result).toEqual({ opened: 0, closed: 1 });
    expect(resolve).toHaveBeenCalledExactlyOnceWith('fleet_health_alert', [won.id], now);
    expect(await prisma.notification.findUniqueOrThrow({ where: { id: wonNote.id } })).toMatchObject({ readAt: now, resolvedAt: now });
    for (const id of [lostNote.id, openNote.id]) {
      expect(await prisma.notification.findUniqueOrThrow({ where: { id } })).toMatchObject({ readAt: null, resolvedAt: null });
    }
    expect(await prisma.fleetHealthAlert.findUniqueOrThrow({ where: { id: lost.id } })).toMatchObject({ closedAt: competingAt });
    expect(await prisma.fleetHealthAlert.findUniqueOrThrow({ where: { id: won.id } })).toMatchObject({ closedAt: now });
    expect(await prisma.fleetHealthAlert.findUniqueOrThrow({ where: { id: open.id } })).toMatchObject({ closedAt: null });
    expect(await prisma.auditEntry.count({ where: { key: 'system.health.detect', summary: 'closed 1' } })).toBe(auditsBefore + 1);
  });

  it('isClosed waits for an in-flight close and sees the committed state', async () => {
    const alert = await prisma.fleetHealthAlert.create({ data: { kind: 'runner_offline', subjectKey: 'lock-test' } });
    expect(await alerts.isClosed(alert.id)).toBe(false);
    const tx = app.get<ITransactionManager>(TRANSACTION_MANAGER);
    let release!: () => void;
    let locked!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    const acquired = new Promise<void>((r) => { locked = r; });
    const close = tx.run(async () => {
      await prisma.fleetHealthAlert.update({ where: { id: alert.id }, data: { closedAt: later() } });
      locked();
      await hold;
    }, { timeout: 15_000 });
    await acquired;
    let settled = false;
    const read = tx.run(async () => alerts.isClosed(alert.id)).then((result) => { settled = true; return result; });
    let result: boolean | undefined;
    try {
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const [{ count }] = await prisma.$queryRaw<Array<{ count: bigint }>>`
          SELECT count(*) FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%FleetHealthAlert%' AND state = 'active'`;
        if (count > 0n) { waiting = true; break; }
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(waiting).toBe(true);
      expect(settled).toBe(false);
    } finally {
      release();
      await close;
      result = await read;
    }
    expect(result).toBe(true);
  });

  it('an OAuth credential entering the expiry window opens a credential alert', async () => {
    const expires = new Date(Date.now() + 2 * 86_400_000).toISOString();
    await insertRunner(prisma, {
      name: 'cred-runner', createdById: world.ids.root, lastSeenAt: later(),
      capabilities: { ...FLEET_CAPS, credentials: [{ providerId: 'openai-codex', available: true, stored: { kind: 'oauth', expires, expired: false }, ambient: false }] },
    });
    expect(await detector.detect(later())).toEqual({ opened: 1, closed: 0 });
    await deliver();
    expect((await prisma.notification.findMany({ where: { userId: world.ids.root } }))[0])
      .toMatchObject({ kind: 'credential_expiring', link: '/admin/fleet/credentials' });
  });
});
