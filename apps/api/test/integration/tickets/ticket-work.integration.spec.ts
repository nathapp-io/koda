import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { runAsSystem } from '../../../src/action-context/action-context';
import { AuditRecorder } from '../../../src/audit/audit-recorder.service';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { grantKeys } from '../../../src/approvals/test-helpers/approval-fixtures';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { PrismaFleetTicketsRepository } from '../../../src/fleet/tickets/prisma-fleet-tickets.repository';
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
  const flow = (ticketId: string, state: string, questions?: unknown[], more: object[] = []) => db.fleetFlow.create({ data: {
    projectId: world.projectId, repoId: world.repoId, entry: 'NAX', createdByType: 'USER', createdById: world.ids.dev, branch: `feat/w${n}`,
    specSha: 'a'.repeat(40), setSha: 'a'.repeat(40), reviewerRole: 'r', supervisorRole: 's', costCapUsd: '5', state,
    features: { create: [{ position: 0, feature: 'f', specPath: 'f.md', dependsOn: [], state, currentStep: 'PLAN', ...(questions ? { questions: questions as never } : {}), tickets: { create: { ticketId } } }, ...more as never[]] },
  } });
  const feature = (position: number, state: string, ticketId: string, over: object = {}) => ({ position, feature: `f${position}`, specPath: `f${position}.md`, dependsOn: [], state, tickets: { create: { ticketId } }, ...over });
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

  it.each(['fleet.ticket-job.read', 'fleet.flow.read'])('a reader with %s alone gets no half of the story', async (only) => {
    const reader = await seedFleetHttpAgent(server(), world.tokens.root);
    await grantKeys(db, { type: 'AGENT', id: reader.id }, ['project.read', 'ticket.read', only], world.projectId);
    await app.get(PermissionCache).invalidate();
    const working = await ticket();
    await job(working.id, 'FAILED');
    await flow(working.id, 'RUNNING');
    expect(await rowOf(working.ref, reader.apiKey)).toMatchObject({ work: null });
    expect((await rowOf(working.ref))?.work).toMatchObject({ kind: 'running' });
  });

  it('reads the work of one ticket and of a page with the same three queries', async () => {
    const repo = app.get(PrismaTicketsRepository, { strict: false });
    const ids = (await db.ticket.findMany({ where: { projectId: world.projectId }, select: { id: true } })).map(({ id }) => id);
    const client = (repo as unknown as { db: { $queryRaw: unknown } }).db;
    const reads = vi.spyOn(client as { $queryRaw: () => unknown }, '$queryRaw');
    try {
      await repo.findWorkFacts(ids.slice(0, 1));
      expect(reads).toHaveBeenCalledTimes(3);
      expect((await repo.findWorkFacts(ids)).size).toBeGreaterThan(3);
      expect(reads).toHaveBeenCalledTimes(6);
      expect(await repo.findWorkFacts([])).toEqual(new Map());
      expect(reads).toHaveBeenCalledTimes(6);
    } finally { reads.mockRestore(); }
  });

  it('a flow with several features tells each ticket about its own feature', async () => {
    const [ready, asking, later] = [await ticket(), await ticket(), await ticket()];
    const made = await flow(ready.id, 'WAITING_ANSWER', undefined, [
      feature(1, 'WAITING_ANSWER', asking.id, { currentStep: 'PLAN', questions: [{ id: '1', question: 'a' }] }), feature(2, 'PENDING', later.id),
    ]);
    await db.fleetFlowFeature.updateMany({ where: { flowId: made.id, position: 0 }, data: { state: 'READY' } });
    expect((await rowOf(ready.ref))?.work).toMatchObject({ kind: 'waiting', step: 'WAITING_MERGE' });
    expect((await rowOf(asking.ref))?.work).toMatchObject({ kind: 'questions', count: 1 });
    expect((await rowOf(later.ref))?.work).toMatchObject({ kind: 'waiting', step: 'WAITING_TURN' });
  });

  it('a ticket of two features follows the one that is active', async () => {
    const both = await ticket();
    const made = await flow(both.id, 'RUNNING', undefined, [feature(1, 'RUNNING', both.id, { currentStep: 'RUN' })]);
    await db.fleetFlowFeature.updateMany({ where: { flowId: made.id, position: 0 }, data: { state: 'READY' } });
    expect((await rowOf(both.ref))?.work).toMatchObject({ kind: 'running', step: 'RUN' });
  });

  it('a fix of the PR counts as work on the ticket, on its own repository only', async () => {
    const working = await ticket();
    await job(working.id, 'ESCALATED', 1);
    const repo = await db.fleetRepo.findUniqueOrThrow({ where: { id: world.repoId } });
    const link = (owner: string) => ({ ticketId: working.id, url: `${repo.host}/${owner}/${repo.name}/pull/91`, provider: 'github', linkType: 'pr', prNumber: 91, prState: 'open', externalRef: `${owner}/${repo.name}#91` });
    const foreign = await db.ticketLink.create({ data: link('someone-else') });
    const fix = await db.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'main', command: 'FIX', feature: 'review-pr-91', profiles: [], maxCostUsd: '1', selectorLabels: [],
      requestedById: world.ids.dev, state: 'RUNNING', queuedAt: new Date(Date.UTC(2027, 0, 2, 10, 30)),
    } });
    expect((await rowOf(working.ref))?.work).toMatchObject({ kind: 'failed' });

    await db.ticketLink.delete({ where: { id: foreign.id } });
    await db.ticketLink.create({ data: link(repo.owner) });
    expect((await rowOf(working.ref))?.work).toMatchObject({ kind: 'running', step: 'FIX', jobId: fix.id });
    expect(JSON.stringify((await stop(working.ref).expect(409)).body)).toContain(fix.id);

    await db.fleetJob.update({ where: { id: fix.id }, data: { state: 'COMPLETED', finishedAt: new Date() } });
    expect((await rowOf(working.ref))?.work).toMatchObject({ kind: 'merge', jobId: fix.id });
  });

  it('a finished flow with an open PR is ready to merge, until the PR is a draft or the fix was sent back', async () => {
    const working = await ticket();
    const made = await flow(working.id, 'COMPLETED');
    await db.fleetFlow.update({ where: { id: made.id }, data: { endedAt: new Date(Date.now() - 60_000) } });
    const pr = await db.ticketLink.create({ data: { ticketId: working.id, url: 'https://github.com/acme/app/pull/92', provider: 'github', linkType: 'pr', prNumber: 92, prState: 'draft', externalRef: 'acme/app#92' } });
    expect((await rowOf(working.ref))?.work).toBeNull();
    await db.ticketLink.update({ where: { id: pr.id }, data: { prState: 'open' } });
    expect((await rowOf(working.ref))?.work).toMatchObject({ kind: 'merge', flowId: made.id });

    const url = `/api/projects/web/tickets/${working.ref}`;
    await request(server()).post(`${url}/fix`).set(auth(world.tokens.root)).send({ body: 'done' }).expect(200);
    expect((await rowOf(working.ref))?.work).toBeNull();
    await request(server()).post(`${url}/verify-fix?approve=false`).set(auth(world.tokens.root)).send({ body: 'not yet' }).expect(200);
    expect(await rowOf(working.ref)).toMatchObject({ work: null });
  });

  it('a failure is settled by stopping the work or by dismissing it', async () => {
    const [stopped, dismissed] = [await ticket(), await ticket()];
    await job(stopped.id, 'FAILED');
    const failed = await job(dismissed.id, 'FAILED');
    await stop(stopped.ref).expect(200);
    await db.fleetJob.update({ where: { id: failed.id }, data: { attentionDismissedAt: new Date() } });
    for (const { ref } of [stopped, dismissed]) expect((await rowOf(ref))?.work).toBeNull();
  });

  it('a stop that meets a dispatch waits for it, and is refused', async () => {
    const working = await ticket();
    const links = app.get(PrismaFleetTicketsRepository, { strict: false });
    const tx = app.get<ITransactionManager>(TRANSACTION_MANAGER, { strict: false });
    let answered = false;
    let stopping: Promise<request.Response> | undefined;
    const loose = await job((await ticket('CREATED')).id, 'QUEUED', 40);
    await runAsSystem('schedule', () => tx.run(async () => {
      await links.linkTickets(loose.id, [working.id]);
      await app.get(AuditRecorder).record({ key: 'fleet.job.dispatch', resourceType: 'fleet-job', resourceId: loose.id, projectId: world.projectId, summary: 'RUN' });
      stopping = stop(working.ref).then((res) => { answered = true; return res; });
      await new Promise((resolve) => { setTimeout(resolve, 400); });
      expect(answered).toBe(false);
    }));
    expect((await stopping)?.status).toBe(409);
    expect((await db.ticket.findUniqueOrThrow({ where: { id: working.id } })).status).toBe('IN_PROGRESS');
  });

  it('a requeued RUN takes its stopped ticket back to work, as who requeued it', async () => {
    const working = await ticket();
    const failed = await job(working.id, 'FAILED', 1);
    await stop(working.ref).expect(200);
    await request(server()).post(`/api/projects/web/fleet/jobs/${failed.id}/requeue`).set(auth(world.tokens.root)).expect((res) => { expect([200, 201, 202]).toContain(res.status); });
    expect((await db.ticket.findUniqueOrThrow({ where: { id: working.id } })).status).toBe('IN_PROGRESS');
    expect(failed.requestedById).toBe(world.ids.dev);
    const started = await db.ticketActivity.findFirstOrThrow({ where: { ticketId: working.id, toStatus: 'IN_PROGRESS' } });
    expect(started.actorUserId).toBe(world.ids.root);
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
