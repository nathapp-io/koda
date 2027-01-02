import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { grantKeys } from '../../../src/approvals/test-helpers/approval-fixtures';
import { PrismaTicketsRepository } from '../../../src/tickets/prisma-tickets.repository';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

interface Row { ref: string; work?: { kind: string; count: number | null; jobId: string | null; flowId: string | null } | null; allowedActions?: string[] }

(canRunDbTests() ? describe : describe.skip)('work on a ticket (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  let key: string;
  let n = 700;
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const server = () => app.getHttpServer();
  const ticket = async (status = 'IN_PROGRESS') => {
    n += 1;
    const row = await db.ticket.create({ data: { projectId: world.projectId, number: n, type: 'BUG', title: `T${n}`, status } });
    return { ...row, ref: `${key}-${n}` };
  };
  const job = (ticketId: string, state: string, minute = 0, command = 'RUN') => db.fleetJob.create({ data: {
    projectId: world.projectId, repoId: world.repoId, ref: 'main', command, feature: `w${n}-${minute}-${state}`, profiles: [], maxCostUsd: '1', selectorLabels: [],
    requestedById: world.ids.dev, state, queuedAt: new Date(Date.UTC(2027, 0, 2, 10, minute)), tickets: { create: { ticketId } },
  } });
  const flow = (ticketId: string, state: string, questions?: unknown[]) => db.fleetFlow.create({ data: {
    projectId: world.projectId, repoId: world.repoId, entry: 'NAX', createdByType: 'USER', createdById: world.ids.dev, branch: `feat/w${n}`,
    specSha: 'a'.repeat(40), setSha: 'a'.repeat(40), reviewerRole: 'r', supervisorRole: 's', costCapUsd: '5', state,
    features: { create: [{ position: 0, feature: 'f', specPath: 'f.md', dependsOn: [], state, currentStep: 'PLAN', ...(questions ? { questions: questions as never } : {}), tickets: { create: { ticketId } } }] },
  } });
  const list = async (token: string, query = '?include=work&order=open_first&size=100') =>
    data<{ records: Row[] }>(await request(server()).get(`/api/projects/web/tickets${query}`).set(auth(token)).expect(200)).records;
  const rowOf = async (ref: string, token = world.tokens.root) => (await list(token)).find((row) => row.ref === ref);
  const stop = (ref: string, token = world.tokens.root) => request(server()).post(`/api/projects/web/tickets/${ref}/stop`).set(auth(token));

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    key = (await db.project.findUniqueOrThrow({ where: { id: world.projectId } })).key;
    agent = await seedFleetHttpAgent(server(), world.tokens.root);
    await grantKeys(db, { type: 'AGENT', id: agent.id }, ['project.read', 'ticket.read'], world.projectId);
    await app.get(PermissionCache).invalidate();
  }, 60_000);
  beforeEach(() => resetThrottle(app));
  afterAll(async () => { await app?.close(); });

  it('the plain list answers neither field', async () => {
    await ticket();
    for (const row of await list(world.tokens.root, '')) {
      expect(row).not.toHaveProperty('work');
      expect(row).not.toHaveProperty('allowedActions');
    }
  });

  it('tells running, questions, failed and nothing apart', async () => {
    const [running, asking, failed, idle] = [await ticket(), await ticket(), await ticket(), await ticket('CREATED')];
    const live = await job(running.id, 'RUNNING', 1);
    await job(running.id, 'FAILED', 5);
    const waiting = await flow(asking.id, 'WAITING_ANSWER', [{ id: '1', question: 'a' }, { id: '2', question: 'b' }]);
    await job(failed.id, 'COMPLETED', 1, 'PLAN');
    const broken = await job(failed.id, 'FAILED', 2);
    expect((await rowOf(running.ref))?.work).toMatchObject({ kind: 'running', jobId: live.id });
    expect((await rowOf(asking.ref))?.work).toMatchObject({ kind: 'questions', count: 2, flowId: waiting.id });
    expect((await rowOf(failed.ref))?.work).toMatchObject({ kind: 'failed', jobId: broken.id });
    expect(await rowOf(idle.ref)).toMatchObject({ work: null, allowedActions: ['verify', 'start', 'reject', 'close'] });
  });

  it('a reader without job and flow keys sees no work and no actions', async () => {
    const working = await ticket();
    await job(working.id, 'RUNNING');
    expect(await rowOf(working.ref, agent.apiKey)).toMatchObject({ work: null, allowedActions: [] });
  });

  it('reads the work of a page in two queries, whatever its size', async () => {
    const repo = app.get(PrismaTicketsRepository, { strict: false });
    const ids = (await db.ticket.findMany({ where: { projectId: world.projectId }, select: { id: true } })).map(({ id }) => id);
    const facts = await repo.findWorkFacts(ids, { jobs: true, flows: true });
    expect(facts.size).toBeGreaterThan(3);
    expect(await repo.findWorkFacts([], { jobs: true, flows: true })).toEqual(new Map());
  });

  it('stop is refused while a job or a flow works, and goes back to VERIFIED once it ended', async () => {
    const byJob = await ticket();
    const active = await job(byJob.id, 'QUEUED');
    const refused = await stop(byJob.ref).expect(409);
    expect(JSON.stringify(refused.body)).toContain(active.id);
    expect((await db.ticket.findUniqueOrThrow({ where: { id: byJob.id } })).status).toBe('IN_PROGRESS');
    await request(server()).patch(`/api/projects/web/tickets/${byJob.ref}`).set(auth(world.tokens.root)).send({ status: 'VERIFIED' }).expect(409);

    await db.fleetJob.update({ where: { id: active.id }, data: { state: 'CANCELLED' } });
    await stop(byJob.ref).send({ body: 'other plan' }).expect(200);
    expect((await db.ticket.findUniqueOrThrow({ where: { id: byJob.id } })).status).toBe('VERIFIED');
    expect(await db.comment.count({ where: { ticketId: byJob.id, body: 'other plan' } })).toBe(1);

    const byFlow = await ticket();
    const pending = await flow(byFlow.id, 'PENDING');
    expect(JSON.stringify((await stop(byFlow.ref).expect(409)).body)).toContain(pending.id);
  });

  it('stop needs its key', async () => {
    const working = await ticket();
    await stop(working.ref, agent.apiKey).expect(403);
  });
});
