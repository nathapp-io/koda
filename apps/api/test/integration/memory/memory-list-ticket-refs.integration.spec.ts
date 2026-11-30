import { canRunDbTests } from '../../helpers/test-environment';
/**
 * R3-41: the project memory list names ticket subjects by their ref and can hide one predicate.
 *
 * `ticket:<id>` subjects carry `ticketRef` (`<KEY>-<number>`) so the page never shows a raw id, and
 * `excludePredicate=status` hides the rows that only mirror a ticket's status.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/memory/memory-list-ticket-refs.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { MemoryKind } from '../../../src/common/enums';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface Row { id: string; subject: string; predicate: string; ticketRef?: string | null }

describeIntegration('memory list ticket refs and predicate exclusion (R3-41)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let slug: string;
  let key: string;
  const server = () => app.getHttpServer();
  const list = (query: Record<string, string> = {}) => request(server()).get(`/api/projects/${slug}/memory`)
    .query(query).set({ Authorization: `Bearer ${world.tokens.root}` });
  const addItem = (subject: string, predicate: string, object = 'x') => db.memoryItem.create({
    data: { projectId: world.projectId, kind: MemoryKind.FACT, subject, predicate, object, status: 'active', confidence: 0.8 },
  });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    const project = await db.project.findUniqueOrThrow({ where: { id: world.projectId } });
    slug = project.slug; key = project.key;
  }, 120_000);

  afterAll(async () => { await app?.close(); });

  beforeEach(async () => {
    resetThrottle(app);
    await db.memoryItem.deleteMany({ where: { projectId: world.projectId } });
  });

  it('a ticket subject carries its ref; any other subject carries none', async () => {
    const ticket = await db.ticket.create({ data: { projectId: world.projectId, number: 4242, type: 'TASK', title: 'Add negate' } });
    const onTicket = await addItem(`ticket:${ticket.id}`, 'assigned_to');
    const other = await addItem('pipeline-1', 'state');

    const rows = data<{ records: Row[] }>(await list().expect(200)).records;

    expect(rows.find((row) => row.id === onTicket.id)?.ticketRef).toBe(`${key}-4242`);
    expect(rows.find((row) => row.id === other.id)?.ticketRef ?? null).toBeNull();
  });

  it('a ticket of another project is never named', async () => {
    const foreign = await db.ticket.create({ data: { projectId: world.opsProjectId, number: 7, type: 'TASK', title: 'Ops only' } });
    const item = await addItem(`ticket:${foreign.id}`, 'assigned_to');

    const rows = data<{ records: Row[] }>(await list().expect(200)).records;

    expect(rows.find((row) => row.id === item.id)?.ticketRef ?? null).toBeNull();
  });

  it('excludePredicate=status hides the status mirrors, with and without a search text', async () => {
    // "deployed" is a substring of no field, so only the stemmed full-text (ranked SQL) path can match it.
    const status = await addItem('ticket:t-status', 'status', 'the runner deploys nightly');
    const kept = await addItem('ticket:t-assign', 'assigned_to', 'the runner deploys nightly');

    const plain = data<{ records: Row[] }>(await list({ excludePredicate: 'status' }).expect(200)).records.map((row) => row.id);
    expect(plain).toContain(kept.id);
    expect(plain).not.toContain(status.id);

    const searched = data<{ records: Row[] }>(await list({ excludePredicate: 'status', text: 'deployed' }).expect(200)).records.map((row) => row.id);
    expect(searched).toContain(kept.id);
    expect(searched).not.toContain(status.id);
  });
});
