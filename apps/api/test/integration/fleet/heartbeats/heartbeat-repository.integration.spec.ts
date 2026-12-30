/**
 * US-001: Heartbeat rows against PostgreSQL.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/heartbeats/heartbeat-repository.integration.spec.ts
 */
import { HeartbeatReader } from '../../../../src/fleet/heartbeats/heartbeat.reader';
import type { HeartbeatRecord, NewHeartbeat } from '../../../../src/fleet/heartbeats/domain/heartbeat.domain';
import { PrismaHeartbeatRepository } from '../../../../src/fleet/heartbeats/prisma-heartbeat.repository';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';
import { createTestPrismaClient } from '../../../helpers/test-prisma';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const expectedFrom = new Date('2027-03-01T00:00:00.000Z');
const now = new Date('2027-03-01T00:30:00.000Z');

const seed = (name: string, over: Partial<NewHeartbeat> = {}): NewHeartbeat => ({
  name,
  tokenHash: `hash-${name}`,
  intervalSec: 3600,
  graceSec: 300,
  expectedFrom,
  ...over,
});

describeIntegration('PrismaHeartbeatRepository (PG)', () => {
  const prisma = createTestPrismaClient();
  const repo = new PrismaHeartbeatRepository({ client: prisma } as never);
  const reader = new HeartbeatReader(repo);

  beforeAll(async () => {
    await resetDb();
  });
  beforeEach(async () => {
    await prisma.heartbeat.deleteMany();
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('AC-7: ping with a stored hash answers true and stamps lastPingAt and lastPingOk', async () => {
    await repo.create(seed('nightly-backup'));

    const pinged = await repo.ping('hash-nightly-backup', true, now);

    expect(pinged).toBe(true);
    const row = await prisma.heartbeat.findUniqueOrThrow({ where: { name: 'nightly-backup' } });
    expect(row.lastPingAt).toEqual(now);
    expect(row.lastPingOk).toBe(true);

    const failedAt = new Date('2027-03-01T01:30:00.000Z');
    expect(await repo.ping('hash-nightly-backup', false, failedAt)).toBe(true);
    const afterFailure = await prisma.heartbeat.findUniqueOrThrow({ where: { name: 'nightly-backup' } });
    expect(afterFailure.lastPingAt).toEqual(failedAt);
    expect(afterFailure.lastPingOk).toBe(false);
  });

  it('AC-8: ping with an unknown hash answers false and changes no row', async () => {
    const created = await repo.create(seed('nightly-backup'));

    expect(await repo.ping('hash-of-nothing', true, now)).toBe(false);

    const row = await prisma.heartbeat.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.lastPingAt).toBeNull();
    expect(row.lastPingOk).toBeNull();
  });

  it('AC-9: create with a name that exists rejects with a unique violation of the database', async () => {
    await repo.create(seed('nightly-backup'));

    await expect(repo.create(seed('nightly-backup', { tokenHash: 'hash-other' }))).rejects.toMatchObject({ code: 'P2002' });
  });

  it('AC-10: HeartbeatReader.list answers the stored heartbeats by name', async () => {
    await repo.create(seed('zebra'));
    await repo.create(seed('alpha'));
    await repo.create(seed('middle'));

    const heartbeats = await reader.list();

    expect(heartbeats.map((h) => h.name)).toEqual(['alpha', 'middle', 'zebra']);
    expect(heartbeats[0]).toMatchObject({
      name: 'alpha',
      tokenHash: 'hash-alpha',
      intervalSec: 3600,
      graceSec: 300,
      expectedFrom,
      lastPingAt: null,
      lastPingOk: null,
    });
  });

  it('AC-11: hasTokenHash answers true for a stored hash and leaves lastPingAt as it was', async () => {
    const created = await repo.create(seed('nightly-backup'));
    await repo.ping('hash-nightly-backup', true, now);
    const before = await prisma.heartbeat.findUniqueOrThrow({ where: { id: created.id } });

    expect(await repo.hasTokenHash('hash-nightly-backup')).toBe(true);
    expect(await repo.hasTokenHash('hash-of-nothing')).toBe(false);

    const after = await prisma.heartbeat.findUniqueOrThrow({ where: { id: created.id } });
    expect(after.lastPingAt).toEqual(before.lastPingAt);
    expect(after.lastPingOk).toEqual(before.lastPingOk);
  });

  it('finds, counts, updates and deletes a heartbeat', async () => {
    expect(await repo.find('missing')).toBeNull();
    expect(await repo.update('missing', { name: 'gone' })).toBeNull();
    expect(await repo.delete('missing')).toBe(false);
    expect(await repo.count()).toBe(0);

    const created: HeartbeatRecord = await repo.create(seed('nightly-backup'));
    expect(await repo.count()).toBe(1);
    expect(await repo.find(created.id)).toEqual(created);

    const updated = await repo.update(created.id, { name: 'weekly-backup', intervalSec: 604_800, graceSec: 600 });
    expect(updated).toMatchObject({ id: created.id, name: 'weekly-backup', intervalSec: 604_800, graceSec: 600 });
    expect(updated?.tokenHash).toBe('hash-nightly-backup');

    expect(await repo.delete(created.id)).toBe(true);
    expect(await repo.find(created.id)).toBeNull();
  });
});
