import { canRunDbTests } from '../../helpers/test-environment';
/**
 * operator-leftovers US-009 — POST /fleet/runner/sync stores the runner's leftover report and the time of the
 * sync on the runner row: a later sync without the field keeps both, and an empty list stores an empty list
 * with a new time.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/runner-leftovers-sync.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { enrollRunner, FLEET_CAPS, FleetHttpWorld, seedFleetHttpWorld, syncBody } from '../../helpers/fleet-fixtures';
import type { JobLeftovers, SyncResponse } from '../../../src/fleet/common/protocol';
import { fixtureDb } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('runner leftovers sync (PG, operator-leftovers US-009)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  const saved = process.env.FLEET_SYNC_WAIT_MS;

  const leftovers: JobLeftovers[] = [
    { jobId: 'job-a', processes: 2, programs: ['bun', 'node'] },
    { jobId: 'job-b', processes: 1, programs: ['sleep'] },
  ];
  const sync = async (body: Record<string, unknown> = {}) =>
    data<SyncResponse>(await request(server).post('/api/fleet/runner/sync')
      .set({ Authorization: `Bearer ${runner.apiKey}` })
      .send({ ...syncBody(), ...body }).expect(200));
  const row = () => prisma.runner.findUniqueOrThrow({
    where: { id: runner.runnerId },
    select: { leftovers: true, leftoversAt: true },
  });
  const timeOf = (stored: { leftoversAt: Date | null }): number => {
    expect(stored.leftoversAt).toBeInstanceOf(Date);
    return stored.leftoversAt instanceof Date ? stored.leftoversAt.getTime() : Number.NaN;
  };

  beforeAll(async () => {
    // No long poll: each sync answers at once, so the assertions do not wait out FLEET_SYNC_WAIT_MS.
    process.env.FLEET_SYNC_WAIT_MS = '0';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'box-1', { capabilities: { ...FLEET_CAPS, leftovers: true } });
  });
  afterAll(async () => {
    await app.close();
    if (saved === undefined) delete process.env.FLEET_SYNC_WAIT_MS;
    else process.env.FLEET_SYNC_WAIT_MS = saved;
  });

  it('AC-9: a sync with leftovers stores the list and the time of the sync', async () => {
    const before = Date.now();
    await sync({ leftovers });
    const after = Date.now();
    const stored = await row();
    expect(stored.leftovers).toEqual(leftovers);
    expect(timeOf(stored)).toBeGreaterThanOrEqual(before);
    expect(timeOf(stored)).toBeLessThanOrEqual(after);
  });

  it('AC-10: a later sync without the field keeps the stored list and its time', async () => {
    await sync({ leftovers });
    const before = await row();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await sync();
    const after = await row();
    expect(after.leftovers).toEqual(leftovers);
    expect(after.leftoversAt).toEqual(before.leftoversAt);
  });

  it('AC-11: a later sync with an empty list stores an empty list and a new time', async () => {
    await sync({ leftovers });
    const before = await row();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await sync({ leftovers: [] });
    const after = await row();
    expect(after.leftovers).toEqual([]);
    expect(timeOf(after)).toBeGreaterThan(timeOf(before));
  });
});
