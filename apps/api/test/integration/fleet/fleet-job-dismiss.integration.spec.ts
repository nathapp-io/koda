import { canRunDbTests } from '../../helpers/test-environment';
/**
 * attention-resolved-failures US-005 — dismiss a failed fleet job over HTTP (PG).
 *
 * `POST /api/projects/:slug/fleet/jobs/:id/dismiss` answers 200 with the job (`FleetJobDto`), keeping its state,
 * storing the dismisser and publishing one live event; a repeated request answers the unchanged job with no write,
 * audit entry or live event.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/fleet-job-dismiss.integration.spec.ts
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { fixtureDb } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface HomeSnapshot {
  projects: Array<{ id: string; slug: string; attentionJobs: number }>;
}

interface JobDto {
  id: string;
  state: string;
  attentionDismissedAt: string | null;
  attentionDismissedByName: string | null;
}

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

describeIntegration('dismiss a failed fleet job (US-005)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let seq = 0;

  const auth = (who: keyof FleetHttpWorld['tokens']) => ({ Authorization: `Bearer ${world.tokens[who]}` });
  const dismiss = (id: string, who: keyof FleetHttpWorld['tokens'] = 'dev', slug = 'web') =>
    request(server).post(`/api/projects/${slug}/fleet/jobs/${id}/dismiss`).set(auth(who));

  /** A job of `web` (or `ops`) whose defaults make it an unresolved failure. */
  const createJob = (over: Partial<Prisma.FleetJobUncheckedCreateInput> = {}) => {
    const projectId = over.projectId ?? world.projectId;
    return prisma.fleetJob.create({
      data: {
        projectId, repoId: projectId === world.projectId ? world.repoId : world.foreignRepoId,
        ref: 'trunk', command: 'RUN', feature: `dismiss-${++seq}`, profiles: [],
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
  }, 60_000);

  beforeEach(async () => {
    // Every case seeds its own failures; removing the previous case's jobs keeps the home count exact.
    await prisma.fleetJob.deleteMany({ where: { projectId: { in: [world.projectId, world.opsProjectId] } } });
  });

  afterAll(async () => {
    await app?.close();
  });

  it('AC-1: a developer dismisses a FAILED job and answers 200 with a non-null attentionDismissedAt', async () => {
    const job = await createJob();
    const dto = data<JobDto>(await dismiss(job.id).expect(200));
    expect(dto.id).toBe(job.id);
    expect(dto.attentionDismissedAt).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(dto.attentionDismissedAt as string))).toBe(false);
  });

  it('US-007 AC-1: job detail includes the user dismisser display name', async () => {
    const job = await createJob();
    const user = await prisma.user.findUniqueOrThrow({ where: { id: world.ids.dev }, select: { name: true, email: true } });
    const expectedName = user.name?.trim() || user.email.split('@')[0];
    await dismiss(job.id).expect(200);

    const dto = data<JobDto>(await request(server).get(`/api/projects/web/fleet/jobs/${job.id}`).set(auth('viewer')).expect(200));

    expect(dto.attentionDismissedByName).toBe(expectedName);
  });

  it('US-007 AC-2: job detail resolves an agent dismisser display name', async () => {
    const job = await createJob();
    const agent = await prisma.agent.create({ data: { name: 'Job Agent', slug: `job-agent-${++seq}`, apiKeyHash: `hash-${randomUUID()}` } });
    await dismiss(job.id);
    await prisma.fleetJob.update({ where: { id: job.id }, data: { attentionDismissedById: agent.id, attentionDismissedByType: 'AGENT' } });

    const dto = data<JobDto>(await request(server).get(`/api/projects/web/fleet/jobs/${job.id}`).set(auth('viewer')).expect(200));

    expect(dto.attentionDismissedByName).toBe(agent.name);
  });

  it('US-007 AC-3: job detail uses null when the dismisser no longer exists', async () => {
    const job = await createJob();
    await dismiss(job.id);
    await prisma.fleetJob.update({ where: { id: job.id }, data: { attentionDismissedById: 'deleted-dismisser', attentionDismissedByType: 'USER' } });

    const dto = data<JobDto>(await request(server).get(`/api/projects/web/fleet/jobs/${job.id}`).set(auth('viewer')).expect(200));

    expect(dto.attentionDismissedByName).toBeNull();
  });

  it('US-007 AC-4: the dismiss answer includes the dismisser display name', async () => {
    const job = await createJob();
    const user = await prisma.user.findUniqueOrThrow({ where: { id: world.ids.dev }, select: { name: true, email: true } });
    const expectedName = user.name?.trim() || user.email.split('@')[0];

    const dto = data<JobDto>(await dismiss(job.id).expect(200));

    expect(dto.attentionDismissedByName).toBe(expectedName);
  });

  it('AC-2: the dismiss request leaves the job state at FAILED', async () => {
    const job = await createJob();
    await dismiss(job.id).expect(200);
    const row = await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row.state).toBe('FAILED');
  });

  it('AC-3: the dismiss request stores the developer id and USER in the dismissal columns', async () => {
    const job = await createJob();
    await dismiss(job.id).expect(200);
    const row = await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row.attentionDismissedById).toBe(world.ids.dev);
    expect(row.attentionDismissedByType).toBe('USER');
    expect(row.attentionDismissedAt).toBeInstanceOf(Date);
  });

  it('AC-4: the dismiss request records exactly one audit entry with key fleet.job.dismiss', async () => {
    const job = await createJob();
    await dismiss(job.id).expect(200);
    expect(await auditEntries(job.id)).toEqual([expect.objectContaining({
      key: 'fleet.job.dismiss', resourceType: 'fleet-job', resourceId: job.id, projectId: world.projectId,
      actorType: 'USER', actorId: world.ids.dev,
    })]);
  });

  it('AC-5/AC-13: a second dismiss answers 200 with the first attentionDismissedAt and records no further audit entry', async () => {
    const job = await createJob();
    const first = data<JobDto>(await dismiss(job.id).expect(200));
    const afterFirst = await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } });

    const second = data<JobDto>(await dismiss(job.id).expect(200));

    expect(second.attentionDismissedAt).toBe(first.attentionDismissedAt);
    expect(second.state).toBe('FAILED');
    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } })).toEqual(afterFirst);
    expect(await auditEntries(job.id)).toHaveLength(1);
  });

  it('AC-6: two simultaneous dismiss requests for one FAILED job leave exactly one audit entry', async () => {
    const job = await createJob();
    const [a, b] = await Promise.all([dismiss(job.id), dismiss(job.id)]);

    expect([a.status, b.status]).toEqual([200, 200]);
    expect(data<JobDto>(a).attentionDismissedAt).toBe(data<JobDto>(b).attentionDismissedAt);
    expect(await auditEntries(job.id)).toHaveLength(1);
  });

  it.each(['QUEUED', 'ASSIGNED', 'RUNNING', 'UPLOADING', 'COMPLETED', 'CANCELLED'])(
    'AC-7: dismiss on a %s job answers 409 fleet.jobState',
    async (state) => {
      const job = await createJob({ state, finishedAt: state === 'COMPLETED' ? new Date() : null });
      const res = await dismiss(job.id).expect(409);
      expect(res.body.message).toBe(sentence('fleet.jobState.409', { state }));
      expect(await auditEntries(job.id)).toEqual([]);
      const row = await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } });
      expect(row.attentionDismissedAt).toBeNull();
    },
  );

  it.each(['ESCALATED', 'CRASHED'])('AC-7: dismiss on a %s job is allowed and answers 200', async (state) => {
    const job = await createJob({ state });
    const dto = data<JobDto>(await dismiss(job.id).expect(200));
    expect(dto.attentionDismissedAt).toEqual(expect.any(String));
  });

  it('AC-8: dismiss as a project viewer answers 403 and writes nothing', async () => {
    const job = await createJob();
    await dismiss(job.id, 'viewer').expect(403);
    const row = await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row.attentionDismissedAt).toBeNull();
    expect(await auditEntries(job.id)).toEqual([]);
  });

  it('AC-9: dismiss through a project the job does not belong to answers 404', async () => {
    const job = await createJob();
    await dismiss(job.id, 'root', 'ops').expect(404);
    const row = await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(row.attentionDismissedAt).toBeNull();
    expect(await auditEntries(job.id)).toEqual([]);
  });

  it('AC-10: after a developer dismisses the only unresolved failure GET /api/home reports attentionJobs 0 to another member', async () => {
    const job = await createJob();
    expect(await attentionJobsOf('viewer')).toBe(1);

    await dismiss(job.id, 'dev').expect(200);

    expect(await attentionJobsOf('viewer')).toBe(0);
    expect(await attentionJobsOf('dev')).toBe(0);
  });
});
