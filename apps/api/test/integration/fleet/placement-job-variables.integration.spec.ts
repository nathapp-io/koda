import { canRunDbTests } from '../../helpers/test-environment';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { enrollRunner, FLEET_CAPS, type FleetHttpWorld, seedFleetHttpWorld, syncBody } from '../../helpers/fleet-fixtures';
import { asTestActor, fixtureDb } from '../../helpers/action-context';
import { PlacementService } from '../../../src/fleet/jobs/placement.service';
import { scopeKeyFor } from '../../../src/fleet/provider-credentials/provider-credential.domain';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('job variables placement (PG)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), prisma);
    runner = await enrollRunner(app.getHttpServer(), world.tokens.root, 'variables-runner');
  });
  afterAll(async () => { await app?.close(); });

  it('keeps a RUN job in a scope with a variable queued until the runner can deliver it', async () => {
    // Placement reads metadata only, so no store holds a value for this row.
    await prisma.secret.create({ data: {
      scope: 'PROJECT', scopeKey: scopeKeyFor({ scope: 'PROJECT', projectId: world.projectId, repoId: null }),
      projectId: world.projectId, repoId: null, name: 'BUILD_FLAG', level: 'LOW', deliveries: ['JOB_VARIABLE'],
      storeId: 'bao', storeKey: 'low/placement/1', createdById: world.ids.root, updatedById: world.ids.root,
    } });
    const job = await prisma.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'main', command: 'RUN', feature: 'variables-placement',
      profiles: [], selectorLabels: [], maxCostUsd: '1', requestedById: world.ids.dev, state: 'QUEUED',
    } });
    const now = new Date();
    const placement = asTestActor(app.get(PlacementService), { type: 'USER', id: world.ids.dev });

    const outcome = await placement.placeJob(job.id, now);
    expect(outcome.misfits).toEqual([{ runnerId: runner.runnerId, name: 'variables-runner', reason: 'job_variables' }]);
    expect(await placement.fillRunner(runner.runnerId, 1, now)).toBe(0);
    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ state: 'QUEUED', runnerId: null });

    await request(app.getHttpServer()).post('/api/fleet/runner/sync').set({ Authorization: `Bearer ${runner.apiKey}` })
      .send(syncBody({ freeSlots: 1, capabilities: { ...FLEET_CAPS, jobVariables: true } })).expect(200);

    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ state: 'ASSIGNED', runnerId: runner.runnerId });
  });
});
