import { mockAuditRecorder } from '../../../src/common/test-helpers/global-stubs.module';
import { canRunDbTests } from '../../helpers/test-environment';
/**
 * H13: outbox event envelope end-to-end integration test.
 *
 * Verifies the full producer -> outbox -> fan-out consumer path against a real
 * database:
 *
 * 1. A ticket status transition (TicketTransitionsService.start) enqueues a
 *    `ticket_event` whose payload is the FULL event envelope
 *    (`{ id, type, action, timestamp, ticketId, projectId, actorId, actorType, data }`).
 *    Before H13 the transitions service emitted no ticket_event at all, so
 *    memory extraction never ran for status changes.
 *
 * 2. Ticket assignment (TicketsService.assign) enqueues an `assigned`
 *    ticket_event with the same envelope shape.
 *
 * 3. Running the outbox processor dispatches those payloads through the
 *    MemoryOutboxSubscriber and produces real MemoryItem rows
 *    (`status` / `assigned_to` facts). Before H13 the producer payloads were a
 *    partial projection without `action`/`timestamp`, so the subscriber's
 *    extraction switches never matched and zero rows were produced.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:integration -- test/integration/memory/outbox-envelope.integration.spec.ts
 *
 * Bootstrapping follows the resetDb()/DATABASE_URL pattern used by the other
 * DB-backed integration suites (see test/integration/vcs/vcs-merged-pr.integration.spec.ts).
 * All repositories, services, and the transaction manager are real; nothing is mocked.
 */

