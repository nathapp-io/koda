import { canRunDbTests } from '../../helpers/test-environment';
/**
 * R3-16: `GET /projects/:slug/tickets/:ref/history` answers the ticket's own created, status and
 * assignment events, oldest first, with readable names, so the ticket's Activity feed can interleave
 * them with its comments.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/tickets/ticket-history.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { createMemberWithToken } from '../../helpers/user-fixtures';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface Entry {
  id: string;
  kind: 'created' | 'status' | 'assigned';
  fromStatus: string | null;
  toStatus: string | null;
  assigneeName: string | null;
  unassigned: boolean;
  actorName: string | null;
  createdAt: string;
}

describeIntegration('ticket history route (R3-16)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let slug: string;
  let key: string;
  let serial = 0;
  const server = () => app.getHttpServer();
  const history = (ref: string, token = world.tokens.root) => request(server())
    .get(`/api/projects/${slug}/tickets/${ref}/history`).set({ Authorization: `Bearer ${token}` });
  const event = (ticketId: string, action: string, payload: object, at: number, projectId = world.projectId) =>
    db.ticketEvent.create({ data: {
      ticketId, projectId, action, actorId: world.ids.root, actorType: 'user', source: 'api',
      data: JSON.stringify(payload), createdAt: new Date(at), timestamp: new Date(at),
    } });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    const project = await db.project.findUniqueOrThrow({ where: { id: world.projectId } });
    slug = project.slug; key = project.key;
  }, 120_000);

  afterAll(async () => { await app?.close(); });
  beforeEach(() => { resetThrottle(app); });

  it('answers created, status and assignment events oldest first, with names and no other actions', async () => {
    const ticket = await db.ticket.create({ data: { projectId: world.projectId, number: 900 + ++serial, type: 'TASK', title: 'History' } });
    const root = await db.user.findUniqueOrThrow({ where: { id: world.ids.root } });
    await event(ticket.id, 'TICKET_CREATED', {}, 1_000);
    await event(ticket.id, 'assigned', { assignedTo: root.id, assigneeType: 'user' }, 2_000);
    await event(ticket.id, 'status_changed', { fromStatus: 'CREATED', newStatus: 'VERIFIED' }, 3_000);
    await event(ticket.id, 'TICKET_UPDATED', { title: 'x' }, 4_000);
    await event(ticket.id, 'assigned', { assignedTo: null, assigneeType: null }, 5_000);

    const rows = data<Entry[]>(await history(`${key}-${ticket.number}`).expect(200));

    const name = root.name?.trim() || root.email.split('@')[0];
    expect(rows.map((row) => row.kind)).toEqual(['created', 'assigned', 'status', 'assigned']);
    expect(rows[1]).toMatchObject({ assigneeName: name, actorName: name });
    expect(rows[2]).toMatchObject({ fromStatus: 'CREATED', toStatus: 'VERIFIED' });
    expect(rows[3]).toMatchObject({ assigneeName: null, unassigned: true });
    expect(rows[1]?.unassigned).toBe(false);
    expect(JSON.stringify(rows)).not.toContain('@');
  });

  it('an assignee that no longer resolves is not reported as an unassignment', async () => {
    const ticket = await db.ticket.create({ data: { projectId: world.projectId, number: 900 + ++serial, type: 'TASK', title: 'Gone' } });
    await event(ticket.id, 'assigned', { assignedTo: 'cmdeletedmember', assigneeType: 'user' }, 1_000);

    const rows = data<Entry[]>(await history(`${key}-${ticket.number}`).expect(200));

    expect(rows[0]).toMatchObject({ kind: 'assigned', assigneeName: null, unassigned: false });
  });

  it('a long history keeps the newest events, still oldest first', async () => {
    const ticket = await db.ticket.create({ data: { projectId: world.projectId, number: 900 + ++serial, type: 'TASK', title: 'Busy' } });
    await db.ticketEvent.createMany({ data: Array.from({ length: 205 }, (_, i) => ({
      ticketId: ticket.id, projectId: world.projectId, action: 'status_changed', actorId: world.ids.root, actorType: 'user',
      source: 'api', data: JSON.stringify({ fromStatus: 'IN_PROGRESS', newStatus: `S${i}` }),
      createdAt: new Date(10_000 + i * 1_000), timestamp: new Date(10_000 + i * 1_000),
    })) });

    const rows = data<Entry[]>(await history(`${key}-${ticket.number}`).expect(200));

    expect(rows).toHaveLength(200);
    expect(rows[0]?.toStatus).toBe('S5');
    expect(rows[199]?.toStatus).toBe('S204');
  });

  it('never answers another ticket\'s or another project\'s events', async () => {
    const mine = await db.ticket.create({ data: { projectId: world.projectId, number: 900 + ++serial, type: 'TASK', title: 'Mine' } });
    const other = await db.ticket.create({ data: { projectId: world.projectId, number: 900 + ++serial, type: 'TASK', title: 'Other' } });
    await event(mine.id, 'TICKET_CREATED', {}, 1_000);
    await event(other.id, 'TICKET_CREATED', {}, 1_000);
    await event(mine.id, 'TICKET_CREATED', {}, 1_500, world.opsProjectId);

    const rows = data<Entry[]>(await history(`${key}-${mine.number}`).expect(200));

    expect(rows).toHaveLength(1);
  });

  it('is refused to a caller who is not a member of the project', async () => {
    const ticket = await db.ticket.create({ data: { projectId: world.projectId, number: 900 + ++serial, type: 'TASK', title: 'Private' } });
    const outsider = await createMemberWithToken(server(), db, { email: `outsider-${serial}@koda.test`, name: 'Outsider' });

    await history(`${key}-${ticket.number}`, outsider.token).expect(403);
  });

  it('answers 404 for an unknown ticket', async () => {
    await history(`${key}-99999`).expect(404);
  });
});
