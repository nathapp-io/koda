import { canRunDbTests } from '../helpers/test-environment';
/**
 * ticket-spec-step US-001 — a REPO thread stores the ticket it was created for: `POST /api/projects/:slug/threads` takes
 * `ticketRef`, resolves it through the dispatch lookup (so a CLOSED ticket is refused), and every thread read answers
 * the ticket summary — with a soft-deleted ticket reading as no ticket.
 *
 * Acceptance setup: app.get(FLEET_CFG).threadsEnabled = true, project `web` (key WEB), member `dev`; requests as dev.
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/thread-ticket-link.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../src/generated/prisma/client';
import { resetDb } from '../helpers/reset-db';
import { bootHttpApp, data } from '../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpWorld } from '../helpers/fleet-fixtures';
import { FLEET_CFG, IFleetConfig } from '../../src/config/fleet.config';
import { expectGuardActive, fixtureDb } from '../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 20_000 });

/** What the thread routes answer for the create-time ticket (US-001). */
interface ThreadTicketBody {
  id: string;
  ticketId?: string;
  ticket: { id: string; ref: string; title: string; status: string } | null;
}

describeIntegration('thread create-time ticket (PG, ticket-spec-step US-001)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let projectKey: string;
  /** The project's next free ticket number; the tickets written here are the project's own rows. */
  let nextNumber = 1;
  let seq = 0;

  const cfg = () => app.get<IFleetConfig>(FLEET_CFG, { strict: false });
  const asDev = () => ({ Authorization: `Bearer ${world.tokens.dev}` });

  const seedTicket = async (over: { title?: string; status?: string } = {}) => prisma.ticket.create({ data: {
    projectId: world.projectId, number: nextNumber++, type: 'TASK', status: over.status ?? 'CREATED',
    title: over.title ?? `Ticket ${nextNumber}`,
  } });

  /** A create body for a REPO thread; each call names its own feature, so the repo/feature uniqueness never collides. */
  const repoThread = (ticketRef: string | undefined) => ({
    repoId: world.repoId, feature: `ticket-link-${++seq}`, title: 'Ticket-linked thread',
    backend: { kind: 'native', model: 'm1' }, ...(ticketRef === undefined ? {} : { ticketRef }),
  });

  const createThread = (ticketRef: string | undefined, token = world.tokens.dev) =>
    request(server).post('/api/projects/web/threads').set({ Authorization: `Bearer ${token}` }).send(repoThread(ticketRef));
  const getThread = (id: string) => request(server).get(`/api/projects/web/threads/${id}`).set(asDev());

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    cfg().threadsEnabled = true;
    projectKey = (await prisma.project.findUniqueOrThrow({ where: { slug: 'web' }, select: { key: true } })).key;
    const highest = await prisma.ticket.aggregate({ where: { projectId: world.projectId }, _max: { number: true } });
    nextNumber = (highest._max.number ?? 0) + 1;
  }, 30_000);

  afterAll(async () => {
    await app?.close();
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-9: POST a REPO body whose ticketRef names an open ticket answers 201 with that ref', async () => {
    const ticket = await seedTicket({ title: 'Login on mobile', status: 'IN_PROGRESS' });
    const ref = `${projectKey}-${ticket.number}`;

    const thread = data<ThreadTicketBody>(await createThread(ref).expect(201));

    expect(thread.ticket).toEqual({ id: ticket.id, ref, title: 'Login on mobile', status: 'IN_PROGRESS' });
    // The link is stored, not only reported: the row carries the ticket id.
    expect(await prisma.chatThread.findUniqueOrThrow({ where: { id: thread.id }, select: { ticketId: true } })).toEqual({ ticketId: ticket.id });
  });

  it('AC-10: POST a REPO body whose ticketRef names a CLOSED ticket answers 400 and writes no thread', async () => {
    const closed = await seedTicket({ title: 'Already closed', status: 'CLOSED' });
    const ref = `${projectKey}-${closed.number}`;
    const before = await prisma.chatThread.count({ where: { projectId: world.projectId } });

    const res = await createThread(ref).expect(400);

    // The dispatch lookup's own refusal, with the reason naming the ticket.
    expect(res.body.ret).not.toBe(0);
    expect(res.body.message).toBe(`Invalid dispatch: ticket ${ref}`);
    expect(await prisma.chatThread.count({ where: { projectId: world.projectId } })).toBe(before);
  });

  it('AC-11: GET the created thread answers the ticket ref, title and status', async () => {
    const ticket = await seedTicket({ title: 'Rename the header', status: 'CREATED' });
    const ref = `${projectKey}-${ticket.number}`;
    const created = data<ThreadTicketBody>(await createThread(ref).expect(201));

    const detail = data<ThreadTicketBody>(await getThread(created.id).expect(200));

    expect(detail.ticket).toEqual({ id: ticket.id, ref, title: 'Rename the header', status: 'CREATED' });
  });

  it('AC-12: GET a thread whose ticket was soft-deleted answers ticket null', async () => {
    const ticket = await seedTicket({ title: 'Soon removed' });
    const created = data<ThreadTicketBody>(await createThread(`${projectKey}-${ticket.number}`).expect(201));
    expect(created.ticket).not.toBeNull();

    await prisma.ticket.update({ where: { id: ticket.id }, data: { deletedAt: new Date() } });

    const detail = data<ThreadTicketBody>(await getThread(created.id).expect(200));
    expect(detail.ticket).toBeNull();
    // The link itself is untouched: a soft delete hides the ticket from the read, it does not unlink the thread.
    expect(await prisma.chatThread.findUniqueOrThrow({ where: { id: created.id }, select: { ticketId: true } })).toEqual({ ticketId: ticket.id });
  });

  it('AC-13: PATCH the cap of a ticket-linked thread answers the same ticket.ref', async () => {
    const ticket = await seedTicket({ title: 'Cap change', status: 'VERIFIED' });
    const ref = `${projectKey}-${ticket.number}`;
    const created = data<ThreadTicketBody>(await createThread(ref).expect(201));

    const patched = data<ThreadTicketBody>(await request(server).patch(`/api/projects/web/threads/${created.id}`)
      .set(asDev()).send({ maxCostUsd: 9 }).expect(200));

    expect(patched.ticket?.ref).toBe(ref);
    expect(patched.ticket).toEqual({ id: ticket.id, ref, title: 'Cap change', status: 'VERIFIED' });
  });

  it('creates a thread with ticket null when the body names no ticket, and refuses a malformed ref', async () => {
    const plain = data<ThreadTicketBody>(await createThread(undefined).expect(201));
    expect(plain.ticket).toBeNull();

    const res = await createThread('not a ref').expect(400);
    expect(res.body.ret).not.toBe(0);
    expect(res.body.message).toBe('Invalid thread input: ticketRef');
  });
});
