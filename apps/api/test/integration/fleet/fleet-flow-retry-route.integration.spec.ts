import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { grantKeys, seedWaitPolicy } from '../../../src/approvals/test-helpers/approval-fixtures';
import type { FleetFlowOverviewDto } from '../../../src/fleet/flows/dto/fleet-flow-overview.dto';
import type { FleetFlowDto } from '../../../src/fleet/flows/dto/fleet-flow.dto';
import en from '../../../src/i18n/en/fleet.json';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { fixtureDb } from '../../helpers/action-context';
import { type FleetHttpWorld, rosterFleetAgent, seedFleetHttpAgent, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

/**
 * PRD_REVIEW is the step whose retry reads no forge. The rules themselves are in fleet-flow-retry.integration.spec.ts.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/fleet-flow-retry-route.integration.spec.ts
 */
const STOPPED_AT = new Date('2026-12-25T05:24:01.123Z');
const stoppedAt = STOPPED_AT.toISOString();
const describeDb = canRunDbTests() ? describe : describe.skip;

describeDb('POST /projects/:slug/flows/:flowId/retry (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  let serial = 0;

  beforeAll(async () => {
    vi.stubEnv('FLEET_SWEEP_ENABLED', 'false');
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), db);
    agent = await seedFleetHttpAgent(app.getHttpServer(), world.tokens.root);
    await rosterFleetAgent(db, agent.id, world.projectId);
    await grantKeys(db, { type: 'AGENT', id: agent.id }, ['project.read', 'fleet.flow.read', 'fleet.job.requeue'], world.projectId);
    await app.get(PermissionCache).invalidate();
  }, 60_000);
  afterAll(async () => { try { await app?.close(); } finally { vi.unstubAllEnvs(); } });
  beforeEach(async () => {
    resetThrottle(app);
    await db.fleetJob.deleteMany();
    await db.fleetFlow.deleteMany();
  });

  async function seed(over: { state?: string; stopReason?: string | null; projectId?: string; repoId?: string; features?: number } = {}) {
    const name = `route-${++serial}`;
    const at = { projectId: over.projectId ?? world.projectId, repoId: over.repoId ?? world.repoId };
    const flow = await db.fleetFlow.create({ data: {
      ...at, branch: `feat/${name}`, specSha: 'a'.repeat(40), setSha: 'a'.repeat(40), entry: 'NAX', state: over.state ?? 'STOPPED',
      stopReason: over.stopReason === undefined ? 'step_failed' : over.stopReason, reviewerRole: 'r', supervisorRole: 's', costCapUsd: '5',
      approvedAt: new Date(), endedAt: STOPPED_AT, createdByType: 'USER', createdById: world.ids.dev,
      features: { create: Array.from({ length: over.features ?? 1 }, (_, position) => ({ position, feature: `${name}-${position}`, specPath: 's.md', state: 'STOPPED', currentStep: 'PRD_REVIEW' })) },
    }, include: { features: { orderBy: { position: 'asc' } } } });
    const job = await db.fleetJob.create({ data: {
      ...at, ref: 'b'.repeat(40), command: 'AGENT', feature: `${name}-0`, profiles: [], selectorLabels: [], maxCostUsd: '5',
      requestedById: world.ids.dev, state: 'FAILED', flowId: flow.id, flowStep: 'PRD_REVIEW', flowFeatureId: flow.features[0].id,
      agentInput: { name: 'explore', task: 't' }, finishedAt: new Date(),
    } });
    return { flow, job };
  }
  const post = (flowId: string, body: object, token = world.tokens.dev) =>
    request(app.getHttpServer()).post(`/api/projects/web/flows/${flowId}/retry`).set('Authorization', `Bearer ${token}`).send(body);
  const overview = async (flowId: string) => data<FleetFlowOverviewDto>(await request(app.getHttpServer())
    .get(`/api/projects/web/flows/${flowId}/overview`).set('Authorization', `Bearer ${world.tokens.dev}`).expect(200));
  const stateOf = async (id: string) => (await db.fleetFlow.findUniqueOrThrow({ where: { id } })).state;

  it('answers the running flow', async () => {
    const { flow, job } = await seed();
    const dto = data<FleetFlowDto>(await post(flow.id, { jobId: job.id, stoppedAt }).expect(200));
    expect(dto).toMatchObject({ id: flow.id, state: 'RUNNING', stopReason: null, stopDetail: null, endedAt: null, features: [{ state: 'RUNNING' }] });
  });

  it('a policy on the requeue key asks first; the approval retries the step', async () => {
    const { flow, job } = await seed();
    const policy = await seedWaitPolicy(db, 'fleet.job.requeue', world.projectId);
    try {
      const ask = data<{ id: string; permissionKey: string }>(await post(flow.id, { jobId: job.id, stoppedAt }, agent.apiKey).expect(202));
      expect(ask.permissionKey).toBe('fleet.job.requeue');
      expect(await stateOf(flow.id)).toBe('STOPPED');
      await request(app.getHttpServer()).post(`/api/approvals/${ask.id}/decisions`)
        .set('Authorization', `Bearer ${world.tokens.root}`).send({ decision: 'approve' }).expect(200);
      expect(await stateOf(flow.id)).toBe('RUNNING');
    } finally { await db.approvalPolicy.delete({ where: { id: policy.id } }); }
  });

  it.each([[{}], [{ jobId: '', stoppedAt }], [{ jobId: 7, stoppedAt }], [{ jobId: 'x'.repeat(65), stoppedAt }], [{ jobId: 'j1' }], [{ jobId: 'j1', stoppedAt: 'yesterday' }]])('400 for the body %j', async (body) => {
    const { flow } = await seed();
    await post(flow.id, body).expect(400);
    expect(await stateOf(flow.id)).toBe('STOPPED');
  });

  it('403 without the requeue key', async () => {
    const { flow, job } = await seed();
    await post(flow.id, { jobId: job.id, stoppedAt }, world.tokens.viewer).expect(403);
    expect(await stateOf(flow.id)).toBe('STOPPED');
  });

  it('404 for a missing flow and for one of another project', async () => {
    const { flow, job } = await seed({ projectId: world.opsProjectId, repoId: world.foreignRepoId });
    for (const id of [flow.id, 'missing']) {
      expect((await post(id, { jobId: job.id, stoppedAt }).expect(404)).body.message).toBe(en.flows.notFound['404']);
    }
  });

  it('409 with a sentence a person can act on', async () => {
    const message = async (flowId: string, body: object) => (await post(flowId, body).expect(409)).body.message;
    const human = await seed({ stopReason: 'human_stop' });
    expect(await message(human.flow.id, { jobId: human.job.id, stoppedAt })).toBe(en.flows.notRetryable['409']);
    // Someone else's press won: the flow runs, and a new one must not be advised.
    const running = await seed({ state: 'RUNNING', stopReason: null });
    expect(await message(running.flow.id, { jobId: running.job.id, stoppedAt })).toBe(en.flows.retryStale['409']);
    const other = await seed();
    expect(await message(other.flow.id, { jobId: 'old-job', stoppedAt })).toBe(en.flows.retryStale['409']);
    expect(await message(other.flow.id, { jobId: other.job.id, stoppedAt: '2026-12-25T05:00:00.000Z' })).toBe(en.flows.retryStale['409']);
  });

  it('the overview offers the job, says what blocks it, and says nothing otherwise', async () => {
    const offered = await seed();
    expect(await overview(offered.flow.id)).toMatchObject({ retryJobId: offered.job.id, retryBlocked: null });
    const several = await seed({ features: 2 });
    expect(await overview(several.flow.id)).toMatchObject({ retryJobId: null, retryBlocked: 'several_features' });
    const human = await seed({ stopReason: 'human_stop' });
    expect(await overview(human.flow.id)).toMatchObject({ retryJobId: null, retryBlocked: null });
  });
});
