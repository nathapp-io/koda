import { canRunDbTests } from '../helpers/test-environment';
/**
 * ticket-spec-step US-002 — the ticket reads the ticket page and the thread detail need: the `?ticket=` thread list
 * filter (normalized, project-scoped and soft-delete aware), and the ticket fleet-jobs rows carrying the job's repo and
 * the thread it was dispatched from.
 *
 * Acceptance setup: app.get(FLEET_CFG).threadsEnabled = true, projects `web` (key WEB) and `ops` (key OPS) from the
 * shared fleet fixture, member `dev` reading as a developer of web. The threads, tickets and jobs are written as rows
 * — the create path is US-001's coverage, and every case here is about a read.
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/thread-ticket-reads.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../src/generated/prisma/client';
import { resetDb } from '../helpers/reset-db';
import { bootHttpApp, data } from '../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpWorld } from '../helpers/fleet-fixtures';
import { fixtureDb } from '../helpers/action-context';
import { FLEET_CFG, IFleetConfig } from '../../src/config/fleet.config';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 20_000 });

/** A thread row as the list answers it. */
interface ThreadListBody { items: Array<{ id: string }>; threadsEnabled: boolean }
/** A ticket fleet-jobs row as contract US-002 extends it. */
interface TicketFleetJobBody { id: string; repoId: string; threadId: string | null }

