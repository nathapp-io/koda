import { canRunDbTests } from '../../helpers/test-environment';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { enrollRunner, FLEET_CAPS, FleetHttpWorld, seedFleetHttpWorld, syncBody } from '../../helpers/fleet-fixtures';
import type { SyncResponse } from '../../../src/fleet/common/protocol';
import { fixtureDb } from '../../helpers/action-context';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('runner leftover stop delivery (PG, operator-leftovers US-012)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  const saved = process.env.FLEET_SYNC_WAIT_MS;

  const sync = async () => data<SyncResponse>(await request(server).post('/api/fleet/runner/sync')
    .set({ Authorization: `Bearer ${runner.apiKey}` }).send(syncBody()).expect(200));
  const requestStop = async (jobIds: string[], requestedAt = new Date()) => prisma.runner.update({
    where: { id: runner.runnerId }, data: { leftoverStopJobIds: jobIds, leftoverStopRequestedAt: requestedAt },
  });

  beforeAll(async () => {
    process.env.FLEET_SYNC_WAIT_MS = '0';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'box-1', { capabilities: { ...FLEET_CAPS, leftovers: true } });
  });
  beforeEach(async () => {
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { enabled: true, leftoverStopJobIds: [], leftoverStopRequestedAt: null, restartRequestedAt: null, restartRequestedBootId: null } });
  });
  afterAll(async () => {
    await app.close();
    if (saved === undefined) delete process.env.FLEET_SYNC_WAIT_MS;
    else process.env.FLEET_SYNC_WAIT_MS = saved;
  });

  it('AC-1: delivers stored ids once and omits the key on the next sync', async () => {
    await requestStop(['job-a', 'job-b']);
    expect(await sync()).toMatchObject({ stopLeftovers: ['job-a', 'job-b'] });
    expect(Object.hasOwn(await sync(), 'stopLeftovers')).toBe(false);
    expect(await prisma.runner.findUniqueOrThrow({ where: { id: runner.runnerId }, select: { leftoverStopJobIds: true, leftoverStopRequestedAt: true } }))
      .toEqual({ leftoverStopJobIds: [], leftoverStopRequestedAt: null });
  });

  it('AC-2: clears a request older than five minutes without sending it', async () => {
    await requestStop(['job-old'], new Date(Date.now() - 5 * 60_000 - 1));
    expect(Object.hasOwn(await sync(), 'stopLeftovers')).toBe(false);
    expect(await prisma.runner.findUniqueOrThrow({ where: { id: runner.runnerId }, select: { leftoverStopJobIds: true, leftoverStopRequestedAt: true } }))
      .toEqual({ leftoverStopJobIds: [], leftoverStopRequestedAt: null });
  });

  it('AC-6: clears but does not send a request after the runner is disabled', async () => {
    await requestStop(['job-disabled']);
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { enabled: false } });
    expect(Object.hasOwn(await sync(), 'stopLeftovers')).toBe(false);
    expect(await prisma.runner.findUniqueOrThrow({ where: { id: runner.runnerId }, select: { leftoverStopJobIds: true, leftoverStopRequestedAt: true } }))
      .toEqual({ leftoverStopJobIds: [], leftoverStopRequestedAt: null });
  });

  it('AC-7: returns restart and leftover stops together', async () => {
    await requestStop(['job-both']);
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { restartRequestedAt: new Date(), restartRequestedBootId: 'boot-1' } });
    const result = await sync();
    expect(result.restart).toBe(true);
    expect(result.stopLeftovers).toEqual(['job-both']);
  });
});
