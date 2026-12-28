import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../../src/generated/prisma/client';
import { FleetJobsService } from '../../../../src/fleet/jobs/fleet-jobs.service';
import { runWithActionContext } from '../../../../src/action-context/action-context';
import { DuplicateMissionReviewError } from '../../../../src/fleet/jobs/domain/fleet-job.domain';
import { PrismaMissionRepository } from '../../../../src/fleet/missions/prisma-mission.repository';
import { fixtureDb } from '../../../helpers/action-context';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { bootHttpApp } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('mission review job dispatch (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let jobs: FleetJobsService;
  let missions: PrismaMissionRepository;
  const missionId = 'mission-review-job-test';
  let serial = 0;

  const dispatch = (key: string) => runWithActionContext({ actor: { type: 'USER', id: world.ids.dev }, origin: 'rest' }, () =>
    jobs.dispatch(world.ids.dev, world.projectId, {
      repoId: world.repoId, command: 'AGENT', feature: `mission-review-${++serial}`,
      agent: { name: 'koda-job-review', task: 'Review the checkpoint' }, maxCostUsd: 5,
    } as never, { missionReview: { missionId, key } }));

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), db);
    jobs = app.get(FleetJobsService);
    missions = app.get(PrismaMissionRepository);
  }, 120_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(async () => { await db.fleetJob.deleteMany(); serial = 0; });

  it('AC-1: dispatch persists missionId and missionReviewKey', async () => {
    const { job } = await dispatch('checkpoint-a:1');
    const stored = await db.fleetJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(stored).toMatchObject({ missionId, missionReviewKey: 'checkpoint-a:1', command: 'AGENT' });
  });

  it('AC-2: a review key remains unique after the first job ends', async () => {
    const { job } = await dispatch('checkpoint-b:1');
    await db.fleetJob.update({ where: { id: job.id }, data: { state: 'COMPLETED', finishedAt: new Date() } });
    await expect(dispatch('checkpoint-b:1')).rejects.toBeInstanceOf(DuplicateMissionReviewError);
  });

  it('AC-3: a live review job prevents a second dispatch with its key', async () => {
    await dispatch('checkpoint-c:1');
    await expect(dispatch('checkpoint-c:1')).rejects.toBeInstanceOf(DuplicateMissionReviewError);
  });

  it('AC-4: sumCost includes spend from a review job', async () => {
    const { job } = await dispatch('checkpoint-d:1');
    await db.fleetJob.update({ where: { id: job.id }, data: { costSpentUsd: '1.2500' } });
    await expect(missions.sumCost(missionId)).resolves.toBe('1.2500');
  });
});