import { PrismaClient } from '../../../src/generated/prisma/client';
import { PrismaService } from '@nathapp/nestjs-prisma';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import { OutboxRelay, OutboxService as NathappOutboxService } from '@nathapp/nestjs-outbox';
import { resetDb } from '../../helpers/reset-db';
import { PrismaOutboxRepository } from '../../../src/outbox/prisma-outbox.repository';
import { FanOutPublisher } from '../../../src/outbox/fan-out-publisher';
import { PrismaOutboxStore } from '../../../src/outbox/prisma-outbox.store';
import { PrismaEventsRepository } from '../../../src/events/prisma-events.repository';
import { TicketEventService } from '../../../src/events/ticket-event.service';
import { PrismaMemoryItemRepository } from '../../../src/memory/prisma-memory-item.repository';
import { ExtractionService } from '../../../src/memory/extraction.service';
import { MemoryOutboxSubscriber } from '../../../src/memory/memory-outbox.subscriber';
import { PrismaTicketsRepository } from '../../../src/tickets/prisma-tickets.repository';
import { TicketsService } from '../../../src/tickets/tickets.service';
import { TicketTransitionsService } from '../../../src/tickets/state-machine/ticket-transitions.service';
import { AfterCommitService } from '../../../src/permissions/after-commit.service';
import { MemoryKind, TicketStatus } from '../../../src/common/enums';
import type { KodaPrincipal } from '../../../src/auth/principal/koda-principal.types';
import { expectBindingOnlyFixtures, grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { createPgAdapter } from '../../../src/prisma/pg-adapter';

const DATABASE_URL = process.env.DATABASE_URL;
// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('H13: outbox ticket_event envelope drives memory extraction (real DB)', () => {
  vi.setConfig({ testTimeout: 30000 });

  let prismaService: PrismaService<PrismaClient>;
  let prisma: PrismaClient;
  let packageOutbox: NathappOutboxService;
  let relay: OutboxRelay;
  let ticketsService: TicketsService;
  let transitionsService: TicketTransitionsService;

  /**
   * Producers now record inside the write's transaction, so when the service
   * call resolves the outbox row is already committed — a direct query.
   */
  async function getOutboxRow(predicateAction: string): Promise<{
    id: string;
    eventId: string;
    payload: string;
  }> {
    const rows = await prisma.outboxEvent.findMany({
      where: { type: 'ticket_event', status: 'pending' },
    });
    const match = rows.find((r) => {
      try {
        return (JSON.parse(r.payload) as { action?: string }).action === predicateAction;
      } catch {
        return false;
      }
    });
    if (!match) {
      throw new Error(`No pending outbox row with action '${predicateAction}'`);
    }
    return match;
  }

  let projectId: string;
  let adminUserId: string;
  let transitionTicketId: string;
  let assignTicketId: string;

  let principal: KodaPrincipal;

  beforeAll(async () => {
    if (!DATABASE_URL) return;

    await resetDb(DATABASE_URL);

    prismaService = new PrismaService({
      client: PrismaClient,
      clientOptions: { adapter: createPgAdapter(DATABASE_URL) },
    });
    await prismaService.onModuleInit();
    prisma = prismaService.client;

    // Pass-through transaction manager: repositories always issue statements on
    // the ambient PrismaService.client, so on the historical SQLite backend a
    // real interactive transaction would just hold a write lock. A pass-through is behaviorally
    // equivalent here while keeping the FK enforcement of the real database.
    const txManager: ITransactionManager = {
      run: <T>(fn: () => Promise<T>): Promise<T> => fn(),
      getClient: <C = unknown>(): C => prisma as unknown as C,
      isInTransaction: () => false,
    };

    // Real outbox stack (package relay) + real memory fan-out subscriber.
    const publisher = new FanOutPublisher(new PrismaOutboxRepository(txManager, prismaService));
    const store = new PrismaOutboxStore(prismaService);
    packageOutbox = new NathappOutboxService(store, txManager);
    relay = new OutboxRelay({ store, publisher, relay: { enabled: false } }, store, publisher);
    const ticketEventService = new TicketEventService(new PrismaEventsRepository(prismaService));
    const memoryRepository = new PrismaMemoryItemRepository(txManager, prismaService);
    const memorySubscriber = new MemoryOutboxSubscriber(
      publisher,
      new ExtractionService(),
      memoryRepository,
      // Permissions P2 US-003: the subscriber records onWritten through an AuditRecorder. This spec is about the
      // envelope and the rows it drives, and its pass-through transaction manager never enters one, so the recorder
      // is a stub; the entry itself is asserted in `test/integration/audit/audit-memory-system.integration.spec.ts`.
      mockAuditRecorder as never,
    );
    memorySubscriber.onModuleInit();

    // Real producers. Producers take the package OutboxService (record()).
    const ticketRepo = new PrismaTicketsRepository(prismaService);
    // The 5th ctor arg (transitionsService) arrived with the M2 fix on PR #129;
    // assign() does not delegate to it, so a minimal stub satisfies DI here.
    transitionsService = new TicketTransitionsService(
      ticketRepo,
      txManager,
      // Permissions P1 (US-003): the required edge-check dependency; the envelope assertions below are
      // about what a successful transition records.
      { can: vi.fn().mockResolvedValue({ allowed: true, reason: 'granted' }) } as never,
      mockAuditRecorder as never,
      // US-006: the transition's external effects defer through it; outside a scope it runs them.
      new AfterCommitService(),
      // ragService, webhookDispatcher, vcsConnectionService, ticketLinksService and vcsLinkExtractorService
      // stay undefined: this spec asserts what a status transition records, not its VCS side effects.
      // (The `VCS_CFG` slot US-005 removed sat between `vcsLinkExtractorService` and `ticketEventService`;
      // passing a placeholder for it shifted both producers one slot right and recorded nothing.)
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ticketEventService,
      packageOutbox,
    );
    ticketsService = new TicketsService(
      ticketRepo,
      txManager,
      ticketEventService,
      packageOutbox,
      transitionsService,
      // Permissions P1 (US-004): the sixth argument is the key check, allow-all here: the envelope
      // assertions below are about what a successful write records, not about who may write.
      // Permissions P1 (US-002): the user assignee is eligible through its project keys, so the double
      // answers `effectiveKeys` too.
      {
        can: vi.fn().mockResolvedValue({ allowed: true, reason: 'granted' }),
        effectiveKeys: vi.fn().mockResolvedValue(new Set<string>(['project.read'])),
      } as never,
      { record: vi.fn().mockResolvedValue(undefined) } as never,
    );

    // Seed: project, ADMIN user (assignee), and two tickets.
    const project = await prisma.project.create({
      data: { name: 'H13 Project', slug: 'h13-project', key: 'HKK' },
    });
    projectId = project.id;

    const admin = await prisma.user.create({
      data: {
        email: 'h13-admin@koda.test',
        name: 'H13 Admin',
        passwordHash: 'not-a-real-hash',
      },
    });
    adminUserId = admin.id;
    // Permissions P1 US-004: the fixture principal is granted through bindings only — the member
    // baseline plus the global admin binding, whose mirror keeps `User.role` at `ADMIN` for the
    // notification and mention readers.
    await grantBaseline(prisma, { type: 'USER', id: adminUserId });
    await grantRole(prisma, { type: 'USER', id: adminUserId }, 'admin', null);
    principal = {
      id: admin.id,
      sub: admin.id,
      actorType: 'user',
      role: 'ADMIN',
      email: 'h13-admin@koda.test',
      blacklisted: false,
      revoked: false,
      authorities: [],
      name: 'H13 Admin',
    } as unknown as KodaPrincipal;

    const transitionTicket = await prisma.ticket.create({
      data: {
        projectId,
        number: 1,
        type: 'BUG',
        title: 'Transition me',
        status: TicketStatus.VERIFIED,
        priority: 'HIGH',
      },
    });
    transitionTicketId = transitionTicket.id;

    const assignTicket = await prisma.ticket.create({
      data: {
        projectId,
        number: 2,
        type: 'BUG',
        title: 'Assign me',
        status: TicketStatus.CREATED,
        priority: 'MEDIUM',
      },
    });
    assignTicketId = assignTicket.id;
  });

  afterAll(async () => {
    if (prismaService) {
      await prismaService.onModuleDestroy();
    }
  });

  it('fixtures grant through bindings only', async () => {
    await expectBindingOnlyFixtures(prisma, [{ type: 'USER', id: adminUserId }]);
  });

  it('RED baseline: the legacy partial payload shape produces zero memory items', async () => {
    // Before H13 producers recorded {ticketId, projectId, actorId, data} with no
    // action/id/timestamp. The memory subscriber switches on `action`, so this
    // payload was silently ignored — this test pins that baseline at runtime.
    await packageOutbox.record({
      type: 'ticket_event',
      payload: {
        ticketId: transitionTicketId,
        projectId,
        actorId: adminUserId,
        data: {},
      },
      metadata: { projectId, eventId: 'legacy-evt-1' },
    });
    await relay.dispatchPendingBatch();

    const items = await prisma.memoryItem.findMany({
      where: { projectId, subject: `ticket:${transitionTicketId}` },
    });
    expect(items).toHaveLength(0);

    const processed = await prisma.outboxEvent.findFirstOrThrow({ where: { eventId: 'legacy-evt-1' } });
    expect(processed.status).toBe('published');
  });

  it('status transition enqueues a status_changed ticket_event whose full envelope yields a status MemoryItem', async () => {
    // Sanity: no memory items for the ticket before the transition.
    const before = await prisma.memoryItem.count({ where: { projectId, subject: `ticket:${transitionTicketId}` } });
    expect(before).toBe(0);

    // RED (pre-H13): transitions emitted no ticket_event at all, so this
    // enqueued nothing and the outbox had nothing to process.
    await transitionsService.start('h13-project', 'HKK-1', principal);

    // The outbox payload must be the full event envelope.
    const outboxRow = await getOutboxRow('status_changed');
    const payload = JSON.parse(outboxRow.payload);
    expect(payload).toEqual({
      id: expect.any(String),
      type: 'ticket_event',
      action: 'status_changed',
      timestamp: expect.any(String),
      ticketId: transitionTicketId,
      projectId,
      actorId: adminUserId,
      actorType: 'user',
      data: { fromStatus: TicketStatus.VERIFIED, newStatus: TicketStatus.IN_PROGRESS },
    });
    expect(payload.id).toBe(outboxRow.eventId);
    expect(() => new Date(payload.timestamp)).not.toThrow();

    // GREEN: the full envelope drives real memory extraction end-to-end.
    await relay.dispatchPendingBatch();

    const items = await prisma.memoryItem.findMany({
      where: { projectId, subject: `ticket:${transitionTicketId}` },
    });
    expect(items).toHaveLength(1);
    const item = items[0];
    expect(item.kind).toBe(MemoryKind.FACT);
    expect(item.predicate).toBe('status');
    expect(item.object).toBe(TicketStatus.IN_PROGRESS);
    expect(item.sourceType).toBe('ticket_event');
    expect(item.status).toBe('active');

    // The outbox row was processed successfully.
    const processed = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: outboxRow.id } });
    expect(processed.status).toBe('published');
  });

  it('assign enqueues an assigned ticket_event whose full envelope yields an assigned_to MemoryItem', async () => {
    await ticketsService.assign('h13-project', 'HKK-2', { userId: adminUserId }, principal);

    const outboxRow = await getOutboxRow('assigned');
    const payload = JSON.parse(outboxRow.payload);
    expect(payload).toEqual({
      id: expect.any(String),
      type: 'ticket_event',
      action: 'assigned',
      timestamp: expect.any(String),
      ticketId: assignTicketId,
      projectId,
      actorId: adminUserId,
      actorType: 'user',
      data: { assignedTo: adminUserId, assigneeType: 'user' },
    });

    await relay.dispatchPendingBatch();

    const items = await prisma.memoryItem.findMany({
      where: { projectId, subject: `ticket:${assignTicketId}`, predicate: 'assigned_to' },
    });
    expect(items).toHaveLength(1);
    expect(items[0].object).toBe(adminUserId);
    expect(items[0].kind).toBe(MemoryKind.FACT);
    expect(items[0].sourceType).toBe('ticket_event');
  });
});
