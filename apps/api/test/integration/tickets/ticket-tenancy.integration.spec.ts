import { canRunDbTests } from '../../helpers/test-environment';
/**
 * H5 — Ticket tenancy integration tests
 *
 * Tickets resolved by ref (CUID or KEY-N) must be strictly project-scoped,
 * and transitions must reject soft-deleted tickets:
 *   AC-1: cross-project CUID ref → 404 on GET
 *   AC-2: cross-project CUID ref → 404 on transition (close)
 *   AC-3: soft-deleted ticket → 404 on transition (close)
 *   AC-4: foreign KEY prefix (OTHER-5) → 404 even when the project has #5
 *
 * Run: cd apps/api && bunx jest test/integration/tickets/ticket-tenancy.integration.spec.ts
 *
 * Bootstraps a Nest testing module with the REAL PrismaClient against
 * DATABASE_URL (see test/global-setup.ts / test/helpers/reset-db.ts) and
 * exercises the service layer (TicketsService.findByRef,
 * TicketTransitionsService.close) exactly as the controller would.
 */

import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { TicketsService } from '../../../src/tickets/tickets.service';
import { AuditRecorder } from '../../../src/audit/audit-recorder.service';
import { mockAuditRecorder } from '../../../src/common/test-helpers/global-stubs.module';
import { TicketTransitionsService } from '../../../src/tickets/state-machine/ticket-transitions.service';
import { AfterCommitService } from '../../../src/permissions/after-commit.service';
import { PrismaTicketsRepository } from '../../../src/tickets/prisma-tickets.repository';
import { TICKET_REPOSITORY } from '../../../src/tickets/domain/ticket.domain';
import { PermissionService } from '../../../src/permissions/permission.service';
import { TicketLinksService } from '../../../src/ticket-links/ticket-links.service';
import { PrismaTicketLinkRepository } from '../../../src/ticket-links/prisma-ticket-link.repository';
import { TicketEventService } from '../../../src/events/ticket-event.service';
import { OutboxService } from '@nathapp/nestjs-outbox';
import type { KodaPrincipal } from '../../../src/auth/principal/koda-principal.types';
import { expectBindingOnlyFixtures, grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { createPgAdapter } from '../../../src/prisma/pg-adapter';

const DATABASE_URL = process.env.DATABASE_URL;
// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('H5 ticket tenancy', () => {
  let module: TestingModule;
  let ticketsService: TicketsService;
  let transitionsService: TicketTransitionsService;
  let ticketLinksService: TicketLinksService;
  let prisma: PrismaService<PrismaClient>;

  // The close() positive control writes a GENERAL comment authored by this
  // principal, so its id must reference a real seeded User row (author FK).
  let principalId = '';
  const principal = {
    id: 'user-tenancy-1',
    sub: 'user-tenancy-1',
    actorType: 'user' as const,
    role: 'MEMBER' as const,
    email: 'tenancy@example.com',
    blacklisted: false,
    revoked: false,
    authorities: [] as string[],
    name: 'Tenancy Tester',
  } as KodaPrincipal;

  let projectAId: string;
  let projectBId: string;
  let ticketA5Id: string; // project A #5 (for the OTHER-5 test)
  let ticketBId: string; // project B ticket, IN_PROGRESS (transitionable)
  let deletedTicketBId: string; // project B ticket, soft-deleted, IN_PROGRESS

  it('only the winning delete publishes and later edits and assignments lose', async () => {
    const ticket = await prisma.client.ticket.create({
      data: { projectId: projectAId, number: 6, type: 'BUG', title: 'Concurrent delete', status: 'IN_PROGRESS', priority: 'MEDIUM' },
    });
    const repo = module.get(PrismaTicketsRepository);
    const remove = repo.softDeleteTicket.bind(repo);
    let arrivals = 0;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    const barrier = vi.spyOn(repo, 'softDeleteTicket').mockImplementation(async id => {
      if (++arrivals === 2) release();
      await ready;
      return remove(id);
    });
    try {
      const results = await Promise.allSettled([1, 2].map(() => ticketsService.softDelete('proj-a', ticket.id, principal)));
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.find(r => r.status === 'rejected')?.reason).toBeInstanceOf(NotFoundAppException);
      expect(module.get(TicketEventService).create).toHaveBeenCalledTimes(1);
      expect(module.get(OutboxService).record).toHaveBeenCalledTimes(1);
      expect(mockAuditRecorder.record).toHaveBeenCalledTimes(1);
      expect(await repo.updateTicket(ticket.id, { title: 'lost' })).toBeNull();
      expect(await repo.assignTicket(ticket.id, { assignedToUserId: principalId, assignedToAgentId: null })).toBeNull();
    } finally {
      barrier.mockRestore();
    }
  });

  beforeAll(async () => {
    await resetDb();

    module = await Test.createTestingModule({
      providers: [
        TicketsService,
        { provide: AuditRecorder, useValue: mockAuditRecorder },
        TicketTransitionsService,
        // Permissions P1 (US-003): TicketTransitionsService's required third dependency; the tenancy
        // assertions below are about lookups and writes, not about who may make them.
        { provide: PermissionService, useValue: { can: vi.fn().mockResolvedValue({ allowed: true, reason: 'granted' }) } },
        // Permissions P1 (US-006): the transition's post-commit seam. No scope is open here, so its
        // external effects run immediately.
        AfterCommitService,
        PrismaTicketsRepository,
        { provide: TICKET_REPOSITORY, useExisting: PrismaTicketsRepository },
        TicketLinksService,
        PrismaTicketLinkRepository,
        {
          provide: PrismaService,
          useFactory: () =>
            new PrismaService({
              client: PrismaClient,
              clientOptions: { adapter: createPgAdapter(DATABASE_URL) },
            }),
        },
        {
          // Real repositories against the real DB; transactions run inline.
          provide: TRANSACTION_MANAGER,
          useValue: {
            run: vi.fn((fn: () => Promise<unknown>) => fn()),
            getClient: vi.fn(),
            isInTransaction: vi.fn(() => false),
          },
        },
        { provide: TicketEventService, useValue: { create: vi.fn().mockResolvedValue({ id: 'evt-1' }) } },
        { provide: OutboxService, useValue: { record: vi.fn().mockResolvedValue(undefined) } },
      ],
    }).compile();

    ticketsService = module.get<TicketsService>(TicketsService);
    transitionsService = module.get<TicketTransitionsService>(TicketTransitionsService);
    ticketLinksService = module.get<TicketLinksService>(TicketLinksService);
    prisma = module.get<PrismaService<PrismaClient>>(PrismaService);
    await prisma.onModuleInit();

    // Seed: project A (key=KDA), project B (key=KDB).
    const projectA = await prisma.client.project.create({
      data: { name: 'Project A', slug: 'proj-a', key: 'KDA' },
    });
    const projectB = await prisma.client.project.create({
      data: { name: 'Project B', slug: 'proj-b', key: 'KDB' },
    });
    projectAId = projectA.id;
    projectBId = projectB.id;

    const principalUser = await prisma.client.user.create({
      data: { email: 'tenancy@example.com', name: 'Tenancy Tester', passwordHash: 'x' },
    });
    principalId = principalUser.id;
    (principal as { id: string }).id = principalId;
    (principal as { sub: string }).sub = principalId;
    // Permissions P1 US-004: the fixture principal is granted through bindings only — the member
    // baseline production writes for every user it creates.
    await grantBaseline(prisma.client, { type: 'USER', id: principalId });

    // Project A has its own ticket #5 (transitionable target of OTHER-5).
    const ticketA5 = await prisma.client.ticket.create({
      data: {
        projectId: projectAId,
        number: 5,
        type: 'BUG',
        title: 'A ticket five',
        status: 'IN_PROGRESS',
        priority: 'MEDIUM',
      },
    });
    ticketA5Id = ticketA5.id;

    // Project B ticket reachable only from B; IN_PROGRESS so an unscoped
    // close() would succeed — making the 404 assertions meaningful.
    const ticketB = await prisma.client.ticket.create({
      data: {
        projectId: projectBId,
        number: 1,
        type: 'BUG',
        title: 'B ticket one',
        status: 'IN_PROGRESS',
        priority: 'MEDIUM',
      },
    });
    ticketBId = ticketB.id;

    const deletedTicketB = await prisma.client.ticket.create({
      data: {
        projectId: projectBId,
        number: 2,
        type: 'BUG',
        title: 'B ticket deleted',
        status: 'IN_PROGRESS',
        priority: 'MEDIUM',
        deletedAt: new Date(),
      },
    });
    deletedTicketBId = deletedTicketB.id;
  });

  afterAll(async () => {
    await prisma?.onModuleDestroy();
  });

  it('fixtures grant through bindings only', async () => {
    await expectBindingOnlyFixtures(prisma.client, [{ type: 'USER', id: principalId }]);
  });

  it('AC-1: cross-project CUID ref → 404 on GET, while it resolves inside its own project', async () => {
    // The same CUID against its own project resolves (positive control).
    const own = await ticketsService.findByRef('proj-b', ticketBId);
    expect(own.id).toBe(ticketBId);

    // Against project A it must be a uniform 404.
    await expect(ticketsService.findByRef('proj-a', ticketBId)).rejects.toThrow(
      NotFoundAppException,
    );
  });

  it('AC-2: cross-project CUID transition → 404 on A, while it succeeds inside B', async () => {
    // Cross-project close must be a 404, not a silent success on B's ticket
    // (ticketB is IN_PROGRESS, so an unscoped close would succeed here).
    await expect(
      transitionsService.close('proj-a', ticketBId, 'cross-project close', principal),
    ).rejects.toThrow(NotFoundAppException);

    // Positive control: the ticket is transitionable in its own project.
    await transitionsService.close('proj-b', ticketBId, 'tenancy positive control', principal);
    const closed = await prisma.client.ticket.findUnique({ where: { id: ticketBId } });
    expect(closed?.status).toBe('CLOSED');
  });

  it('AC-3: soft-deleted ticket transition → 404', async () => {
    // deletedTicketBId is IN_PROGRESS but soft-deleted: an unscoped
    // findUnique would resolve it and close() would succeed.
    await expect(
      transitionsService.close('proj-b', deletedTicketBId, 'deleted ticket close', principal),
    ).rejects.toThrow(NotFoundAppException);
  });

  it('AC-4: foreign KEY prefix (OTHER-5) → 404 even when A has #5', async () => {
    // Project A owns KDA-5 (positive control).
    const own = await ticketsService.findByRef('proj-a', 'KDA-5');
    expect(own.id).toBe(ticketA5Id);

    // A foreign prefix must not fall through to "project A's ticket #5".
    await expect(ticketsService.findByRef('proj-a', 'OTHER-5')).rejects.toThrow(
      NotFoundAppException,
    );
  });

  it('AC-5: foreign KEY prefix on ticket-links endpoints → 404 even when A has #5', async () => {
    // Positive control: links endpoints resolve KDA-5 normally.
    await expect(ticketLinksService.findByTicket('proj-a', 'KDA-5')).resolves.toEqual([]);

    // The same foreign prefix must 404 on links endpoints too — an unscoped
    // number lookup would have resolved project A's own #5.
    await expect(
      ticketLinksService.findByTicket('proj-a', 'OTHER-5'),
    ).rejects.toThrow(NotFoundAppException);
    await expect(
      ticketLinksService.create('proj-a', 'OTHER-5', {
        url: 'https://github.com/owner/repo/pull/1',
      }),
    ).rejects.toThrow(NotFoundAppException);
    await expect(
      ticketLinksService.remove('proj-a', 'OTHER-5', 'link-xyz', principal),
    ).rejects.toThrow(NotFoundAppException);
  });

  it('smoke: seeded state is consistent (A does not own B tickets)', () => {
    expect(ticketA5Id).not.toBe(ticketBId);
    expect(projectAId).not.toBe(projectBId);
  });
});
