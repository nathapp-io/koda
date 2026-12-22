import { canRunDbTests } from '../../helpers/test-environment';
/**
 * attention-resolved-failures US-006 — undo a dismissal, approve it and reset attention on requeue (PG).
 *
 * `POST /api/projects/:slug/fleet/jobs/:id/undismiss` answers 200 with the job (`FleetJobDto`), clearing the
 * three dismissal columns and recording one `fleet.job.dismiss` audit entry whose summary differs from the one
 * dismissing recorded, then publishes one live event. Undo on a job that is not dismissed answers unchanged;
 * a job that is not in a failed state answers 409 fleet.jobState. A requeue starts a new attempt, so it clears
 * the two PR columns and the three dismissal columns with its result fields.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/fleet-job-undismiss.integration.spec.ts
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpAgent, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { fixtureDb } from '../../helpers/action-context';
import { grantKeys, seedWaitPolicy } from '../../../src/approvals/test-helpers/approval-fixtures';
import { PermissionCache } from '../../../src/permissions/permission-cache';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface HomeSnapshot {
  projects: Array<{ id: string; slug: string; attentionJobs: number }>;
}

interface JobDto {
  id: string;
  state: string;
  attentionDismissedAt: string | null;
}

interface Pending { id: string; permissionKey: string; projectId: string }
interface Decided { status: string; result: { job?: { id: string }; error?: string } }

/** A refusal sentence exactly as `src/i18n/en/<namespace>.json` declares it, with its `{args}` filled in. */
function sentence(key: string, args: Record<string, unknown> = {}): string {
  const [namespace, ...segments] = key.split('.');
  const catalog = JSON.parse(readFileSync(join(__dirname, '../../../src/i18n/en', `${namespace}.json`), 'utf8')) as Record<string, unknown>;
  const value = segments.reduce<unknown>(
    (node, segment) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[segment] : undefined),
    catalog,
  );
  expect(typeof value).toBe('string');
  return (value as string).replace(/\{(\w+)\}/g, (placeholder, name: string) => (name in args ? String(args[name]) : placeholder));
}