describeIntegration('thread ticket reads (PG, ticket-spec-step US-002)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  /** web's project key (`WEB`) and ops's (`OPS`); the refs below are built from them. */
  let projectKey: string;
  let opsKey: string;
  let seq = 0;

  const cfg = () => app.get<IFleetConfig>(FLEET_CFG, { strict: false });
  const asDev = () => ({ Authorization: `Bearer ${world.tokens.dev}` });

  /** A ticket of the given project at an explicit number, so the refs in the ACs stay literal. */
  const seedTicket = (projectId: string, number: number, over: { title?: string; status?: string } = {}) =>
    prisma.ticket.create({ data: {
      projectId, number, type: 'TASK', status: over.status ?? 'IN_PROGRESS',
      title: over.title ?? `Ticket ${number}`,
    } });

  /** A REPO thread row of the given project, linked to `ticketId` when one is given. */
  const seedThread = (input: { projectId: string; repoId: string; ticketId?: string; feature?: string }) =>
    prisma.chatThread.create({ data: {
      projectId: input.projectId, repoId: input.repoId, baseRef: 'trunk', feature: input.feature ?? `reads-${++seq}`,
      title: 'Ticket-linked thread', createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' }, skills: [],
      specPath: `.nax/features/reads-${seq}/spec.md`, ...(input.ticketId === undefined ? {} : { ticketId: input.ticketId }),
    }, select: { id: true } });

  const listThreads = (query: string) =>
    request(server).get(`/api/projects/web/threads?size=100&${query}`).set(asDev());

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    cfg().threadsEnabled = true;
    const keys = await prisma.project.findMany({ where: { id: { in: [world.projectId, world.opsProjectId] } }, select: { id: true, key: true } });
    projectKey = keys.find((project) => project.id === world.projectId)?.key ?? '';
    opsKey = keys.find((project) => project.id === world.opsProjectId)?.key ?? '';
  }, 30_000);

  afterAll(async () => {
    await app?.close();
  });

  it('AC-1: ?ticket=WEB-3 answers only the thread whose linked ticket is WEB-3', async () => {
    const target = await seedTicket(world.projectId, 3, { title: 'Login on mobile' });
    const other = await seedTicket(world.projectId, 4, { title: 'Rename the header' });
    const linked = await seedThread({ projectId: world.projectId, repoId: world.repoId, ticketId: target.id });
    await seedThread({ projectId: world.projectId, repoId: world.repoId, ticketId: other.id });
    await seedThread({ projectId: world.projectId, repoId: world.repoId });

    const body = data<ThreadListBody>(await listThreads(`ticket=${projectKey}-3`).expect(200));

    expect(body.items.map((item) => item.id)).toEqual([linked.id]);
  });

  it('AC-2: ?ticket=web-3 answers the same threads as ?ticket=WEB-3', async () => {
    const target = await seedTicket(world.projectId, 5, { title: 'Lower case ref' });
    const linked = await seedThread({ projectId: world.projectId, repoId: world.repoId, ticketId: target.id });

    const upper = data<ThreadListBody>(await listThreads(`ticket=${projectKey}-5`).expect(200));
    const lower = data<ThreadListBody>(await listThreads(`ticket=${projectKey}-5`.toLowerCase()).expect(200));
    // Padded as well: the controller trims before it normalizes.
    const padded = data<ThreadListBody>(await listThreads(`ticket=%20${projectKey}-5%20`).expect(200));

    expect(upper.items.map((item) => item.id)).toEqual([linked.id]);
    expect(lower.items).toEqual(upper.items);
    expect(padded.items).toEqual(upper.items);
  });

  it('AC-3: ?ticket=WEB-0 answers 400 naming the ticket filter', async () => {
    const res = await listThreads(`ticket=${projectKey}-0`).expect(400);

    expect(res.body.ret).not.toBe(0);
    expect(res.body.message).toBe('Invalid thread input: ticket');
  });

  it('AC-4: ?ticket=OTH-3 for another project\'s key answers no threads, even though that project has one', async () => {
    const foreign = await seedTicket(world.opsProjectId, 3, { title: 'Another project' });
    await seedThread({ projectId: world.opsProjectId, repoId: world.foreignRepoId, ticketId: foreign.id });

    const body = data<ThreadListBody>(await listThreads(`ticket=${opsKey}-3`).expect(200));

    expect(opsKey).not.toBe(projectKey);
    expect(body.items).toEqual([]);
  });

  it('AC-5: ?ticket=WEB-8 answers no threads once WEB-8 is soft-deleted', async () => {
    const target = await seedTicket(world.projectId, 8, { title: 'Soon removed' });
    const linked = await seedThread({ projectId: world.projectId, repoId: world.repoId, ticketId: target.id });
    expect(data<ThreadListBody>(await listThreads(`ticket=${projectKey}-8`).expect(200)).items.map((item) => item.id))
      .toEqual([linked.id]);

    await prisma.ticket.update({ where: { id: target.id }, data: { deletedAt: new Date() } });

    expect(data<ThreadListBody>(await listThreads(`ticket=${projectKey}-8`).expect(200)).items).toEqual([]);
  });

  it('AC-10: a ticket\'s fleet job dispatched from a thread answers its repoId and threadId', async () => {
    const ticket = await seedTicket(world.projectId, 11, { title: 'Thread handoff' });
    const thread = await seedThread({ projectId: world.projectId, repoId: world.repoId, ticketId: ticket.id });
    const job = await prisma.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'feat/thread-handoff', command: 'RUN', feature: 'thread-handoff',
      profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: thread.id,
    } });
    await prisma.fleetJobTicket.create({ data: { jobId: job.id, ticketId: ticket.id } });

    const rows = data<TicketFleetJobBody[]>(
      await request(server).get(`/api/projects/web/tickets/${projectKey}-11/fleet-jobs`).set(asDev()).expect(200),
    );

    expect(rows.find((row) => row.id === job.id)).toMatchObject({ id: job.id, repoId: world.repoId, threadId: thread.id });
  });

  it('AC-11: a ticket\'s fleet job dispatched from the Dispatch form answers threadId null', async () => {
    const ticket = await seedTicket(world.projectId, 12, { title: 'Dispatch form' });
    const job = await prisma.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'feat/dispatch-form', command: 'RUN', feature: 'dispatch-form',
      profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev,
    } });
    await prisma.fleetJobTicket.create({ data: { jobId: job.id, ticketId: ticket.id } });

    const rows = data<TicketFleetJobBody[]>(
      await request(server).get(`/api/projects/web/tickets/${projectKey}-12/fleet-jobs`).set(asDev()).expect(200),
    );

    const row = rows.find((candidate) => candidate.id === job.id);
    expect(row?.repoId).toBe(world.repoId);
    expect(row?.threadId).toBeNull();
  });
});
