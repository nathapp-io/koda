import { Test, TestingModule } from '@nestjs/testing';
import { TicketsService } from './tickets.service';
import { AuditRecorder } from '../audit/audit-recorder.service';
import { TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { Prisma } from '../generated/prisma/client';
import { TICKET_REPOSITORY } from './domain/ticket.domain';
import { CreateTicketDto } from './dto/create-ticket.dto';
import { UpdateTicketDto } from './dto/update-ticket.dto';
import { NotFoundAppException, ForbiddenAppException, Page } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../common/exceptions/conflict-app.exception';
import type { KodaAgentRole } from '../auth/principal/koda-principal.types';
import { TicketEventService } from '../events/ticket-event.service';
import { OutboxService as NathappOutboxService } from '@nathapp/nestjs-outbox';
import { TicketTransitionsService } from './state-machine/ticket-transitions.service';
import { PermissionService } from '../permissions/permission.service';
import { TicketType, TicketStatus, Priority } from '../common/enums';

describe('TicketsService', () => {
  let service: TicketsService;

  const mockProject = {
    id: 'proj-123',
    slug: 'koda',
    key: 'KODA',
    gitRemoteUrl: 'https://github.com/nathapp-io/koda',
    autoIndexOnClose: true,
    deletedAt: null,
  };

  const mockUserPrincipal = {
    id: 'user-123',
    sub: 'user-123',
    actorType: 'user' as const,
    role: 'MEMBER' as const,
    email: 'user@example.com',
    blacklisted: false,
    revoked: false,
    authorities: [] as string[],
    name: 'Test User',
  };

  const mockAdminPrincipal = {
    id: 'user-123',
    sub: 'user-123',
    actorType: 'user' as const,
    role: 'ADMIN' as const,
    email: 'user@example.com',
    blacklisted: false,
    revoked: false,
    authorities: [] as string[],
    name: 'Test User',
  };

  const mockAgentPrincipal = {
    id: 'agent-123',
    sub: 'agent-123',
    actorType: 'agent' as const,
    slug: 'test-agent',
    status: 'ACTIVE' as const,
    capabilities: [] as string[],
    blacklisted: false,
    revoked: false,
    authorities: [] as string[],
    name: 'Test Agent',
  };

  const mockMemberPrincipal = {
    id: 'user-456',
    sub: 'user-456',
    actorType: 'user' as const,
    role: 'MEMBER' as const,
    email: 'user456@example.com',
    blacklisted: false,
    revoked: false,
    authorities: [] as string[],
    name: 'Test User 456',
  };

  const mockTicket = {
    id: 'ticket-123',
    projectId: 'proj-123',
    number: 1,
    type: 'BUG',
    title: 'Fix login bug',
    description: 'Users cannot login',
    status: 'CREATED',
    priority: 'HIGH',
    assignedToUserId: null,
    assignedToAgentId: null,
    createdByUserId: 'user-123',
    createdByAgentId: null,
    gitRefVersion: null,
    gitRefFile: null,
    gitRefLine: null,
    gitRefUrl: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    labels: [],
    links: [],
  };

  const mockTicketRepo = {
    findProjectBySlug: vi.fn(),
    findLastTicketInProject: vi.fn(),
    createTicket: vi.fn(),
    findTicketPage: vi.fn(),
    findTicketScoped: vi.fn(),
    findLatestStatusChangeActor: vi.fn(),
    updateTicket: vi.fn(),
    assignTicket: vi.fn(),
    softDeleteTicket: vi.fn(),
    findTicketByRefRaw: vi.fn(),
    findTicketRefs: vi.fn(),
    findUserById: vi.fn(),
    findAgentById: vi.fn(),
    isAgentOnProjectRoster: vi.fn(),
    lockProjectAgents: vi.fn(),
  };

  let inTx = false;
  const mockTxManager = {
    run: vi.fn(async <T>(fn: () => Promise<T>): Promise<T> => {
      inTx = true;
      try {
        return await fn();
      } finally {
        inTx = false;
      }
    }),
    getClient: vi.fn(),
    isInTransaction: vi.fn(() => inTx),
  };

  const mockTicketEventService = { create: vi.fn().mockResolvedValue({ id: 'evt-mock' }) };
  const mockOutbox = { record: vi.fn().mockResolvedValue(undefined) };
  const mockAudit = { record: vi.fn().mockResolvedValue(undefined) };

  const mockTransitionsService = {
    executeTransitionPublic: vi.fn(),
    assertTransitionAllowed: vi.fn(),
  };

  /**
   * Permissions P1 (US-004): the sixth constructor argument, where the CASL factory used to sit.
   * Permissions P1 (US-002): `effectiveKeys` decides whether a user assignee may hold the ticket —
   * the assignee's `project.read` in the project, not the assignee's `role` claim.
   */
  const mockPermissions = { can: vi.fn(), effectiveKeys: vi.fn() };
  /** Answers the key check as `PermissionService` does, from the keys the principal holds. */
  const holdKeys = (held: readonly string[]) =>
    mockPermissions.can.mockImplementation(async (_principal: unknown, key: string) => ({
      allowed: held.includes(key),
      reason: held.includes(key) ? 'granted' : 'not-granted',
    }));

  beforeEach(async () => {
    // Per-test implementations (mockResolvedValue etc.) must not leak across tests.
    Object.values(mockTicketRepo).forEach((m) => m.mockReset());
    Object.values(mockTransitionsService).forEach((m) => m.mockReset());
    mockTicketEventService.create.mockReset().mockResolvedValue({ id: 'evt-mock' });
    mockOutbox.record.mockReset().mockResolvedValue(undefined);
    mockPermissions.can.mockReset().mockResolvedValue({ allowed: false, reason: 'not-granted' });
    // Permissions P1 (US-002): an assignee holds `project.read` in the project unless a test says
    // otherwise, which is the eligibility the assign cases below are about.
    mockPermissions.effectiveKeys.mockReset().mockResolvedValue(new Set<string>(['project.read']));
    mockAudit.record.mockReset().mockResolvedValue(undefined);
    inTx = false;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TicketsService,
        { provide: TICKET_REPOSITORY, useValue: mockTicketRepo },
        { provide: TRANSACTION_MANAGER, useValue: mockTxManager },
        { provide: TicketEventService, useValue: mockTicketEventService },
        { provide: NathappOutboxService, useValue: mockOutbox },
        { provide: TicketTransitionsService, useValue: mockTransitionsService },
        { provide: PermissionService, useValue: mockPermissions },
        { provide: AuditRecorder, useValue: mockAudit },
      ],
    }).compile();

    service = module.get<TicketsService>(TicketsService);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each(['update', 'softDelete'] as const)('refuses %s before writing when the project disappears after ticket resolution', async (method) => {
    const lookup = vi.spyOn(service, 'findByRef').mockResolvedValueOnce(mockTicket as never);
    mockTicketRepo.findProjectBySlug.mockResolvedValueOnce(null);
    try {
      const action = method === 'update'
        ? service.update('koda', 'KODA-1', { title: 'changed' }, mockUserPrincipal)
        : service.softDelete('koda', 'KODA-1', mockUserPrincipal);
      await expect(action).rejects.toBeInstanceOf(NotFoundAppException);
      expect(mockTicketRepo.updateTicket).not.toHaveBeenCalled();
      expect(mockTicketRepo.softDeleteTicket).not.toHaveBeenCalled();
      expect(mockAudit.record).not.toHaveBeenCalled();
    } finally { lookup.mockRestore(); }
  });

  describe('create', () => {
    it('records once, only on the successful number-retry attempt and inside its transaction', async () => {
      const conflict = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002', clientVersion: 'test', meta: { target: ['projectId', 'number'] },
      });
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findLastTicketInProject.mockResolvedValue(null);
      mockTicketRepo.createTicket.mockRejectedValueOnce(conflict).mockResolvedValueOnce(mockTicket);
      let recordingInTransaction = false;
      mockAudit.record.mockImplementation(async () => { recordingInTransaction = mockTxManager.isInTransaction(); });

      await service.create('koda', { type: 'BUG', title: 'Retry me' }, mockUserPrincipal);

      expect(mockTicketRepo.createTicket).toHaveBeenCalledTimes(2);
      expect(mockAudit.record).toHaveBeenCalledTimes(1);
      expect(mockAudit.record).toHaveBeenCalledWith(expect.objectContaining({ key: 'ticket.create' }));
      expect(recordingInTransaction).toBe(true);
    });

    it('records the created ticket after the successful ticket event', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findLastTicketInProject.mockResolvedValue(null);
      mockTicketRepo.createTicket.mockResolvedValue(mockTicket);

      await service.create('koda', { type: 'BUG', title: 'Fix login bug' }, mockUserPrincipal);

      expect(mockAudit.record).toHaveBeenCalledWith({
        key: 'ticket.create', resourceType: 'ticket', resourceId: mockTicket.id,
        projectId: mockProject.id, summary: 'created KODA-1',
      });
    });

    it('should create a new ticket with auto-incremented number', async () => {
      const createDto: CreateTicketDto = {
        type: 'BUG',
        title: 'Fix login bug',
        description: 'Users cannot login',
        priority: 'HIGH',
      };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findLastTicketInProject.mockResolvedValue(null);
      mockTicketRepo.createTicket.mockResolvedValue(mockTicket);

      const result = await service.create('koda', createDto, mockUserPrincipal);

      // service adds ref: `${project.key}-${ticket.number}` to the response
      expect(result).toEqual({ ...mockTicket, ref: 'KODA-1', assignee: null });
      expect(result.number).toBe(1);
      expect(mockTxManager.run).toHaveBeenCalled();
    });

    it('should increment ticket number sequentially', async () => {
      const createDto: CreateTicketDto = {
        type: 'ENHANCEMENT',
        title: 'Add dark mode',
        description: 'Implement dark mode toggle',
        priority: 'MEDIUM',
      };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);

      const ticket1 = { ...mockTicket, number: 1 };
      const ticket2 = { ...mockTicket, number: 2, title: 'Add dark mode', id: 'ticket-124' };

      // First create: no previous tickets
      mockTicketRepo.findLastTicketInProject.mockResolvedValueOnce(null);
      mockTicketRepo.createTicket.mockResolvedValueOnce(ticket1);
      const result1 = await service.create('koda', createDto, mockUserPrincipal);
      expect(result1.number).toBe(1);

      // Second create: last ticket has number 1
      mockTicketRepo.findLastTicketInProject.mockResolvedValueOnce(ticket1);
      mockTicketRepo.createTicket.mockResolvedValueOnce(ticket2);
      const result2 = await service.create('koda', createDto, mockUserPrincipal);
      expect(result2.number).toBe(2);
    });

    it('should not create duplicate ticket numbers on concurrent creates', async () => {
      const createDto: CreateTicketDto = {
        type: 'BUG',
        title: 'Concurrent test',
        priority: 'MEDIUM',
      };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);

      const ticket1 = { ...mockTicket, number: 1 };
      const ticket2 = { ...mockTicket, number: 2, id: 'ticket-124' };

      // Simulate concurrent creates: each sees no prior ticket, but txManager ensures isolation
      mockTicketRepo.findLastTicketInProject
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(ticket1);
      mockTicketRepo.createTicket
        .mockResolvedValueOnce(ticket1)
        .mockResolvedValueOnce(ticket2);

      const [result1, result2] = await Promise.all([
        service.create('koda', createDto, mockUserPrincipal),
        service.create('koda', createDto, mockUserPrincipal),
      ]);

      // Numbers should be different and sequential
      expect(result1.number).not.toEqual(result2.number);
      expect(Math.abs(result1.number - result2.number)).toBe(1);
    });

    it('retries ticket creation on a concurrent-number conflict (M6)', async () => {
      const conflict = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['projectId', 'number'] },
      });
      // Only the first run() attempt hits the conflict; the retry falls through
      // to the default in-transaction implementation above.
      mockTxManager.run.mockImplementationOnce(() => Promise.reject(conflict));
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.createTicket.mockResolvedValue(mockTicket);

      await service.create('koda', { type: 'TASK', title: 'x' } as CreateTicketDto, mockUserPrincipal);

      expect(mockTxManager.run).toHaveBeenCalledTimes(2);
    });

    it('should return 404 if project not found', async () => {
      const createDto: CreateTicketDto = {
        type: 'BUG',
        title: 'Test',
        priority: 'MEDIUM',
      };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(null);

      await expect(service.create('nonexistent', createDto, mockUserPrincipal)).rejects.toThrow();
    });

    it('should assign ticket to current user when createdByUserId is provided', async () => {
      const createDto: CreateTicketDto = {
        type: 'BUG',
        title: 'Fix bug',
        priority: 'HIGH',
      };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findLastTicketInProject.mockResolvedValue(null);
      mockTicketRepo.createTicket.mockResolvedValue({
        ...mockTicket,
        createdByUserId: 'user-123',
      });

      const result = await service.create('koda', createDto, mockUserPrincipal);

      expect(result.createdByUserId).toBe('user-123');
    });

    it('should assign ticket to current agent when createdByAgentId is provided', async () => {
      const createDto: CreateTicketDto = {
        type: 'BUG',
        title: 'Fix bug',
        priority: 'HIGH',
      };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findLastTicketInProject.mockResolvedValue(null);
      mockTicketRepo.createTicket.mockResolvedValue({
        ...mockTicket,
        createdByAgentId: 'agent-123',
        createdByUserId: null,
      });

      const result = await service.create('koda', createDto, mockAgentPrincipal);

      expect(result.createdByAgentId).toBe('agent-123');
    });

    it('should validate required fields', async () => {
      const invalidDtos = [
        { description: 'Missing type' },
        { type: 'BUG' }, // Missing title
      ];

      for (const invalidDto of invalidDtos) {
        mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);

        await expect(
          service.create('koda', invalidDto as CreateTicketDto, mockUserPrincipal)
        ).rejects.toThrow();
      }
    });

    it('should allow empty description', async () => {
      const createDto: CreateTicketDto = {
        type: 'BUG',
        title: 'Test',
        description: '',
      };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findLastTicketInProject.mockResolvedValue(null);
      const expectedTicket = {
        ...mockTicket,
        description: null,
      };
      mockTicketRepo.createTicket.mockResolvedValue(expectedTicket);

      const result = await service.create('koda', createDto, mockUserPrincipal);

      expect(result.description).toBeNull();
    });

    it('should set default values for optional fields', async () => {
      const createDto: CreateTicketDto = {
        type: 'BUG',
        title: 'Fix bug',
      };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findLastTicketInProject.mockResolvedValue(null);
      const expectedTicket = {
        ...mockTicket,
        status: 'CREATED',
        priority: 'MEDIUM', // default
      };
      mockTicketRepo.createTicket.mockResolvedValue(expectedTicket);

      const result = await service.create('koda', createDto, mockUserPrincipal);

      expect(result.status).toBe('CREATED');
      expect(result.priority).toBe('MEDIUM');
    });
  });

  describe('findAll', () => {
    const page1 = { current: 1, size: 20 };

    it('returns a page of response DTOs with refs and gitRefUrl', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketPage.mockResolvedValue(new Page(page1, 1, [mockTicket]));

      const result = await service.findAll('koda', {}, page1);

      expect(result.total).toBe(1);
      expect(result.current).toBe(1);
      expect(result.size).toBe(20);
      expect(result.hasNext).toBe(false);
      expect(result.records).toEqual([expect.objectContaining({ ref: 'KODA-1' })]);
      expect(result.records[0]).toHaveProperty('gitRefUrl');
    });

    it('maps filters to the repository and passes the page through', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketPage.mockResolvedValue(new Page({ current: 2, size: 5 }, 0, []));

      await service.findAll(
        'koda',
        { status: 'IN_PROGRESS', type: 'BUG', priority: 'HIGH', assignedTo: 'user-1', unassigned: false },
        { current: 2, size: 5 },
      );

      expect(mockTicketRepo.findTicketPage).toHaveBeenCalledWith(
        {
          projectId: mockProject.id,
          status: 'IN_PROGRESS',
          type: 'BUG',
          priority: 'HIGH',
          assignedToUserId: 'user-1',
          unassigned: false,
        },
        { current: 2, size: 5 },
      );
    });

    it('throws NotFound for a missing or soft-deleted project', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue({ ...mockProject, deletedAt: new Date() });
      await expect(service.findAll('koda', {}, page1)).rejects.toThrow(NotFoundAppException);
      expect(mockTicketRepo.findTicketPage).not.toHaveBeenCalled();
    });
  });

  describe('findByRef', () => {
    it('should resolve ticket by KODA-42 format (projectKey-number)', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);

      const result = await service.findByRef('koda', 'KODA-1');

      expect(result).toEqual({ ...mockTicket, ref: 'KODA-1', links: [], assignee: null });
      expect(mockTicketRepo.findTicketScoped).toHaveBeenCalledWith(
        mockProject.id,
        'KODA',
        'KODA-1',
      );
    });

    it('should resolve ticket by CUID', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);

      const result = await service.findByRef('koda', 'ticket-123');

      expect(result).toEqual({ ...mockTicket, ref: 'KODA-1', links: [], assignee: null });
      expect(mockTicketRepo.findTicketScoped).toHaveBeenCalledWith(
        mockProject.id,
        'KODA',
        'ticket-123',
      );
    });

    it('should handle KODA-42 pattern case-insensitively', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(null);

      // Lowercase 'koda-1' does not match the uppercase pattern, treated as CUID
      await expect(service.findByRef('koda', 'koda-1')).rejects.toThrow();
      expect(mockTicketRepo.findTicketScoped).toHaveBeenCalled();
    });

    it('should throw when ticket not found', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(null);

      await expect(service.findByRef('koda', 'KODA-999')).rejects.toThrow();
    });

    it('should throw for soft-deleted ticket', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue({
        ...mockTicket,
        deletedAt: new Date(),
      });

      await expect(service.findByRef('koda', 'KODA-1')).rejects.toThrow();
    });

    it('should validate KODA-42 format', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(null);

      const invalidRefs = ['invalid', '123', 'KODA-abc', 'KODA--1'];

      for (const ref of invalidRefs) {
        // Invalid refs result in a not-found lookup, which throws AppException
        await expect(service.findByRef('koda', ref)).rejects.toThrow();
      }
    });
  });

  describe('selfFixApprovalFloor', () => {
    const verifyFixTicket = { ...mockTicket, status: TicketStatus.VERIFY_FIX };
    const agent = { ...mockAgentPrincipal, id: 'agent-1', sub: 'agent-1' };
    const user = { ...mockUserPrincipal, id: 'u-1', sub: 'u-1' };

    const loadVerifyFixTicket = () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(verifyFixTicket);
    };

    it('returns agent floor for the current agent as latest VERIFY_FIX actor', async () => {
      loadVerifyFixTicket();
      mockTicketRepo.findLatestStatusChangeActor.mockResolvedValue({ type: 'AGENT', id: 'agent-1' });

      await expect(service.selfFixApprovalFloor('alpha', 'AL-1', agent)).resolves.toBe('agent');
    });

    it('reads the latest VERIFY_FIX actor once using the ticket id and status', async () => {
      loadVerifyFixTicket();
      mockTicketRepo.findLatestStatusChangeActor.mockResolvedValue({ type: 'AGENT', id: 'agent-1' });

      await service.selfFixApprovalFloor('alpha', 'AL-1', agent);

      expect(mockTicketRepo.findLatestStatusChangeActor).toHaveBeenCalledTimes(1);
      expect(mockTicketRepo.findLatestStatusChangeActor).toHaveBeenCalledWith('ticket-123', TicketStatus.VERIFY_FIX);
    });

    it('returns undefined when the latest agent actor is a different agent', async () => {
      loadVerifyFixTicket();
      mockTicketRepo.findLatestStatusChangeActor.mockResolvedValue({ type: 'AGENT', id: 'agent-2' });

      await expect(service.selfFixApprovalFloor('alpha', 'AL-1', agent)).resolves.toBeUndefined();
    });

    it('does not match actor ids across principal kinds', async () => {
      loadVerifyFixTicket();
      mockTicketRepo.findLatestStatusChangeActor.mockResolvedValue({ type: 'USER', id: 'agent-1' });

      await expect(service.selfFixApprovalFloor('alpha', 'AL-1', agent)).resolves.toBeUndefined();
    });

    it('returns agent floor for the matching user actor', async () => {
      loadVerifyFixTicket();
      mockTicketRepo.findLatestStatusChangeActor.mockResolvedValue({ type: 'USER', id: 'u-1' });

      await expect(service.selfFixApprovalFloor('alpha', 'AL-1', user)).resolves.toBe('agent');
    });

    it('returns undefined when there is no latest actor', async () => {
      loadVerifyFixTicket();
      mockTicketRepo.findLatestStatusChangeActor.mockResolvedValue(null);

      await expect(service.selfFixApprovalFloor('alpha', 'AL-1', agent)).resolves.toBeUndefined();
    });

    it('returns undefined for a ticket outside VERIFY_FIX', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue({ ...mockTicket, status: TicketStatus.IN_PROGRESS });

      await expect(service.selfFixApprovalFloor('alpha', 'AL-1', agent)).resolves.toBeUndefined();
    });

    it('does not read activity for a ticket outside VERIFY_FIX', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue({ ...mockTicket, status: TicketStatus.IN_PROGRESS });

      await service.selfFixApprovalFloor('alpha', 'AL-1', agent);

      expect(mockTicketRepo.findLatestStatusChangeActor).not.toHaveBeenCalled();
    });

    it('preserves findByRef not-found behavior', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(null);

      await expect(service.selfFixApprovalFloor('alpha', 'AL-1', agent)).rejects.toThrow(NotFoundAppException);
      expect(mockTicketRepo.findLatestStatusChangeActor).not.toHaveBeenCalled();
    });
  });

  describe('findByRefWithActions (M25)', () => {
    // Permissions P1 (US-004): the actions come from the caller's keys (`TICKET_ACTION_KEYS` through
    // PermissionService.can), not from the legacy CASL ability, so the double answers per key.
    const TRANSITION_KEYS = [
      'ticket.transition.verify',
      'ticket.transition.start',
      'ticket.transition.fix',
      'ticket.transition.verify-fix.approve',
      'ticket.transition.verify-fix.return',
      'ticket.transition.reject',
      'ticket.transition.stop',
    ];
    const DEVELOPER_KEYS = [...TRANSITION_KEYS, 'ticket.transition.close'];
    const REVIEWER_KEYS = [
      'ticket.transition.verify-fix.approve',
      'ticket.transition.verify-fix.return',
      'ticket.transition.close',
    ];

    const detail = (status: string) => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue({ ...mockTicket, status });
    };

    it.each([
      ['a developer key holder', DEVELOPER_KEYS, ['verify', 'start', 'reject', 'close']],
      ['a reviewer key holder', REVIEWER_KEYS, ['close']],
      ['a keyless viewer', [], []],
    ])('%s on a CREATED ticket -> %j', async (_label, held, expected) => {
      detail('CREATED');
      holdKeys(held);

      const res = await service.findByRefWithActions('koda', 'KODA-1', mockUserPrincipal);

      expect(res.allowedActions).toEqual(expected);
      expect(res.ref).toBe('KODA-1');
    });

    it('asks PermissionService for each action key in the ticket\'s project', async () => {
      detail('CREATED');
      holdKeys(DEVELOPER_KEYS);

      await service.findByRefWithActions('koda', 'KODA-1', mockUserPrincipal);

      expect(mockPermissions.can).toHaveBeenCalledWith(
        mockUserPrincipal, 'ticket.transition.verify', { projectId: 'proj-123' },
      );
      // One call per key of `TICKET_ACTION_KEYS`: seven actions, and verify-fix names two outcomes.
      expect(mockPermissions.can).toHaveBeenCalledTimes(8);
    });

    it('a reviewer on a VERIFY_FIX ticket is offered the fix review and close', async () => {
      detail('VERIFY_FIX');
      holdKeys(REVIEWER_KEYS);

      const res = await service.findByRefWithActions('koda', 'KODA-1', mockUserPrincipal);

      expect(res.allowedActions).toEqual(['verify-fix', 'close']);
    });

    it('a developer on an IN_PROGRESS ticket is offered the fix, stop and close', async () => {
      detail('IN_PROGRESS');
      holdKeys(DEVELOPER_KEYS);

      const res = await service.findByRefWithActions('koda', 'KODA-1', mockUserPrincipal);

      expect(res.allowedActions).toEqual(['fix', 'stop', 'close']);
    });

    it('an action whose keys the caller does not hold is never offered, whatever the status', async () => {
      detail('IN_PROGRESS');
      holdKeys(['ticket.transition.close']);

      const res = await service.findByRefWithActions('koda', 'KODA-1', mockUserPrincipal);

      expect(res.allowedActions).toEqual(['close']);
    });

    it('an agent gets its actions from its keys, with no project role involved', async () => {
      detail('VERIFY_FIX');
      holdKeys(REVIEWER_KEYS);

      const res = await service.findByRefWithActions('koda', 'KODA-1', mockAgentPrincipal);

      expect(res.allowedActions).toEqual(['verify-fix', 'close']);
    });
  });

  describe('update', () => {
    it('US-001 AC-3/4/5: persists type and records its audit summary and event data', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.updateTicket.mockImplementation(async (_id, data) => ({ ...mockTicket, ...data }));

      await service.update('koda', 'KODA-1', { type: TicketType.TASK }, mockUserPrincipal);

      expect(mockTicketRepo.updateTicket).toHaveBeenCalledWith(mockTicket.id, { type: TicketType.TASK });
      expect(mockAudit.record).toHaveBeenCalledWith(expect.objectContaining({ key: 'ticket.update', summary: 'fields: type' }));
      expect(mockTicketEventService.create).toHaveBeenCalledWith(expect.objectContaining({
        action: 'TICKET_UPDATED', data: { type: TicketType.TASK },
      }));
    });

    it('US-001 AC-9: title-only update keeps the exact existing update data shape', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.updateTicket.mockResolvedValue({ ...mockTicket, title: 'Renamed' });

      await service.update('koda', 'KODA-1', { title: 'Renamed' }, mockUserPrincipal);

      expect(mockTicketRepo.updateTicket).toHaveBeenCalledTimes(1);
      expect(mockTicketRepo.updateTicket).toHaveBeenCalledWith(mockTicket.id, { title: 'Renamed' });
    });

    it('US-001 AC-6: carries type through the status transition field patch', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.updateTicket.mockResolvedValue({ ...mockTicket, type: TicketType.QUESTION });
      mockTransitionsService.executeTransitionPublic.mockImplementation(
        async (_slug: string, _ref: string, _status: string, _principal: unknown, fields?: (context: { ticketId: string; projectId: string; previous: unknown }) => Promise<unknown>) => {
          const ticket = await fields?.({ ticketId: mockTicket.id, projectId: mockProject.id, previous: mockTicket });
          return { ticket: ticket ?? mockTicket };
        },
      );

      await service.update('koda', 'KODA-1', { status: TicketStatus.IN_PROGRESS, type: TicketType.QUESTION }, mockUserPrincipal);

      expect(mockTicketRepo.updateTicket).toHaveBeenCalledWith(mockTicket.id, { type: TicketType.QUESTION });
      expect(mockTicketEventService.create).toHaveBeenCalledWith(expect.objectContaining({
        action: 'TICKET_UPDATED', data: { type: TicketType.QUESTION },
      }));
    });

    it('should update ticket by ref', async () => {
      const updateDto: UpdateTicketDto = {
        title: 'Updated title',
        priority: 'CRITICAL',
      };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.updateTicket.mockResolvedValue({
        ...mockTicket,
        ...updateDto,
      });

      const result = await service.update('koda', 'KODA-1', updateDto, mockUserPrincipal);

      expect(result.title).toBe('Updated title');
      expect(result.priority).toBe('CRITICAL');
    });

    it('should not update immutable fields', async () => {
      const updateDto: UpdateTicketDto = {
        number: 999, // Should be ignored
        projectId: 'other-project', // Should be ignored
      } as UpdateTicketDto;

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.updateTicket.mockResolvedValue(mockTicket);

      const result = await service.update('koda', 'KODA-1', updateDto, mockUserPrincipal);

      expect(result.number).toBe(1); // Original number
      expect(result.projectId).toBe('proj-123'); // Original projectId
    });

    it('should return 404 if ticket not found', async () => {
      const updateDto: UpdateTicketDto = {
        title: 'Updated title',
      };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(null);

      await expect(
        service.update('koda', 'KODA-999', updateDto, mockUserPrincipal)
      ).rejects.toThrow();
    });

    it('should allow partial updates', async () => {
      const updateDto: UpdateTicketDto = {
        title: 'Only update title',
      };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.updateTicket.mockResolvedValue({
        ...mockTicket,
        title: 'Only update title',
      });

      const result = await service.update('koda', 'KODA-1', updateDto, mockUserPrincipal);

      expect(result.title).toBe('Only update title');
      expect(result.description).toBe(mockTicket.description); // Unchanged
    });

    // M2: PATCH with status must go through the transition state machine
    // (permission + activity + webhook) instead of a direct write.
    it('M2: PATCH with status delegates to transitions service', async () => {
      const updateDto: UpdateTicketDto = { status: TicketStatus.IN_PROGRESS };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTransitionsService.executeTransitionPublic.mockResolvedValue({
        ticket: { ...mockTicket, status: TicketStatus.IN_PROGRESS },
      });

      const result = await service.update('koda', 'KODA-1', updateDto, mockUserPrincipal);

      expect(mockTransitionsService.executeTransitionPublic).toHaveBeenCalledWith(
        'koda',
        'KODA-1',
        TicketStatus.IN_PROGRESS,
        mockUserPrincipal,
        undefined,
      );
      expect(mockTransitionsService.executeTransitionPublic.mock.calls[0]).toHaveLength(5);
      expect(result.status).toBe(TicketStatus.IN_PROGRESS);
      // Permissions P1 (US-003): the edge key of the requested status is checked first.
      expect(mockTransitionsService.assertTransitionAllowed).toHaveBeenCalledWith(
        'koda',
        'KODA-1',
        TicketStatus.IN_PROGRESS,
        mockUserPrincipal,
      );
      // No direct status write through the repo
      expect(mockTicketRepo.updateTicket).not.toHaveBeenCalled();
    });

    it('US-002 AC-3: forwards a supplied gated edge key to the transition', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTransitionsService.executeTransitionPublic.mockResolvedValue({
        ticket: { ...mockTicket, status: TicketStatus.IN_PROGRESS },
      });
      const options = { gatedEdgeKey: 'ticket.transition.start' };

      await service.update('koda', 'KODA-1', { status: TicketStatus.IN_PROGRESS }, mockUserPrincipal, options);

      expect(mockTransitionsService.executeTransitionPublic.mock.calls[0]).toHaveLength(6);
      expect(mockTransitionsService.executeTransitionPublic).toHaveBeenCalledWith(
        'koda', 'KODA-1', TicketStatus.IN_PROGRESS, mockUserPrincipal, undefined, options,
      );
    });

    it('US-002 AC-11: live pre-check refusal prevents transition and field writes', async () => {
      const liveTicket = { ...mockTicket, status: TicketStatus.VERIFY_FIX };
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(liveTicket);
      mockTransitionsService.assertTransitionAllowed.mockRejectedValue(new ForbiddenAppException({}, 'permissions'));

      await expect(service.update(
        'koda', 'KODA-1', { title: 'must not write', status: TicketStatus.IN_PROGRESS }, mockUserPrincipal,
        { gatedEdgeKey: 'ticket.transition.start' },
      )).rejects.toBeInstanceOf(ForbiddenAppException);
      expect(mockTransitionsService.executeTransitionPublic).not.toHaveBeenCalled();
      expect(mockTicketRepo.updateTicket).not.toHaveBeenCalled();
    });

    it('M2: PATCH without status does not call transitions', async () => {
      const updateDto: UpdateTicketDto = { title: 'x' };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.updateTicket.mockResolvedValue({ ...mockTicket, title: 'x' });

      await service.update('koda', 'KODA-1', updateDto, mockUserPrincipal);

      expect(mockTransitionsService.executeTransitionPublic).not.toHaveBeenCalled();
      expect(mockTransitionsService.assertTransitionAllowed).not.toHaveBeenCalled();
      expect(mockTicketRepo.updateTicket).toHaveBeenCalledWith(mockTicket.id, { title: 'x' });
    });

    it('M2/B3: PATCH with status and other fields hands the field write to the transition, not a separate write', async () => {
      const updateDto: UpdateTicketDto = {
        title: 'Renamed before transition',
        status: TicketStatus.IN_PROGRESS,
      };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.updateTicket.mockResolvedValue({
        ...mockTicket,
        title: 'Renamed before transition',
        status: TicketStatus.IN_PROGRESS,
      });
      let patch: ((context: { ticketId: string; projectId: string; previous: unknown }) => Promise<unknown>) | undefined;
      mockTransitionsService.executeTransitionPublic.mockImplementation(
        async (_slug: string, _ref: string, _status: string, _principal: unknown, fields?: typeof patch) => {
          patch = fields;
          const ticket = await fields?.({
            ticketId: mockTicket.id,
            projectId: mockProject.id,
            previous: mockTicket,
          });
          return { ticket: ticket ?? { ...mockTicket, status: TicketStatus.IN_PROGRESS } };
        },
      );

      const result = await service.update('koda', 'KODA-1', updateDto, mockUserPrincipal);

      // The edge check runs before the transition, which is where the field write now happens.
      expect(mockTransitionsService.executeTransitionPublic).toHaveBeenCalledWith(
        'koda',
        'KODA-1',
        TicketStatus.IN_PROGRESS,
        mockUserPrincipal,
        expect.any(Function),
      );
      expect(mockTransitionsService.assertTransitionAllowed.mock.invocationCallOrder[0]).toBeLessThan(
        mockTransitionsService.executeTransitionPublic.mock.invocationCallOrder[0],
      );
      // The patch the transition applies writes the field and records the mention-diff event.
      expect(patch).toBeTypeOf('function');
      expect(mockTicketRepo.updateTicket).toHaveBeenCalledWith(mockTicket.id, {
        title: 'Renamed before transition',
      });
      expect(mockTicketEventService.create).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'TICKET_UPDATED', data: { title: 'Renamed before transition' } }),
      );
      expect(result.status).toBe(TicketStatus.IN_PROGRESS);
      expect(result.title).toBe('Renamed before transition');
    });

    it('M2/B3: a transition that refuses or loses the race never runs the field write', async () => {
      const updateDto: UpdateTicketDto = {
        title: 'Should never be written',
        status: TicketStatus.IN_PROGRESS,
      };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      // The transitions service checks the edge on the ticket's live status and throws: the patch it was
      // handed is never called, so no field is written even though the pre-check passed.
      mockTransitionsService.executeTransitionPublic.mockRejectedValue(
        new ForbiddenAppException({}, 'permissions'),
      );

      await expect(
        service.update('koda', 'KODA-1', updateDto, mockUserPrincipal),
      ).rejects.toThrow(ForbiddenAppException);

      expect(mockTransitionsService.executeTransitionPublic).toHaveBeenCalledWith(
        'koda',
        'KODA-1',
        TicketStatus.IN_PROGRESS,
        mockUserPrincipal,
        expect.any(Function),
      );
      expect(mockTicketRepo.updateTicket).not.toHaveBeenCalled();
      expect(mockTicketEventService.create).not.toHaveBeenCalled();
    });

    // Final-review Finding B: a caller with UPDATE but not the edge key must be
    // rejected 403 BEFORE any field write, so the PATCH is all-or-nothing.
    it('M2/Final-review: PATCH {status, title} with UPDATE-but-no-edge-key → 403 and title NOT written', async () => {
      const updateDto: UpdateTicketDto = {
        title: 'Should never be written',
        status: TicketStatus.IN_PROGRESS,
      };

      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.updateTicket.mockResolvedValue({ ...mockTicket, title: 'Should never be written' });
      mockTransitionsService.assertTransitionAllowed.mockRejectedValue(
        new ForbiddenAppException({}, 'permissions'),
      );

      await expect(
        service.update('koda', 'KODA-1', updateDto, mockUserPrincipal),
      ).rejects.toThrow(ForbiddenAppException);

      // The edge check ran before anything else, for the requested status
      expect(mockTransitionsService.assertTransitionAllowed).toHaveBeenCalledWith(
        'koda',
        'KODA-1',
        TicketStatus.IN_PROGRESS,
        mockUserPrincipal,
      );
      // The partial field write must not have happened
      expect(mockTicketRepo.updateTicket).not.toHaveBeenCalled();
      expect(mockTransitionsService.executeTransitionPublic).not.toHaveBeenCalled();
    });
  });

  describe('softDelete', () => {
    it('publishes nothing when a concurrent deletion won the write', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.softDeleteTicket.mockResolvedValue(null);
      await expect(service.softDelete('koda', 'KODA-1', mockAdminPrincipal)).rejects.toBeInstanceOf(NotFoundAppException);
      expect(mockTicketEventService.create).not.toHaveBeenCalled();
      expect(mockOutbox.record).not.toHaveBeenCalled();
      expect(mockAudit.record).not.toHaveBeenCalled();
    });

    it('should set deletedAt to current timestamp', async () => {
      const now = new Date();
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.softDeleteTicket.mockResolvedValue({
        ...mockTicket,
        deletedAt: now,
      });

      const result = await service.softDelete('koda', 'KODA-1', mockAdminPrincipal);

      expect(result.deletedAt).not.toBeNull();
      expect(mockTicketRepo.softDeleteTicket).toHaveBeenCalledWith(mockTicket.id);
    });

    it('should not hard delete the ticket', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.softDeleteTicket.mockResolvedValue({
        ...mockTicket,
        deletedAt: new Date(),
      });

      const result = await service.softDelete('koda', 'KODA-1', mockAdminPrincipal);

      expect(result.id).toBe(mockTicket.id); // ID still exists
      expect(result).toBeDefined();
    });

    it('should allow non-ADMIN user (authorization at controller level)', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.softDeleteTicket.mockResolvedValue({ ...mockTicket, deletedAt: new Date() });

      const result = await service.softDelete('koda', 'KODA-1', mockMemberPrincipal);
      expect(result).toBeDefined();
    });

    it('should return 404 if ticket not found', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(null);

      await expect(
        service.softDelete('koda', 'KODA-999', mockAdminPrincipal)
      ).rejects.toThrow();
    });
  });

  describe('event emission', () => {
    const fakeProject = {
      id: 'proj-1',
      key: 'TST',
      slug: 'test-project',
      deletedAt: null,
      gitRemoteUrl: null,
      autoIndexOnClose: false,
    };

    const fakeTicket = {
      id: 'ticket-1',
      number: 1,
      type: TicketType.TASK,
      title: 'Hello',
      description: null,
      status: TicketStatus.CREATED,
      priority: Priority.MEDIUM,
      createdByUserId: 'user-1',
      createdByAgentId: null,
      deletedAt: null,
      gitRefVersion: null,
      gitRefFile: null,
      gitRefLine: null,
      assignedToUserId: null,
      assignedToAgentId: null,
      projectId: 'proj-1',
      labels: [],
      links: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const fakeUserPrincipal = {
      id: 'user-1',
      sub: 'user-1',
      actorType: 'user' as const,
      role: 'DEVELOPER' as const,
      email: 'a@b.com',
      blacklisted: false,
      revoked: false,
      authorities: [] as string[],
      name: 'Test User',
    };

    beforeEach(() => {
      // The outbox envelope echoes the stored event's action/timestamp, so the
      // mocked TicketEvent carries them from the create() input.
      mockTicketEventService.create.mockImplementation(async (input: { action: string }) => ({
        id: 'evt-1',
        action: input.action,
        timestamp: new Date('2026-01-01T00:00:00Z'),
      }));
      mockOutbox.record.mockResolvedValue(undefined);
    });

    it('emits TicketEvent after create', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(fakeProject);
      mockTicketRepo.findLastTicketInProject.mockResolvedValue(null);
      mockTicketRepo.createTicket.mockResolvedValue(fakeTicket);

      await service.create('test-project', { type: TicketType.TASK, title: 'Hello' }, fakeUserPrincipal as any);

      expect(mockTicketEventService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          ticketId: 'ticket-1',
          projectId: 'proj-1',
          action: 'TICKET_CREATED',
          actorId: 'user-1',
          actorType: 'user',
          source: 'internal',
        }),
      );
      expect(mockOutbox.record).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'ticket_event',
          payload: expect.objectContaining({ action: 'TICKET_CREATED', ticketId: 'ticket-1', projectId: 'proj-1' }),
          metadata: { projectId: 'proj-1', eventId: 'evt-1' },
        }),
      );
    });

    it('fails create() when event emission throws (no silent drop)', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(fakeProject);
      mockTicketRepo.findLastTicketInProject.mockResolvedValue(null);
      mockTicketRepo.createTicket.mockResolvedValue(fakeTicket);
      mockTicketEventService.create.mockRejectedValue(new Error('event store down'));

      await expect(
        service.create('test-project', { type: TicketType.TASK, title: 'Hello' }, fakeUserPrincipal as any),
      ).rejects.toThrow('event store down');
    });

    it('emits TicketEvent after update', async () => {
      const updatedTicket = { ...fakeTicket, title: 'Updated' };
      mockTicketRepo.findProjectBySlug.mockResolvedValue(fakeProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(fakeTicket);
      mockTicketRepo.updateTicket.mockResolvedValue(updatedTicket);

      await service.update('test-project', 'TST-1', { title: 'Updated' }, fakeUserPrincipal as any);

      expect(mockTicketEventService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          ticketId: fakeTicket.id,
          projectId: fakeProject.id,
          action: 'TICKET_UPDATED',
          actorId: fakeUserPrincipal.id,
          actorType: 'user',
          source: 'internal',
        }),
      );
      expect(mockOutbox.record).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'ticket_event',
          payload: expect.objectContaining({ action: 'TICKET_UPDATED', ticketId: fakeTicket.id, projectId: fakeProject.id }),
          metadata: { projectId: fakeProject.id, eventId: 'evt-1' },
        }),
      );
    });

    it('H13: ticket outbox payload carries the full event envelope', async () => {
      mockTicketEventService.create.mockResolvedValue({
        id: 'evt-1',
        ticketId: 't1',
        projectId: 'p1',
        action: 'status_changed',
        actorId: 'user-1',
        actorType: 'user',
        source: 'internal',
        data: '{}',
        timestamp: new Date('2026-01-01T00:00:00Z'),
      });

      await service['recordTicketEvent']('t1', 'p1', 'status_changed', fakeUserPrincipal as never, {
        newStatus: 'IN_PROGRESS',
      });

      expect(mockOutbox.record).toHaveBeenCalledTimes(1);
      const call = mockOutbox.record.mock.calls[0][0];
      expect(call).toEqual({
        type: 'ticket_event',
        payload: {
          id: 'evt-1',
          type: 'ticket_event',
          action: 'status_changed',
          timestamp: '2026-01-01T00:00:00.000Z',
          ticketId: 't1',
          projectId: 'p1',
          actorId: 'user-1',
          actorType: 'user',
          data: { newStatus: 'IN_PROGRESS' },
        },
        metadata: { projectId: 'p1', eventId: 'evt-1' },
      });
    });

    it('S4a §2.2: a description change records the previous description', async () => {
      const before = { ...fakeTicket, description: 'old body' };
      mockTicketRepo.findProjectBySlug.mockResolvedValue(fakeProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(before);
      mockTicketRepo.updateTicket.mockResolvedValue({ ...before, description: 'new body' });

      await service.update('test-project', 'TST-1', { description: 'new body' }, fakeUserPrincipal as any);

      expect(mockTicketEventService.create).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'TICKET_UPDATED', data: { description: 'new body', previousDescription: 'old body' } }),
      );
      expect(mockOutbox.record).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ data: { description: 'new body', previousDescription: 'old body' } }),
        }),
      );
      // The ticket row itself never receives the extra field.
      expect(mockTicketRepo.updateTicket).toHaveBeenCalledWith(before.id, { description: 'new body' });
    });

    it('S4a §2.2: a first description records previousDescription null', async () => {
      const before = { ...fakeTicket, description: null };
      mockTicketRepo.findProjectBySlug.mockResolvedValue(fakeProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(before);
      mockTicketRepo.updateTicket.mockResolvedValue({ ...before, description: 'first' });

      await service.update('test-project', 'TST-1', { description: 'first' }, fakeUserPrincipal as any);

      expect(mockTicketEventService.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: { description: 'first', previousDescription: null } }),
      );
    });

    it('S4a §2.2: an update without description adds no previousDescription', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(fakeProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(fakeTicket);
      mockTicketRepo.updateTicket.mockResolvedValue({ ...fakeTicket, title: 'Renamed' });

      await service.update('test-project', 'TST-1', { title: 'Renamed' }, fakeUserPrincipal as any);

      expect(mockTicketEventService.create).toHaveBeenCalledWith(expect.objectContaining({ data: { title: 'Renamed' } }));
    });

    it('emits TicketEvent after softDelete', async () => {
      const deletedTicket = { ...fakeTicket, deletedAt: new Date() };
      mockTicketRepo.findProjectBySlug.mockResolvedValue(fakeProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(fakeTicket);
      mockTicketRepo.softDeleteTicket.mockResolvedValue(deletedTicket);

      await service.softDelete('test-project', 'TST-1', fakeUserPrincipal as any);

      expect(mockTicketEventService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          ticketId: fakeTicket.id,
          projectId: fakeProject.id,
          action: 'TICKET_DELETED',
          actorId: fakeUserPrincipal.id,
          actorType: 'user',
          source: 'internal',
        }),
      );
      expect(mockOutbox.record).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'ticket_event',
          payload: expect.objectContaining({ action: 'TICKET_DELETED', ticketId: fakeTicket.id, projectId: fakeProject.id }),
          metadata: { projectId: fakeProject.id, eventId: 'evt-1' },
        }),
      );
    });
  });

  describe('outbox atomicity (record inside the write transaction)', () => {
    beforeEach(() => {
      mockOutbox.record.mockReset();
      mockOutbox.record.mockResolvedValue(undefined);
    });

    it('create() records the TICKET_CREATED event inside the ticket-create transaction', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findLastTicketInProject.mockResolvedValue(null);
      mockTicketRepo.createTicket.mockResolvedValue(mockTicket);
      mockOutbox.record.mockImplementation(async () => {
        expect(inTx).toBe(true);
      });

      await service.create('koda', { type: 'BUG', title: 'Fix login bug' } as CreateTicketDto, mockUserPrincipal);

      expect(mockOutbox.record).toHaveBeenCalledTimes(1);
    });

    it('create() fails when the outbox record fails (no silent drop)', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findLastTicketInProject.mockResolvedValue(null);
      mockTicketRepo.createTicket.mockResolvedValue(mockTicket);
      mockOutbox.record.mockRejectedValue(new Error('outbox down'));

      await expect(
        service.create('koda', { type: 'BUG', title: 'Fix login bug' } as CreateTicketDto, mockUserPrincipal),
      ).rejects.toThrow('outbox down');
    });

    it('update(), softDelete() and assign() record inside their transactions', async () => {
      const seen: boolean[] = [];
      mockOutbox.record.mockImplementation(async () => {
        seen.push(inTx);
      });
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.updateTicket.mockResolvedValue(mockTicket);
      mockTicketRepo.softDeleteTicket.mockResolvedValue(mockTicket);
      mockTicketRepo.findUserById.mockResolvedValue({ id: 'user-1', role: 'ADMIN' });
      mockTicketRepo.assignTicket.mockResolvedValue(mockTicket);

      await service.update('koda', 'KODA-1', { title: 'New' }, mockUserPrincipal);
      await service.softDelete('koda', 'KODA-1', mockUserPrincipal);
      await service.assign('koda', 'KODA-1', { userId: 'user-1' }, mockUserPrincipal);

      expect(seen).toEqual([true, true, true]);
    });
  });

  describe('assign', () => {
    it('should assign ticket to user', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.findUserById.mockResolvedValue({ id: 'user-456', role: 'MEMBER' });
      mockPermissions.effectiveKeys.mockResolvedValue(new Set<string>(['project.read']));
      mockTicketRepo.assignTicket.mockResolvedValue({
        ...mockTicket,
        assignedToUserId: 'user-456',
        assignedToAgentId: null,
      });

      const result = await service.assign('koda', 'KODA-1', { userId: 'user-456' });

      expect(result.assignedToUserId).toBe('user-456');
      expect(result.assignedToAgentId).toBeNull();
      expect(mockTicketRepo.findUserById).toHaveBeenCalledWith('user-456');
      // Permissions P1 (US-002): the assignee's effective keys in the project decide eligibility.
      expect(mockPermissions.effectiveKeys).toHaveBeenCalledWith(
        { type: 'USER', id: 'user-456' },
        { projectId: 'proj-123' },
      );
    });

    it('should assign ticket to agent', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.findAgentById.mockResolvedValue({ id: 'agent-456', status: 'ACTIVE' });
      mockTicketRepo.isAgentOnProjectRoster.mockResolvedValue(true);
      mockTicketRepo.assignTicket.mockResolvedValue({
        ...mockTicket,
        assignedToAgentId: 'agent-456',
        assignedToUserId: null,
      });

      const result = await service.assign('koda', 'KODA-1', { agentId: 'agent-456' });

      expect(result.assignedToAgentId).toBe('agent-456');
      expect(result.assignedToUserId).toBeNull();
      expect(mockTicketRepo.findAgentById).toHaveBeenCalledWith('agent-456');
      expect(mockTicketRepo.isAgentOnProjectRoster).toHaveBeenCalledWith('proj-123', 'agent-456');
    });

    it('U4-AC2/AC5: refuses an agent that is not on the project roster (409), whatever the scoping flag', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.findAgentById.mockResolvedValue({ id: 'agent-456', status: 'ACTIVE' });
      mockTicketRepo.isAgentOnProjectRoster.mockResolvedValue(false);

      const error = await service
        .assign('koda', 'KODA-1', { agentId: 'agent-456' })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictAppException);
      expect((error as ConflictAppException).prefix).toBe('tickets.agentNotInProject');
      expect((error as ConflictAppException).httpStatus).toBe(409);
      expect(mockTicketRepo.assignTicket).not.toHaveBeenCalled();
    });

    it('U4-AC3: refuses a rostered OFFLINE agent (409 tickets.agentOffline)', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.findAgentById.mockResolvedValue({ id: 'agent-456', status: 'OFFLINE' });
      mockTicketRepo.isAgentOnProjectRoster.mockResolvedValue(true);

      const error = await service
        .assign('koda', 'KODA-1', { agentId: 'agent-456' })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictAppException);
      expect((error as ConflictAppException).prefix).toBe('tickets.agentOffline');
      expect(mockTicketRepo.assignTicket).not.toHaveBeenCalled();
    });

    it('U4-AC1: refuses a disabled user (409 tickets.userDisabled) and leaves the ticket unassigned', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.findUserById.mockResolvedValue({ id: 'user-456', role: 'MEMBER', disabled: true });

      const error = await service
        .assign('koda', 'KODA-1', { userId: 'user-456' })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictAppException);
      expect((error as ConflictAppException).prefix).toBe('tickets.userDisabled');
      // Disabled wins over ineligible: the key read never runs.
      expect(mockPermissions.effectiveKeys).not.toHaveBeenCalled();
      expect(mockTicketRepo.assignTicket).not.toHaveBeenCalled();
    });

    it('U4-AC6: takes the project roster lock before reading the roster, inside the assignment transaction', async () => {
      const seen: boolean[] = [];
      mockTicketRepo.lockProjectAgents.mockImplementation(async () => {
        seen.push(inTx);
      });
      mockTicketRepo.isAgentOnProjectRoster.mockImplementation(async () => {
        seen.push(inTx);
        return true;
      });
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.findAgentById.mockResolvedValue({ id: 'agent-456', status: 'ACTIVE' });
      mockTicketRepo.assignTicket.mockResolvedValue({ ...mockTicket, assignedToAgentId: 'agent-456' });

      await service.assign('koda', 'KODA-1', { agentId: 'agent-456' });

      expect(seen).toEqual([true, true]);
      expect(mockTicketRepo.lockProjectAgents.mock.invocationCallOrder[0]).toBeLessThan(
        mockTicketRepo.isAgentOnProjectRoster.mock.invocationCallOrder[0],
      );
    });

    it('should unassign ticket when neither userId nor agentId provided', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.assignTicket.mockResolvedValue({
        ...mockTicket,
        assignedToUserId: null,
        assignedToAgentId: null,
      });

      const result = await service.assign('koda', 'KODA-1', {});

      expect(result.assignedToUserId).toBeNull();
      expect(result.assignedToAgentId).toBeNull();
      expect(mockTicketRepo.findUserById).not.toHaveBeenCalled();
      expect(mockTicketRepo.findAgentById).not.toHaveBeenCalled();
    });

    it('should not allow both userId and agentId', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);

      await expect(
        service.assign('koda', 'KODA-1', { userId: 'user-456', agentId: 'agent-456' })
      ).rejects.toThrow();
    });

    it('should return 404 if ticket not found', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(null);

      await expect(
        service.assign('koda', 'KODA-999', { userId: 'user-456' })
      ).rejects.toThrow();
    });

    it('should return 404 when the assigned user does not exist (BUG-2)', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.findUserById.mockResolvedValue(null);

      await expect(
        service.assign('koda', 'KODA-1', { userId: 'user-missing' })
      ).rejects.toThrow(NotFoundAppException);
      expect(mockTicketRepo.assignTicket).not.toHaveBeenCalled();
    });

    it('should return 404 when the assigned agent does not exist (BUG-2)', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.findAgentById.mockResolvedValue(null);

      await expect(
        service.assign('koda', 'KODA-1', { agentId: 'agent-missing' })
      ).rejects.toThrow(NotFoundAppException);
      expect(mockTicketRepo.assignTicket).not.toHaveBeenCalled();
    });

    it('AC-10: an ADMIN-role assignee whose keys lack project.read is refused (403 tickets), nothing assigned', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.findUserById.mockResolvedValue({ id: 'u2', role: 'ADMIN' });
      // The claim says ADMIN; the key says no. The key decides.
      mockPermissions.effectiveKeys.mockResolvedValue(new Set<string>(['ticket.read']));

      const error = await service
        .assign('koda', 'KODA-1', { userId: 'u2' })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ForbiddenAppException);
      // AC-10 names the code: the refusal is the `tickets` namespace, not `permissions`.
      expect((error as ForbiddenAppException).prefix).toBe('tickets');
      expect((error as ForbiddenAppException).httpStatus).toBe(403);
      expect(mockPermissions.effectiveKeys).toHaveBeenCalledWith(
        { type: 'USER', id: 'u2' },
        { projectId: 'proj-123' },
      );
      expect(mockTicketRepo.assignTicket).not.toHaveBeenCalled();
    });

    it('AC-11: a MEMBER-role assignee whose keys hold project.read is assigned', async () => {
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.findUserById.mockResolvedValue({ id: 'u2', role: 'MEMBER' });
      mockPermissions.effectiveKeys.mockResolvedValue(new Set<string>(['project.read']));
      mockTicketRepo.assignTicket.mockResolvedValue({ ...mockTicket, assignedToUserId: 'u2' });

      await service.assign('koda', 'KODA-1', { userId: 'u2' });

      // The key answers for the assignee — the assignee's own project.read, read through effectiveKeys.
      expect(mockTicketRepo.assignTicket).toHaveBeenCalledWith('ticket-123', expect.objectContaining({ assignedToUserId: 'u2' }));
    });

    it('H13: assign emits an assigned ticket_event with the full envelope', async () => {
      mockTicketEventService.create.mockResolvedValue({
        id: 'evt-assign-1',
        ticketId: 'ticket-123',
        projectId: 'proj-123',
        action: 'assigned',
        actorId: 'user-123',
        actorType: 'user',
        source: 'internal',
        data: '{}',
        timestamp: new Date('2026-01-01T00:00:00Z'),
      });
      mockTicketRepo.findProjectBySlug.mockResolvedValue(mockProject);
      mockTicketRepo.findTicketScoped.mockResolvedValue(mockTicket);
      mockTicketRepo.findUserById.mockResolvedValue({ id: 'user-456', role: 'ADMIN' });
      mockTicketRepo.assignTicket.mockResolvedValue({
        ...mockTicket,
        assignedToUserId: 'user-456',
        assignedToAgentId: null,
      });

      await service.assign('koda', 'KODA-1', { userId: 'user-456' }, mockUserPrincipal);

      expect(mockTicketEventService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          ticketId: 'ticket-123',
          projectId: 'proj-123',
          action: 'assigned',
          actorId: 'user-123',
          actorType: 'user',
          source: 'internal',
          data: { assignedTo: 'user-456', assigneeType: 'user' },
        }),
      );
      expect(mockOutbox.record).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'ticket_event',
          payload: expect.objectContaining({ action: 'assigned', ticketId: 'ticket-123', projectId: 'proj-123' }),
          metadata: { projectId: 'proj-123', eventId: 'evt-assign-1' },
        }),
      );
    });
  });

  describe('findRefsByIds (S5b US-005)', () => {
    it('AC-13: maps the ids the repository resolved and leaves a foreign or deleted ticket out', async () => {
      mockTicketRepo.findTicketRefs.mockResolvedValue([
        { id: 'ticket-123', ref: 'KODA-1' },
        { id: 'ticket-124', ref: 'KODA-2' },
      ]);

      const refs = await service.findRefsByIds('proj-123', ['ticket-123', 'ticket-124', 'ticket-of-another-project']);

      expect(refs).toEqual(new Map([['ticket-123', 'KODA-1'], ['ticket-124', 'KODA-2']]));
      // The project scope is the service's: the repository never sees an unscoped read.
      expect(mockTicketRepo.findTicketRefs).toHaveBeenCalledWith('proj-123', ['ticket-123', 'ticket-124', 'ticket-of-another-project']);
      expect(refs.has('ticket-of-another-project')).toBe(false);
    });

    it('answers an empty map without reading for an empty id list', async () => {
      expect(await service.findRefsByIds('proj-123', [])).toEqual(new Map());
      expect(mockTicketRepo.findTicketRefs).not.toHaveBeenCalled();
    });
  });
});
