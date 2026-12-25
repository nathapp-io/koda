import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { runAsSystem } from '../../../src/action-context/action-context';
import { FleetJobsService } from '../../../src/fleet/jobs/fleet-jobs.service';
import { FleetFlowTicker } from '../../../src/fleet/flows/fleet-flow.ticker';
import { Prisma, type PrismaClient } from '../../../src/generated/prisma/client';
import { fixtureDb } from '../../helpers/action-context';
import { FLOW_REVIEW_CAPS, type FleetHttpWorld, insertRunner, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { bootHttpApp, resetThrottle } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

/**
 * A job someone requeues after its flow stopped is theirs, not a job the flow left behind (#730), so the flow
 * tick must not cancel it.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/fleet-job-requeue-stopped-flow.integration.spec.ts
 */
const describeDb = canRunDbTests() ? describe : describe.skip;

describeDb('requeue of a flow job (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let serial = 0;

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), db);
  }, 60_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(async () => {
    resetThrottle(app);
    await db.fleetJob.deleteMany();
    await db.fleetFlow.deleteMany();
    await db.runner.deleteMany();
  });

  async function seed(flowState: string, jobState: string, over: Partial<Prisma.FleetJobUncheckedCreateInput> = {}) {
    const branch = `feat/requeue-${++serial}`;
    const flow = await db.fleetFlow.create({
      data: {
        projectId: world.projectId, repoId: world.repoId, branch, specSha: 'a'.repeat(40), setSha: 'a'.repeat(40), entry: 'NAX', state: flowState,
        reviewerRole: 'reviewer', supervisorRole: 'supervisor', costCapUsd: new Prisma.Decimal(5),
        createdByType: 'USER', createdById: world.ids.dev,
      },
    });
    const job = await db.fleetJob.create({
      data: {
        projectId: world.projectId, repoId: world.repoId, ref: branch, command: 'RUN', feature: `requeue-${serial}`, profiles: [],
        maxCostUsd: new Prisma.Decimal(1), selectorLabels: [], requestedById: world.ids.dev,
        state: jobState, flowId: flow.id, flowStep: 'RUN', flowFeatureId: 'feature-1',
        ...(jobState === 'QUEUED' ? {} : { finishedAt: new Date(), cancelReason: jobState === 'CANCELLED' ? 'flow stopped' : null }),
        ...over,
      },
    });
    return { flow, job };
  }
  const requeue = (id: string) => request(app.getHttpServer())
    .post(`/api/projects/web/fleet/jobs/${id}/requeue`).set('Authorization', `Bearer ${world.tokens.dev}`);
  const tick = () => app.get(FleetFlowTicker, { strict: false }).tick(new Date());
  const row = (id: string) => db.fleetJob.findUniqueOrThrow({ where: { id } });

  it.each(['FAILED', 'CRASHED', 'CANCELLED'])('a %s job of a stopped flow stays queued after the flow tick', async (state) => {
    const { job } = await seed('STOPPED', state);
    const response = await requeue(job.id);
    expect(response.status).toBeLessThan(300);

    await tick();

    expect(await row(job.id)).toMatchObject({
      state: 'QUEUED', cancelReason: null, flowId: null, flowFeatureId: null, flowStep: 'RUN',
    });
  });

  it('a PLAN step placed at once keeps its branch check, and the flow tick does not ask it to stop', async () => {
    const runner = await insertRunner(db);
    const { job } = await seed('STOPPED', 'FAILED', { command: 'PLAN', planFrom: 'docs/spec.md', flowStep: 'PLAN' });
    expect((await requeue(job.id)).status).toBeLessThan(300);

    await tick();

    expect(await row(job.id)).toMatchObject({ state: 'ASSIGNED', runnerId: runner.id, flowId: null, cancelRequestedAt: null });
    const commands = await db.fleetCommand.findMany({ where: { jobId: job.id } });
    expect(commands.map((command) => command.type)).toEqual(['ASSIGN']);
    expect(commands[0].payload).toMatchObject({ expectBranch: job.ref });
  });

  it('a review step still needs a runner with the built-in explore agent', async () => {
    const { builtinExplore: _none, ...old } = FLOW_REVIEW_CAPS;
    await insertRunner(db, { capabilities: old });
    const { job } = await seed('STOPPED', 'FAILED', { command: 'AGENT', flowStep: 'SPEC_REVIEW', agentInput: { name: 'explore', task: 't' } });
    expect((await requeue(job.id)).status).toBeLessThan(300);
    expect(await row(job.id)).toMatchObject({ state: 'QUEUED', runnerId: null });

    const capable = await insertRunner(db, { capabilities: FLOW_REVIEW_CAPS });
    await db.fleetJob.update({ where: { id: job.id }, data: { state: 'FAILED' } });
    expect((await requeue(job.id)).status).toBeLessThan(300);
    expect(await row(job.id)).toMatchObject({ state: 'ASSIGNED', runnerId: capable.id });
  });

  it('a job of a live flow keeps its flow', async () => {
    const { flow, job } = await seed('WAITING_MERGE', 'FAILED');
    expect((await requeue(job.id)).status).toBeLessThan(300);
    expect(await row(job.id)).toMatchObject({ state: 'QUEUED', flowId: flow.id, flowFeatureId: 'feature-1' });
  });

  it('a job the stopped flow left behind is still cancelled', async () => {
    const { job } = await seed('STOPPED', 'QUEUED');
    await tick();
    expect(await row(job.id)).toMatchObject({ state: 'CANCELLED', cancelReason: 'flow stopped' });
  });

  it('requeues inside a caller\'s transaction with a new cap, and keeps the earlier cost', async () => {
    const { flow, job } = await seed('RUNNING', 'FAILED', { maxCostUsd: new Prisma.Decimal(5), costSpentUsd: new Prisma.Decimal('0.5') });
    const jobs = app.get(FleetJobsService, { strict: false });
    const transactions = app.get<ITransactionManager>(TRANSACTION_MANAGER, { strict: false });

    const result = await runAsSystem('flow', async () => jobs.finishRequeue(await transactions.run(() =>
      jobs.requeueLocked(world.ids.dev, world.projectId, job.id, { maxCostUsd: '4.5000' }, new Date()))));

    expect(result.job).toMatchObject({ id: job.id, state: 'QUEUED' });
    const after = await row(job.id);
    expect(after).toMatchObject({ state: 'QUEUED', flowId: flow.id });
    expect([after.maxCostUsd, after.costCarriedUsd, after.costSpentUsd].map(Number)).toEqual([4.5, 0.5, 0]);
  });

  it('a requeue rolls back with the caller\'s transaction', async () => {
    const { job } = await seed('RUNNING', 'FAILED');
    const jobs = app.get(FleetJobsService, { strict: false });
    const transactions = app.get<ITransactionManager>(TRANSACTION_MANAGER, { strict: false });

    await expect(runAsSystem('flow', () => transactions.run(async () => {
      await jobs.requeueLocked(world.ids.dev, world.projectId, job.id, {}, new Date());
      throw new Error('later step failed');
    }))).rejects.toThrow('later step failed');

    expect(await row(job.id)).toMatchObject({ state: 'FAILED', leaseEpoch: job.leaseEpoch });
  });

  it('a refused requeue changes nothing', async () => {
    const { flow, job } = await seed('STOPPED', 'COMPLETED');
    await requeue(job.id).expect(409);
    expect(await row(job.id)).toMatchObject({ state: 'COMPLETED', flowId: flow.id, flowFeatureId: 'feature-1' });
  });
});