describeIntegration('undo a dismissed fleet job (US-006)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  let seq = 0;

  const auth = (who: keyof FleetHttpWorld['tokens']) => ({ Authorization: `Bearer ${world.tokens[who]}` });
  const agentAuth = () => ({ Authorization: `Bearer ${agent.apiKey}` });
  const dismiss = (id: string, who: keyof FleetHttpWorld['tokens'] = 'dev', slug = 'web') =>
    request(server).post(`/api/projects/${slug}/fleet/jobs/${id}/dismiss`).set(auth(who));
  const undismiss = (id: string, who: keyof FleetHttpWorld['tokens'] = 'dev', slug = 'web') =>
    request(server).post(`/api/projects/${slug}/fleet/jobs/${id}/undismiss`).set(auth(who));
  const approve = async (id: string) => data<Decided>(
    await request(server).post(`/api/approvals/${id}/decisions`).set(auth('root')).send({ decision: 'approve' }).expect(200),
  );

  /** A job of `web` (or `ops`) whose defaults make it an unresolved failure. */
  const createJob = (over: Partial<Prisma.FleetJobUncheckedCreateInput> = {}) => {
    const projectId = over.projectId ?? world.projectId;
    return prisma.fleetJob.create({
      data: {
        projectId, repoId: projectId === world.projectId ? world.repoId : world.foreignRepoId,
        ref: 'trunk', command: 'RUN', feature: `undismiss-${++seq}`, profiles: [],
        maxCostUsd: new Prisma.Decimal(1), selectorLabels: [], requestedById: world.ids.dev,
        state: 'FAILED', finishedAt: new Date(), ...over,
      },
    });
  };

  const auditEntries = (id: string) =>
    prisma.auditEntry.findMany({ where: { key: 'fleet.job.dismiss', resourceId: id }, orderBy: { createdAt: 'asc' } });

  const attentionJobsOf = async (who: keyof FleetHttpWorld['tokens']): Promise<number | undefined> => {
    const snapshot = data<HomeSnapshot>(await request(server).get('/api/home').set(auth(who)).expect(200));
    return snapshot.projects.find((project) => project.id === world.projectId)?.attentionJobs;
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    agent = await seedFleetHttpAgent(server, world.tokens.root);
    await grantKeys(prisma, { type: 'AGENT', id: agent.id }, ['project.read', 'fleet.job.dismiss'], world.projectId);
    await app.get(PermissionCache).invalidate();
  }, 60_000);

  beforeEach(async () => {
    resetThrottle(app);
    await prisma.approvalDecision.deleteMany();
    await prisma.approvalRequest.deleteMany();
    await prisma.approvalPolicy.deleteMany();
    // Every case seeds its own failures; removing the previous case's jobs keeps the home count exact.
    await prisma.fleetJob.deleteMany({ where: { projectId: { in: [world.projectId, world.opsProjectId] } } });
  });

  afterAll(async () => {
    await app?.close();
  });

  it('AC-1: undismiss on a dismissed FAILED job answers 200 with attentionDismissedAt null', async () => {
    const job = await createJob();
    await dismiss(job.id).expect(200);

    const dto = data<JobDto>(await undismiss(job.id).expect(200));

    expect(dto.id).toBe(job.id);
    expect(dto.state).toBe('FAILED');
    expect(dto.attentionDismissedAt).toBeNull();
    const row = await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row.attentionDismissedAt).toBeNull();
    expect(row.attentionDismissedById).toBeNull();
    expect(row.attentionDismissedByType).toBeNull();
  });

  it('AC-2: undismiss records exactly one audit entry whose summary differs from the dismissing one', async () => {
    const job = await createJob();
    await dismiss(job.id).expect(200);
    const dismissEntry = (await auditEntries(job.id)).find((entry) => entry.key === 'fleet.job.dismiss');
    expect(dismissEntry).toBeDefined();
    const dismissSummary = dismissEntry?.summary;
    expect(typeof dismissSummary).toBe('string');

    await undismiss(job.id).expect(200);

    const entries = await auditEntries(job.id);
    expect(entries).toHaveLength(2);
    const undoEntries = entries.filter((entry) => entry.summary !== dismissSummary);
    expect(undoEntries).toHaveLength(1);
    expect(undoEntries[0]?.summary).not.toBe(dismissSummary);
    expect(undoEntries[0]).toMatchObject({ key: 'fleet.job.dismiss', resourceType: 'fleet-job', resourceId: job.id, projectId: world.projectId });
  });

  it('AC-3: after undismiss GET /api/home reports attentionJobs 1 for the project again', async () => {
    const job = await createJob();
    await dismiss(job.id).expect(200);
    expect(await attentionJobsOf('viewer')).toBe(0);

    await undismiss(job.id).expect(200);

    expect(await attentionJobsOf('viewer')).toBe(1);
    expect(await attentionJobsOf('dev')).toBe(1);
  });

  it('AC-4: undismiss on a FAILED job that is not dismissed answers 200 with the job unchanged', async () => {
    const job = await createJob();
    const before = await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } });

    const dto = data<JobDto>(await undismiss(job.id).expect(200));

    expect(dto.id).toBe(job.id);
    expect(dto.state).toBe('FAILED');
    expect(dto.attentionDismissedAt).toBeNull();
    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } })).toEqual(before);
  });

  it('AC-5: undismiss on a FAILED job that is not dismissed records no audit entry', async () => {
    const job = await createJob();
    await undismiss(job.id).expect(200);
    expect(await auditEntries(job.id)).toEqual([]);
  });

  it.each(['QUEUED', 'ASSIGNED', 'RUNNING', 'UPLOADING', 'COMPLETED', 'CANCELLED'])(
    'AC-6: undismiss on a %s job answers 409 fleet.jobState',
    async (state) => {
      const job = await createJob({ state, finishedAt: state === 'COMPLETED' ? new Date() : null });
      const res = await undismiss(job.id).expect(409);
      expect(res.body.message).toBe(sentence('fleet.jobState.409', { state }));
      expect(await auditEntries(job.id)).toEqual([]);
      const row = await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } });
      expect(row.attentionDismissedAt).toBeNull();
    },
  );

  it('AC-7: undismiss as a project viewer answers 403 and writes nothing', async () => {
    const job = await createJob();
    await dismiss(job.id).expect(200);
    const before = await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } });

    await undismiss(job.id, 'viewer').expect(403);

    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } })).toEqual(before);
    expect(await auditEntries(job.id)).toHaveLength(1);
  });

  it('AC-8: undismiss through a project the job does not belong to answers 404', async () => {
    const job = await createJob();
    await dismiss(job.id).expect(200);
    const before = await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } });

    const res = await undismiss(job.id, 'root', 'ops').expect(404);

    expect(res.body.message).toBe(sentence('fleet.jobs.404'));
    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } })).toEqual(before);
    expect(await auditEntries(job.id)).toHaveLength(1);

    // The route exists in the job's own project: the 404 came from the job scope, not an unknown route.
    expect(data<JobDto>(await undismiss(job.id).expect(200)).attentionDismissedAt).toBeNull();
  });

  it('AC-10: with a policy that asks for fleet.job.dismiss, dismiss answers 202 with a pending request', async () => {
    const job = await createJob();
    await seedWaitPolicy(prisma, 'fleet.job.dismiss', world.projectId);

    const pending = data<Pending>(await request(server).post(`/api/projects/web/fleet/jobs/${job.id}/dismiss`).set(agentAuth()).expect(202));

    expect(pending).toMatchObject({ permissionKey: 'fleet.job.dismiss', projectId: world.projectId });
    expect(await prisma.approvalRequest.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({
      permissionKey: 'fleet.job.dismiss', variant: 'rest:fleet-jobs.dismiss', status: 'pending',
    });
  });

  it('AC-11: while that dismiss request is pending, the job attentionDismissedAt is null', async () => {
    const job = await createJob();
    await seedWaitPolicy(prisma, 'fleet.job.dismiss', world.projectId);

    const pending = data<Pending>(await request(server).post(`/api/projects/web/fleet/jobs/${job.id}/dismiss`).set(agentAuth()).expect(202));

    expect(await prisma.approvalRequest.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ status: 'pending' });
    const row = await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row.attentionDismissedAt).toBeNull();
    expect(await auditEntries(job.id)).toEqual([]);
  });

  it('AC-12: approving the pending dismiss request stores a non-null attentionDismissedAt', async () => {
    const job = await createJob();
    await seedWaitPolicy(prisma, 'fleet.job.dismiss', world.projectId);
    const pending = data<Pending>(await request(server).post(`/api/projects/web/fleet/jobs/${job.id}/dismiss`).set(agentAuth()).expect(202));

    expect((await approve(pending.id)).status).toBe('executed');

    const row = await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row.attentionDismissedAt).toBeInstanceOf(Date);
    expect(row.attentionDismissedById).toBe(agent.id);
    expect(row.attentionDismissedByType).toBe('AGENT');
  });

  it('AC-13: with the same policy, approving an undismiss request clears attentionDismissedAt', async () => {
    const job = await createJob();
    await dismiss(job.id).expect(200);
    await seedWaitPolicy(prisma, 'fleet.job.dismiss', world.projectId);

    const pending = data<Pending>(await request(server).post(`/api/projects/web/fleet/jobs/${job.id}/undismiss`).set(agentAuth()).expect(202));

    expect(pending).toMatchObject({ permissionKey: 'fleet.job.dismiss', projectId: world.projectId });
    expect(await prisma.approvalRequest.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({
      permissionKey: 'fleet.job.dismiss', variant: 'rest:fleet-jobs.undismiss', status: 'pending',
    });
    expect((await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } })).attentionDismissedAt).toBeInstanceOf(Date);

    expect((await approve(pending.id)).status).toBe('executed');

    const row = await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row.attentionDismissedAt).toBeNull();
    expect(row.attentionDismissedById).toBeNull();
    expect(row.attentionDismissedByType).toBeNull();
  });

  it('AC-14: requeue clears prState, prRefreshedAt and the three dismissal columns with the result fields', async () => {
    const job = await createJob({
      prState: 'open', prRefreshedAt: new Date(),
      attentionDismissedAt: new Date(), attentionDismissedById: world.ids.dev, attentionDismissedByType: 'USER',
      resultBranch: 'feat/old', resultSha: 'abc123', resultPrUrl: 'https://github.com/acme/app/pull/9',
    });

    await request(server).post(`/api/projects/web/fleet/jobs/${job.id}/requeue`).set(auth('dev')).expect(200);

    const row = await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row).toMatchObject({
      state: 'QUEUED',
      prState: null, prRefreshedAt: null,
      attentionDismissedAt: null, attentionDismissedById: null, attentionDismissedByType: null,
      resultBranch: null, resultSha: null, resultPrUrl: null,
    });
  });

  it('AC-15: two simultaneous undismiss requests leave exactly one audit entry for undoing', async () => {
    const job = await createJob();
    await dismiss(job.id).expect(200);
    const dismissSummary = (await auditEntries(job.id))[0]?.summary;

    const [a, b] = await Promise.all([undismiss(job.id), undismiss(job.id)]);

    expect([a.status, b.status]).toEqual([200, 200]);
    expect(data<JobDto>(a).attentionDismissedAt).toBeNull();
    expect(data<JobDto>(b).attentionDismissedAt).toBeNull();
    const entries = await auditEntries(job.id);
    expect(entries).toHaveLength(2);
    expect(entries.filter((entry) => entry.summary !== dismissSummary)).toHaveLength(1);
  });
});
