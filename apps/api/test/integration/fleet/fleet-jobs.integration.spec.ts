import { canRunDbTests } from '../../helpers/test-environment';
import { randomUUID } from 'node:crypto';
/**
 * Fleet S1 slice 2 — dispatch, reads, permissions and live events over HTTP (PG).
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/fleet-jobs.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FleetHttpWorld, insertRunner, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { seedFleetAsk } from '../../helpers/fleet-ask-fixtures';
import { ProjectEventBus } from '../../../src/live/project-event-bus';
import type { LiveEvent } from '../../../src/live/live-event';
import { expectGuardActive, fixtureDb } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('fleet jobs (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let projectId: string;
  let repoId: string;
  const auth = (who: keyof FleetHttpWorld['tokens']) => ({ Authorization: `Bearer ${world.tokens[who]}` });
  const dispatch = (who: keyof FleetHttpWorld['tokens'], body: Record<string, unknown>) =>
    request(server).post('/api/projects/web/fleet/jobs').set(auth(who)).send({ repoId, command: 'RUN', maxCostUsd: 5, ...body });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    ({ projectId, repoId } = world);
  });
  afterAll(async () => {
    await app.close();
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('lets a DEVELOPER dispatch; with no runner the job stays QUEUED on the default branch', async () => {
    const res = data<{ job: { id: string; state: string; ref: string; maxCostUsd: string }; placement: { assigned: boolean; misfits: unknown[] } }>(
      await dispatch('dev', { feature: 'no-runner' }).expect(201),
    );
    expect(res.job).toEqual(expect.objectContaining({ state: 'QUEUED', ref: 'trunk', maxCostUsd: '5' }));
    expect(res.placement).toEqual({ assigned: false, runnerId: null, misfits: [] });
  });

  it('assigns at dispatch when a runner fits and publishes fleet_job live events', async () => {
    const seen: LiveEvent[] = [];
    const off = app.get(ProjectEventBus).subscribe(projectId, (e) => seen.push(e));
    const runner = await insertRunner(prisma);
    const res = data<{ job: { id: string; state: string; runnerId: string } }>(await dispatch('dev', { feature: 'with-runner', profiles: ['fast'] }).expect(201));
    off();
    expect(res.job).toEqual(expect.objectContaining({ state: 'ASSIGNED', runnerId: runner.id }));
    expect(seen.filter((e) => e.type === 'fleet_job').map((e) => (e as { state: string }).state)).toEqual(['QUEUED', 'ASSIGNED']);
    const events = data<{ records: Array<{ type: string; payload: { to: string } }> }>(
      await request(server).get(`/api/projects/web/fleet/jobs/${res.job.id}/events`).set(auth('viewer')).expect(200),
    );
    expect(events.records.map((e) => e.payload.to)).toEqual(['QUEUED', 'ASSIGNED']);
    await prisma.runner.update({ where: { id: runner.id }, data: { enabled: false } });
  });

  it('answers 409 naming the active job for a duplicate (repo, feature)', async () => {
    const first = data<{ job: { id: string } }>(await dispatch('dev', { feature: 'dup' }).expect(201));
    const res = await dispatch('dev', { feature: 'dup' }).expect(409);
    expect(JSON.stringify(res.body)).toContain(first.job.id);
  });

  it.each([
    ['PLAN without planFrom', { feature: 'p1', command: 'PLAN' }],
    ['bashMode yolo', { feature: 'p2', bashMode: 'yolo' }],
    ['a reserved profile', { feature: 'p3', profiles: ['koda-job-1'] }],
    ['maxCostUsd 0', { feature: 'p4', maxCostUsd: 0 }],
    ['a bad feature', { feature: '../x' }],
  ])('answers 400 for %s', async (_label, body) => {
    await dispatch('dev', body).expect(400);
  });

  it('answers 400, not a database error, for agent text PostgreSQL cannot store (US-003 F1)', async () => {
    // jsonb refuses U+0000 (SQLSTATE 22P05), so this dispatch must be refused as input and never reach the insert.
    await dispatch('dev', { command: 'AGENT', feature: 'agent-nul', agent: { name: 'spec-reviewer', task: 'review\u0000this' } }).expect(400);
    expect(await prisma.fleetJob.count({ where: { feature: 'agent-nul' } })).toBe(0);
  });

  it('refuses a repo of another project (404) and viewers/outsiders (403)', async () => {
    await dispatch('dev', { feature: 'x', repoId: world.foreignRepoId }).expect(404);
    await dispatch('viewer', { feature: 'x' }).expect(403);
    await dispatch('outsider', { feature: 'x' }).expect(403);
    await request(server).get('/api/projects/web/fleet/jobs').set(auth('outsider')).expect(403);
  });

  it('handles pins: unknown 404, disabled 422, offline queues', async () => {
    await dispatch('dev', { feature: 'pin-1', pinnedRunnerId: 'nope' }).expect(404);
    const disabled = await insertRunner(prisma, { enabled: false });
    const res = await dispatch('dev', { feature: 'pin-2', pinnedRunnerId: disabled.id }).expect(422);
    expect(JSON.stringify(res.body)).toContain('disabled');
    const offline = await insertRunner(prisma, { lastSeenAt: new Date(Date.now() - 3_600_000) });
    const queued = data<{ job: { state: string } }>(await dispatch('dev', { feature: 'pin-3', pinnedRunnerId: offline.id }).expect(201));
    expect(queued.job.state).toBe('QUEUED');
  });

  it('lists with filters for any member and gets by id within the project only', async () => {
    const list = data<{ records: Array<{ feature: string }> }>(
      await request(server).get('/api/projects/web/fleet/jobs?feature=dup&state=QUEUED').set(auth('viewer')).expect(200),
    );
    expect(list.records.map((r) => r.feature)).toEqual(['dup']);
    const anyJob = await prisma.fleetJob.findFirstOrThrow({ where: { projectId } });
    await request(server).get(`/api/projects/web/fleet/jobs/${anyJob.id}`).set(auth('viewer')).expect(200);
    await request(server).get(`/api/projects/ops/fleet/jobs/${anyJob.id}`).set(auth('root')).expect(404);
  });

  /**
   * Permissions P3 US-011: `pendingApprovals` counts the engine's pending asks of the job (its
   * `FleetApprovalAsk` links), so a settled ask is not counted and a legacy `FleetApproval` row would not be one.
   */
  const ask = (jobId: string, naxAskId: string, status: 'pending' | 'executed') => seedFleetAsk(prisma, {
    kind: 'bash', projectId, status,
    input: { jobId, leaseEpoch: 1, naxAskId, payload: { command: 'bun run test', commandTruncated: false, options: ['allow'] } },
    link: { jobId, leaseEpoch: 1, naxAskId },
    ...(status === 'pending'
      ? {}
      : { decisions: [{ deciderType: 'USER' as const, deciderId: world.ids.root, decision: 'approve' as const, params: { choice: 'allow' } }] }),
  });
  /** A QUEUED job of `web` with one pending and one settled bash ask. */
  async function jobWithAsks(feature: string): Promise<string> {
    const created = data<{ job: { id: string } }>(await dispatch('dev', { feature }).expect(201));
    await ask(created.job.id, `${feature}-pending`, 'pending');
    await ask(created.job.id, `${feature}-settled`, 'executed');
    return created.job.id;
  }

  it('filters attention and active runs before pagination and intersects exact states', async () => {
    const id = await jobWithAsks('focus-pending');
    const other = data<{ job: { id: string } }>(await dispatch('dev', { feature: 'focus-other' }).expect(201));
    await ask(other.job.id, 'focus-settled', 'executed');
    const read = async (query: string) => data<{ total: number; records: Array<{ id: string }> }>(
      await request(server).get(`/api/projects/web/fleet/jobs?${query}`).set(auth('viewer')).expect(200));
    const page = await read('group=attention&state=QUEUED&size=1');
    expect(page.total).toBe(1);
    expect(page.records.map(row => row.id)).toEqual([id]);
    expect((await read('group=active&feature=focus-other')).total).toBe(1);
    expect((await read('group=active&state=FAILED')).total).toBe(0);
    expect((await read('group=attention&feature=focus-other')).total).toBe(0);
    expect((await read('linked=thread&feature=focus-other')).total).toBe(0);
  });

  it('AC-4: attention group excludes a failure superseded by a completed attempt', async () => {
    const feature = `resolved-attention-${randomUUID()}`;
    const failed = await prisma.fleetJob.create({
      data: { projectId, repoId, ref: 'main', command: 'RUN', profiles: ['fast'], maxCostUsd: 2, selectorLabels: [], requestedById: world.ids.root, feature, state: 'FAILED', finishedAt: new Date() },
    });
    const completed = await prisma.fleetJob.create({
      data: { projectId, repoId, ref: 'main', command: 'RUN', profiles: ['fast'], maxCostUsd: 2, selectorLabels: [], requestedById: world.ids.root, feature, state: 'COMPLETED', finishedAt: new Date(Date.now() + 1_000) },
    });
    try {
      const attention = data<{ records: Array<{ id: string }> }>(await request(server).get('/api/projects/web/fleet/jobs?group=attention').set(auth('viewer')).expect(200));
      expect(attention.records.some((row) => row.id === failed.id)).toBe(false);
    } finally {
      await prisma.fleetJob.deleteMany({ where: { id: { in: [failed.id, completed.id] } } });
    }
  });

  it('AC-5: exact FAILED state filter still returns a superseded failure', async () => {
    const feature = `resolved-state-${randomUUID()}`;
    const failed = await prisma.fleetJob.create({
      data: { projectId, repoId, ref: 'main', command: 'RUN', profiles: ['fast'], maxCostUsd: 2, selectorLabels: [], requestedById: world.ids.root, feature, state: 'FAILED', finishedAt: new Date() },
    });
    const completed = await prisma.fleetJob.create({
      data: { projectId, repoId, ref: 'main', command: 'RUN', profiles: ['fast'], maxCostUsd: 2, selectorLabels: [], requestedById: world.ids.root, feature, state: 'COMPLETED', finishedAt: new Date(Date.now() + 1_000) },
    });
    try {
      const result = data<{ records: Array<{ id: string }> }>(await request(server).get('/api/projects/web/fleet/jobs?state=FAILED').set(auth('viewer')).expect(200));
      expect(result.records.some((row) => row.id === failed.id)).toBe(true);
    } finally {
      await prisma.fleetJob.deleteMany({ where: { id: { in: [failed.id, completed.id] } } });
    }
  });

  it('AC-6: attention group includes unresolved failures older than 30 days', async () => {
    const feature = `old-attention-${randomUUID()}`;
    const failed = await prisma.fleetJob.create({
      data: { projectId, repoId, ref: 'main', command: 'RUN', profiles: ['fast'], maxCostUsd: 2, selectorLabels: [], requestedById: world.ids.root, feature, state: 'FAILED', finishedAt: new Date(Date.now() - 30 * 86_400_000) },
    });
    try {
      const attention = data<{ records: Array<{ id: string }> }>(await request(server).get('/api/projects/web/fleet/jobs?group=attention').set(auth('viewer')).expect(200));
      expect(attention.records.some((row) => row.id === failed.id)).toBe(true);
    } finally {
      await prisma.fleetJob.delete({ where: { id: failed.id } });
    }
  });

  it('US-011 AC-6: the list reports pendingApprovals 1 for a job with one pending and one settled bash ask', async () => {
    const jobId = await jobWithAsks('asks-list');

    const list = data<{ records: Array<{ id: string; pendingApprovals: number }> }>(
      await request(server).get('/api/projects/web/fleet/jobs?feature=asks-list').set(auth('viewer')).expect(200));

    expect(list.records.map((r) => [r.id, r.pendingApprovals])).toEqual([[jobId, 1]]);
  });

  it('US-011 AC-7: the detail reports pendingApprovals 1 for the same job', async () => {
    const jobId = await jobWithAsks('asks-detail');

    const one = data<{ id: string; pendingApprovals: number }>(
      await request(server).get(`/api/projects/web/fleet/jobs/${jobId}`).set(auth('viewer')).expect(200));

    expect(one).toEqual(expect.objectContaining({ id: jobId, pendingApprovals: 1 }));
  });
});
