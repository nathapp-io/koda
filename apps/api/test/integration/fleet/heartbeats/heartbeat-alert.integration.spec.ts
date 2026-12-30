/**
 * US-005: a stored late heartbeat becomes one in-app notification for each global admin, in
 * FLEET_HEALTH, from the detector's own run.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/heartbeats/heartbeat-alert.integration.spec.ts
 */
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { FleetHealthDetector } from '../../../../src/notifications/fleet/fleet-health.detector';
import { FanOutPublisher } from '../../../../src/outbox/fan-out-publisher';
import { grantBaseline, grantRole } from '../../../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb } from '../../../helpers/action-context';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { outboxRecord } from '../../../helpers/outbox-record';
import { bootHttpApp, TEST_PASSWORD_HASH } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 30_000 });

describeIntegration('heartbeat alerts (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let detector: FleetHealthDetector;
  let publisher: FanOutPublisher;
  /** The second global admin: the world's `root` is the first. */
  let otherAdminId: string;
  /** Past the detector's boot grace (runnerOfflineSec = 90 under test config). */
  const later = (ms = 0): Date => new Date(Date.now() + 120_000 + ms);

  /** A stored heartbeat. By default one that was expected a day ago and was never pinged: it is late. */
  const storeHeartbeat = (
    over: Partial<{ name: string; expectedFrom: Date; lastPingAt: Date | null; lastPingOk: boolean | null }> = {},
  ) => db.heartbeat.create({
    data: {
      name: over.name ?? 'nightly-backup',
      tokenHash: `hash-${Math.random().toString(36).slice(2)}`,
      intervalSec: 3600,
      graceSec: 300,
      expectedFrom: over.expectedFrom ?? new Date(Date.now() - 86_400_000),
      lastPingAt: over.lastPingAt ?? null,
      lastPingOk: over.lastPingOk ?? null,
    },
    select: { id: true },
  });

  /** Runs the outbox fan-out, as the outbox relay does in production. */
  const deliver = async (): Promise<void> => {
    for (const row of await db.outboxEvent.findMany({ where: { type: 'fleet_health_alert' }, orderBy: { createdAt: 'asc' } })) {
      await publisher.publish(outboxRecord(row.type, JSON.parse(row.payload), {
        id: row.id, metadata: { projectId: row.projectId, eventId: row.eventId },
      }));
    }
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), db);
    detector = app.get(FleetHealthDetector);
    publisher = app.get(FanOutPublisher);
    const otherAdmin = await db.user.create({
      data: { email: 'other-admin@koda.test', name: 'Other admin', passwordHash: TEST_PASSWORD_HASH },
    });
    await grantBaseline(db, { type: 'USER', id: otherAdmin.id });
    await grantRole(db, { type: 'USER', id: otherAdmin.id }, 'admin', null);
    otherAdminId = otherAdmin.id;
  });
  afterAll(async () => {
    await app?.close();
  });
  beforeEach(async () => {
    await db.heartbeat.deleteMany();
    await db.runner.deleteMany();
    await db.fleetHealthAlert.deleteMany();
    await db.outboxEvent.deleteMany();
    await db.notification.deleteMany();
  });

  it('AC-1: a stored late heartbeat leads to one notification for each global admin', async () => {
    const heartbeat = await storeHeartbeat();
    // Control: a heartbeat whose next ping is due tomorrow opens nothing and tells nobody.
    await storeHeartbeat({ name: 'fresh-beacon', expectedFrom: new Date(Date.now() + 86_400_000) });

    expect(await detector.detect(later())).toEqual({ opened: 1, closed: 0 });
    // A second tick and a second delivery change nothing: the episode is one, its notifications one each.
    expect(await detector.detect(later(60_000))).toEqual({ opened: 0, closed: 0 });
    await deliver();
    await deliver();

    const alert = await db.fleetHealthAlert.findFirstOrThrow({ where: { kind: 'heartbeat_missed', subjectKey: heartbeat.id } });
    expect(alert.closedAt).toBeNull();
    const rows = await db.notification.findMany({ orderBy: { userId: 'asc' } });
    expect(rows.map((row) => row.userId).sort()).toEqual([world.ids.root, otherAdminId].sort());
    for (const row of rows) {
      expect(row).toMatchObject({
        category: 'FLEET_HEALTH',
        kind: 'heartbeat_late',
        title: 'Heartbeat nightly-backup is late',
        link: '/admin/operator',
        params: { name: 'nightly-backup' },
        sourceType: 'fleet_health_alert',
        sourceId: alert.id,
      });
    }
    expect(await db.notification.count({ where: { userId: { in: [world.ids.dev, world.ids.viewer, world.ids.outsider] } } })).toBe(0);
  });
});
