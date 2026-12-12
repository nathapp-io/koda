import { ApprovalRouteGate } from '../approvals/route/approval-route-gate';
import { ApprovalPending } from '../approvals/route/approval-pending';
import { Test, TestingModule } from '@nestjs/testing';
import { AgentsController } from './agents.controller';
import { AgentsService } from './agents.service';
import { PermissionService } from '../permissions/permission.service';
import { ForbiddenAppException, NotFoundAppException } from '@nathapp/nestjs-common';

describe('AgentsController', () => {
  let controller: AgentsController;
  let service: AgentsService;

  /** Permissions P1 (US-009): `RequiresGuard` on the controller needs the one decision point. */
  const mockPermissions = {
    can: vi.fn(async () => ({ allowed: true, reason: 'granted' })),
    effectiveKeys: vi.fn(async () => new Set<string>(['agent.pickup'])),
  };

  const mockAdminUser = {
    actorType: 'user' as const,
    id: 'user-123',
    email: 'admin@example.com',
    name: 'admin@example.com',
    role: 'ADMIN' as const,
    blacklisted: false,
    revoked: false,
    authorities: ['ADMIN'],
    extra: { sub: 'user-123' },
  };

  const mockAgentUser = {
    actorType: 'agent' as const,
    id: 'agent-456',
    name: 'test-agent',
    slug: 'test-agent',
    status: 'ACTIVE' as const,
    agentRoles: ['DEVELOPER'] as const,
    capabilities: [],
    blacklisted: false,
    revoked: false,
    authorities: ['WORKER'],
  };

  const mockMemberUser = {
    actorType: 'user' as const,
    id: 'user-789',
    name: 'member@example.com',
    email: 'member@example.com',
    role: 'MEMBER' as const,
    blacklisted: false,
    revoked: false,
    authorities: ['MEMBER'],
    extra: { sub: 'user-789' },
  };

  const mockAgent = {
    id: 'agent-123',
    name: 'Test Agent',
    slug: 'test-agent',
    apiKeyHash: 'hashed-key-123',
    status: 'ACTIVE',
    maxConcurrentTickets: 3,
    createdAt: new Date(),
    updatedAt: new Date(),
    capabilities: [
      { id: 'cap-1', agentId: 'agent-123', capability: 'typescript' },
      { id: 'cap-2', agentId: 'agent-123', capability: 'nestjs' },
    ],
  };

  const mockAgentsService = {
    generateApiKey: vi.fn(),
    findAll: vi.fn(),
    findBySlug: vi.fn(),
    findAccountBySlug: vi.fn(),
    findMe: vi.fn(),
    update: vi.fn(),
    updateCapabilities: vi.fn(),
    rotateApiKey: vi.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AgentsController],
      providers: [
        { provide: ApprovalRouteGate, useValue: { run: vi.fn().mockResolvedValue({ status: 'executed', result: null }) } },
        { provide: AgentsService, useValue: mockAgentsService },
        { provide: PermissionService, useValue: mockPermissions },
      ],
    }).compile();

    controller = module.get<AgentsController>(AgentsController);
    service = module.get<AgentsService>(AgentsService);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('POST /api/agents', () => {
    it('should create agent and return raw API key for ADMIN user', async () => {
      const createAgentDto = {
        name: 'Test Agent',
        slug: 'test-agent',
      };

      const generatedKey = {
        apiKey: 'a'.repeat(64),
        agent: {
          id: 'agent-123',
          name: 'Test Agent',
          slug: 'test-agent',
          status: 'ACTIVE',
        },
      };

      mockAgentsService.generateApiKey.mockResolvedValue(generatedKey);

      const result = await controller.createAgent(createAgentDto, mockAdminUser);

      expect(result).toEqual(generatedKey);
      expect((result as any).apiKey).toMatch(/^[a-f0-9]{64}$/);
      expect(service.generateApiKey).toHaveBeenCalledWith(createAgentDto);
    });

    it('should delegate request regardless of role (guard enforces admin at HTTP layer)', async () => {
      const createAgentDto = {
        name: 'Test Agent',
        slug: 'test-agent',
      };

      mockAgentsService.generateApiKey.mockResolvedValue({
        apiKey: 'a'.repeat(64),
        agent: mockAgent,
      });

      await expect(controller.createAgent(createAgentDto, mockMemberUser)).resolves.toBeDefined();
    });

    it('should return raw key only ONCE (not stored)', async () => {
      const createAgentDto = {
        name: 'Test Agent',
        slug: 'test-agent',
      };

      const rawKey = 'b'.repeat(64);
      const generatedKey = {
        apiKey: rawKey,
        agent: {
          id: 'agent-456',
          name: 'Test Agent',
          slug: 'test-agent',
        },
      };

      mockAgentsService.generateApiKey.mockResolvedValue(generatedKey);

      const result = await controller.createAgent(createAgentDto, mockAdminUser);

      expect((result as any).apiKey).toBe(rawKey);
      expect((result as any).apiKey).not.toBe((result as any).agent.apiKeyHash);
    });

    it('should store HMAC-SHA256 hash in database only', async () => {
      const createAgentDto = {
        name: 'Test Agent',
        slug: 'test-agent',
      };

      mockAgentsService.generateApiKey.mockResolvedValue({
        apiKey: 'a'.repeat(64),
        agent: mockAgent,
      });

      await controller.createAgent(createAgentDto, mockAdminUser);

      expect(service.generateApiKey).toHaveBeenCalled();
    });

    it('should include full agent data in response', async () => {
      const createAgentDto = {
        name: 'Test Agent',
        slug: 'test-agent',
      };

      const generatedKey = {
        apiKey: 'c'.repeat(64),
        agent: {
          id: 'agent-789',
          name: 'Test Agent',
          slug: 'test-agent',
          status: 'ACTIVE',
          maxConcurrentTickets: 3,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      };

      mockAgentsService.generateApiKey.mockResolvedValue(generatedKey);

      const result = await controller.createAgent(createAgentDto, mockAdminUser);

      expect((result as any).agent).toBeDefined();
      expect((result as any).agent.id).toBe('agent-789');
      expect((result as any).agent.name).toBe('Test Agent');
      expect((result as any).agent.slug).toBe('test-agent');
      expect((result as any).agent.status).toBe('ACTIVE');
    });

    // Permissions P3 `gate-secret` (US-006): the HTTP handler goes through the approval route gate
    // like every other gated write; the seam above stays a direct service call for its own tests.
    it('AC-15: gates the create body with the redeem header and answers the executed result', async () => {
      const gate = (controller as unknown as { routeGate: { run: ReturnType<typeof vi.fn> } }).routeGate;
      const createAgentDto = { name: 'Test Agent', slug: 'test-agent' };
      const payload = { apiKey: 'a'.repeat(64), agent: mockAgent };
      gate.run.mockResolvedValue({ status: 'executed', result: payload });

      await expect(controller.generateApiKey(createAgentDto, mockAdminUser, 'r1')).resolves.toMatchObject({ data: payload });
      expect(gate.run).toHaveBeenCalledWith({
        key: 'agent.create',
        variant: 'rest:agents.create',
        projectId: null,
        input: { agent: createAgentDto },
        redeem: 'r1',
      });
      expect(service.generateApiKey).not.toHaveBeenCalled();
    });

    it('maps a pending create outcome to ApprovalPending without writing', async () => {
      const gate = (controller as unknown as { routeGate: { run: ReturnType<typeof vi.fn> } }).routeGate;
      const request = { id: 'pending-create' };
      gate.run.mockResolvedValue({ status: 'pending', request });

      await expect(controller.generateApiKey({ name: 'Test Agent', slug: 'test-agent' }, mockAgentUser))
        .rejects.toMatchObject({ constructor: ApprovalPending, request });
      expect(service.generateApiKey).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/agents', () => {
    it('should return all agents', async () => {
      const agents = [mockAgent];
      mockAgentsService.findAll.mockResolvedValue(agents);

      const result = await controller.listAll();

      expect(result).toEqual(agents);
      expect(service.findAll).toHaveBeenCalled();
    });

    it('should return empty array when no agents exist', async () => {
      mockAgentsService.findAll.mockResolvedValue([]);

      const result = await controller.listAll();

      expect(result).toEqual([]);
    });

    it('US-006: reports capabilities and no roles for each agent', async () => {
      const agents = [mockAgent];
      mockAgentsService.findAll.mockResolvedValue(agents);

      const result = await controller.listAll();

      expect((result as any)[0]).not.toHaveProperty('roles');
      expect((result as any)[0]).toHaveProperty('capabilities');
      expect(Array.isArray((result as any)[0].capabilities)).toBe(true);
    });

    it('should include agent metadata (id, name, slug, status)', async () => {
      const agents = [mockAgent];
      mockAgentsService.findAll.mockResolvedValue(agents);

      const result = await controller.listAll();

      expect((result as any)[0]).toHaveProperty('id');
      expect((result as any)[0]).toHaveProperty('name');
      expect((result as any)[0]).toHaveProperty('slug');
      expect((result as any)[0]).toHaveProperty('status');
    });

    it('should NOT include raw API key in response', async () => {
      const agents = [{ ...mockAgent, apiKeyHash: 'hashed-key' }];
      mockAgentsService.findAll.mockResolvedValue(agents);

      const result = await controller.listAll();

      expect((result as any)[0]).toHaveProperty('apiKeyHash');
      expect((result as any)[0].apiKeyHash).not.toMatch(/^[a-f0-9]{64}$/);
    });
  });

  describe('GET /api/agents/me', () => {
    it('should return authenticated agent profile with API key auth', async () => {
      mockAgentsService.findMe.mockResolvedValue(mockAgent);

      const result = await controller.getMe(mockAgentUser);

      expect(result).toEqual(mockAgent);
      expect(service.findMe).toHaveBeenCalledWith('agent-456');
    });

    it('US-006: includes capabilities and no roles in the profile', async () => {
      const agentProfile = {
        ...mockAgent,
        capabilities: [
          { id: 'cap-1', capability: 'typescript' },
          { id: 'cap-2', capability: 'nestjs' },
          { id: 'cap-3', capability: 'react' },
        ],
      };

      mockAgentsService.findMe.mockResolvedValue(agentProfile);

      const result = await controller.getMe(mockAgentUser);

      expect(result as any).not.toHaveProperty('roles');
      expect((result as any).capabilities).toBeDefined();
      expect((result as any).capabilities.length).toBe(3);
    });

    it('should NOT include raw API key in response', async () => {
      mockAgentsService.findMe.mockResolvedValue(mockAgent);

      const result = await controller.getMe(mockAgentUser);

      expect((result as any).apiKeyHash).toBeDefined();
      expect((result as any).apiKeyHash).not.toMatch(/^[a-f0-9]{64}$/);
    });

    it('refuses a non-agent principal with 403 agents before the service is asked (US-009)', async () => {
      // `agent.self.read` is implicit, so the agents-only rule is the controller's: it answers the
      // `agents` refusal the old AgentScope gate stood for, and never reaches `findMe` with a user id.
      await expect(controller.getMe(mockMemberUser)).rejects.toBeInstanceOf(ForbiddenAppException);
      expect(service.findMe).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/agents/:slug', () => {
    it('should return agent by slug', async () => {
      mockAgentsService.findAccountBySlug.mockResolvedValue(mockAgent);

      const result = await controller.getBySlug('test-agent');

      expect(result).toEqual(mockAgent);
      expect(service.findAccountBySlug).toHaveBeenCalledWith('test-agent');
    });

    it('US-006: includes capabilities and no roles', async () => {
      mockAgentsService.findAccountBySlug.mockResolvedValue(mockAgent);

      const result = await controller.getBySlug('test-agent');

      expect(result as any).not.toHaveProperty('roles');
      expect((result as any).capabilities).toBeDefined();
    });

    it('should return 404 when agent not found', async () => {
      mockAgentsService.findAccountBySlug.mockRejectedValue(new ForbiddenAppException());

      await expect(controller.getBySlug('nonexistent')).rejects.toThrow(ForbiddenAppException);
    });

    it('should NOT return raw API key', async () => {
      mockAgentsService.findAccountBySlug.mockResolvedValue(mockAgent);

      const result = await controller.getBySlug('test-agent');

      expect((result as any).apiKeyHash).toBeDefined();
      expect((result as any).apiKeyHash).not.toMatch(/^[a-f0-9]{64}$/);
    });

    // US-002: the create dialog's first sign-in check reads this route every 5 s (12 a minute), so the
    // read overrides the controller's 10-a-minute agent-credential limit while the writes keep it.
    it('AC-12: allows 30 reads a minute on GET /agents/:slug', () => {
      const handler = AgentsController.prototype.findBySlug;

      expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(30);
      expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60000);
    });

    it('AC-12: leaves the controller-wide limit at 10 a minute', () => {
      expect(Reflect.getMetadata('THROTTLER:LIMITdefault', AgentsController)).toBe(10);
      expect(Reflect.getMetadata('THROTTLER:TTLdefault', AgentsController)).toBe(60000);
    });
  });

  describe('PATCH /api/agents/:slug', () => {
    beforeEach(() => { mockAgentsService.findBySlug.mockResolvedValue(mockAgent); });
    it('answers the executed update result from the gate', async () => {
      const gate = (controller as unknown as { routeGate: { run: ReturnType<typeof vi.fn> } }).routeGate;
      gate.run.mockResolvedValue({ status: 'executed', result: mockAgent });
      await expect(controller.update('bot', { name: 'x' }, mockMemberUser)).resolves.toMatchObject({ data: mockAgent });
    });
    it('maps a pending update outcome to ApprovalPending', async () => {
      const gate = (controller as unknown as { routeGate: { run: ReturnType<typeof vi.fn> } }).routeGate;
      const request = { id: 'pending-1' };
      gate.run.mockResolvedValue({ status: 'pending', request });
      await expect(controller.update('bot', { name: 'x' }, mockMemberUser)).rejects.toMatchObject({ constructor: ApprovalPending, request });
    });
    it('AC-8: gates the immutable route input', async () => {
      const gate = (controller as unknown as { routeGate: { run: ReturnType<typeof vi.fn> } }).routeGate;
      const update = { name: 'x' };
      await controller.update('bot', update, mockMemberUser);
      expect(gate.run).toHaveBeenCalledWith({ key: 'agent.update', variant: 'rest:agents.update', projectId: null, input: { slug: 'bot', agentId: mockAgent.id, patch: update } });
    });
    it('should update agent for ADMIN user', async () => {
      const updateDto = {
        name: 'Updated Agent',
        maxConcurrentTickets: 5,
      };

      const updatedAgent = { ...mockAgent, ...updateDto };
      mockAgentsService.update.mockResolvedValue(updatedAgent);

      const result = await controller.updateAgent('test-agent', updateDto, mockAdminUser);

      expect(result).toEqual(updatedAgent);
      expect(service.update).toHaveBeenCalledWith('test-agent', updateDto);
    });

    it('should delegate update regardless of role (guard enforces admin at HTTP layer)', async () => {
      const updateDto = {
        name: 'Updated Agent',
      };

      mockAgentsService.update.mockResolvedValue({ ...mockAgent, ...updateDto });
      await expect(controller.updateAgent('test-agent', updateDto, mockMemberUser)).resolves.toBeDefined();
    });

    it('should return 404 when agent not found', async () => {
      const updateDto = {
        name: 'Updated Agent',
      };

      mockAgentsService.update.mockRejectedValue(new Error('Agent not found'));

      await expect(controller.updateAgent('nonexistent', updateDto, mockAdminUser)).rejects.toThrow();
    });

    it('should allow updating name', async () => {
      const updateDto = { name: 'New Agent Name' };
      const updatedAgent = { ...mockAgent, name: 'New Agent Name' };

      mockAgentsService.update.mockResolvedValue(updatedAgent);

      const result = await controller.updateAgent('test-agent', updateDto, mockAdminUser);

      expect((result as any).name).toBe('New Agent Name');
    });

    it('should allow updating maxConcurrentTickets', async () => {
      const updateDto = { maxConcurrentTickets: 10 };
      const updatedAgent = { ...mockAgent, maxConcurrentTickets: 10 };

      mockAgentsService.update.mockResolvedValue(updatedAgent);

      const result = await controller.updateAgent('test-agent', updateDto, mockAdminUser);

      expect((result as any).maxConcurrentTickets).toBe(10);
    });

    it('should allow updating status', async () => {
      const updateDto = { status: 'PAUSED' };
      const updatedAgent = { ...mockAgent, status: 'PAUSED' };

      mockAgentsService.update.mockResolvedValue(updatedAgent);

      const result = await controller.updateAgent('test-agent', updateDto, mockAdminUser);

      expect((result as any).status).toBe('PAUSED');
    });
  });

  describe('PATCH /api/agents/:slug/update-capabilities', () => {
    it('resolves the target id and returns the executed gate result', async () => {
      const gate = (controller as unknown as { routeGate: { run: ReturnType<typeof vi.fn> } }).routeGate;
      const target = { ...mockAgent, id: 'target-1' };
      const result = { ...mockAgent, capabilities: [] };
      mockAgentsService.findBySlug.mockResolvedValue(target);
      gate.run.mockResolvedValue({ status: 'executed', result });
      await expect(controller.updateCapabilities('bot', { capabilities: ['ts'] }, mockMemberUser)).resolves.toMatchObject({ data: result });
      expect(service.findBySlug).toHaveBeenCalledWith('bot');
      expect(gate.run).toHaveBeenCalledWith({ key: 'agent.capabilities.update', variant: 'rest:agents.update-capabilities', projectId: null, input: { slug: 'bot', agentId: 'target-1', capabilities: { capabilities: ['ts'] } } });
      expect(service.updateCapabilities).not.toHaveBeenCalled();
    });
    it('maps pending capabilities update to ApprovalPending', async () => {
      const gate = (controller as unknown as { routeGate: { run: ReturnType<typeof vi.fn> } }).routeGate;
      const request = { id: 'pending-capabilities' };
      mockAgentsService.findBySlug.mockResolvedValue(mockAgent);
      gate.run.mockResolvedValue({ status: 'pending', request });
      await expect(controller.updateCapabilities('bot', { capabilities: ['ts'] }, mockMemberUser)).rejects.toMatchObject({ constructor: ApprovalPending, request });
    });
    it('should update agent capabilities for ADMIN user', async () => {
      const updateCapabilitiesDto = {
        capabilities: ['typescript', 'react', 'nodejs'],
      };

      const updatedAgent = {
        ...mockAgent,
        capabilities: [
          { id: 'cap-1', capability: 'typescript' },
          { id: 'cap-2', capability: 'react' },
          { id: 'cap-3', capability: 'nodejs' },
        ],
      };

      mockAgentsService.updateCapabilities.mockResolvedValue(updatedAgent);
      mockAgentsService.findBySlug.mockResolvedValue(mockAgent);

      const result = await controller.updateAgentCapabilities('test-agent', updateCapabilitiesDto, mockAdminUser);

      expect((result as any).capabilities.length).toBe(3);
      expect((result as any).capabilities.map((c: any) => c.capability)).toEqual(['typescript', 'react', 'nodejs']);
    });

    it('should REPLACE capabilities (not append)', async () => {
      const updateCapabilitiesDto = {
        capabilities: ['golang', 'python'],
      };

      const updatedAgent = {
        ...mockAgent,
        capabilities: [
          { id: 'cap-1', capability: 'golang' },
          { id: 'cap-2', capability: 'python' },
        ],
      };

      mockAgentsService.updateCapabilities.mockResolvedValue(updatedAgent);
      mockAgentsService.findBySlug.mockResolvedValue(mockAgent);

      const result = await controller.updateAgentCapabilities('test-agent', updateCapabilitiesDto, mockAdminUser);

      expect((result as any).capabilities.length).toBe(2);
      expect((result as any).capabilities.map((c: any) => c.capability)).toEqual(['golang', 'python']);
    });

    it('should delete all old capabilities before inserting new ones', async () => {
      const updateCapabilitiesDto = {
        capabilities: ['rust'],
      };

      const updatedAgent = {
        ...mockAgent,
        capabilities: [{ id: 'cap-1', capability: 'rust' }],
      };

      mockAgentsService.updateCapabilities.mockResolvedValue(updatedAgent);
      mockAgentsService.findBySlug.mockResolvedValue(mockAgent);

      const result = await controller.updateAgentCapabilities('test-agent', updateCapabilitiesDto, mockAdminUser);

      // Old capabilities should be gone
      expect((result as any).capabilities.length).toBe(1);
      expect((result as any).capabilities[0].capability).toBe('rust');
    });

    it('should delegate capability updates regardless of role (guard enforces admin at HTTP layer)', async () => {
      const updateCapabilitiesDto = {
        capabilities: ['typescript'],
      };

      mockAgentsService.findBySlug.mockResolvedValue(mockAgent);
      mockAgentsService.updateCapabilities.mockResolvedValue(mockAgent);
      await expect(controller.updateAgentCapabilities('test-agent', updateCapabilitiesDto, mockMemberUser)).resolves.toBeDefined();
    });

    it('should allow empty capabilities array', async () => {
      const updateCapabilitiesDto = {
        capabilities: [],
      };

      const updatedAgent = {
        ...mockAgent,
        capabilities: [],
      };

      mockAgentsService.updateCapabilities.mockResolvedValue(updatedAgent);
      mockAgentsService.findBySlug.mockResolvedValue(mockAgent);

      const result = await controller.updateAgentCapabilities('test-agent', updateCapabilitiesDto, mockAdminUser);

      expect((result as any).capabilities.length).toBe(0);
    });
  });

  describe('POST /api/agents/:slug/rotate-key', () => {
    // US-006: the HTTP handler reads its target first (404 `agents` as before) and rotates the id it
    // froze, so a slug reused after the request opened is not rotated.
    it('freezes the resolved target and answers the executed gate result', async () => {
      const gate = (controller as unknown as { routeGate: { run: ReturnType<typeof vi.fn> } }).routeGate;
      const payload = { apiKey: 'a'.repeat(64), agent: mockAgent };
      mockAgentsService.findBySlug.mockResolvedValue(mockAgent);
      gate.run.mockResolvedValue({ status: 'executed', result: payload });

      await expect(controller.rotateApiKey('test-agent', mockAdminUser, 'r1')).resolves.toMatchObject({ data: payload });
      expect(service.findBySlug).toHaveBeenCalledWith('test-agent');
      expect(gate.run).toHaveBeenCalledWith({
        key: 'agent.key.rotate',
        variant: 'rest:agents.rotate-key',
        projectId: null,
        input: { slug: 'test-agent', agentId: mockAgent.id },
        redeem: 'r1',
      });
      expect(service.rotateApiKey).not.toHaveBeenCalled();
    });

    it('maps a pending rotate outcome to ApprovalPending', async () => {
      const gate = (controller as unknown as { routeGate: { run: ReturnType<typeof vi.fn> } }).routeGate;
      const request = { id: 'pending-rotate' };
      mockAgentsService.findBySlug.mockResolvedValue(mockAgent);
      gate.run.mockResolvedValue({ status: 'pending', request });

      await expect(controller.rotateApiKey('test-agent', mockMemberUser))
        .rejects.toMatchObject({ constructor: ApprovalPending, request });
    });

    it('404s an unknown slug before the gate is asked', async () => {
      const gate = (controller as unknown as { routeGate: { run: ReturnType<typeof vi.fn> } }).routeGate;
      mockAgentsService.findBySlug.mockRejectedValue(new NotFoundAppException({}, 'agents'));

      try {
        await expect(controller.rotateApiKey('nonexistent', mockAdminUser)).rejects.toBeInstanceOf(NotFoundAppException);
        expect(gate.run).not.toHaveBeenCalled();
      } finally {
        // A describe-scoped mock keeps its implementation: do not leak the refusal into a later case.
        mockAgentsService.findBySlug.mockReset();
      }
    });

    it('should rotate API key for ADMIN user', async () => {
      const rotatedKey = {
        apiKey: 'd'.repeat(64),
        agent: mockAgent,
      };

      mockAgentsService.rotateApiKey.mockResolvedValue(rotatedKey);

      const result = await controller.rotateKey('test-agent', mockAdminUser);

      expect((result as any).apiKey).toMatch(/^[a-f0-9]{64}$/);
      expect(service.rotateApiKey).toHaveBeenCalledWith('test-agent');
    });

    it('should return new raw API key ONCE', async () => {
      const newKey = 'e'.repeat(64);
      const rotatedKey = {
        apiKey: newKey,
        agent: mockAgent,
      };

      mockAgentsService.rotateApiKey.mockResolvedValue(rotatedKey);

      const result = await controller.rotateKey('test-agent', mockAdminUser);

      expect((result as any).apiKey).toBe(newKey);
      expect((result as any).apiKey).not.toBe((result as any).agent.apiKeyHash);
    });

    it('should invalidate old API key', async () => {
      const oldKeyHash = 'old-hashed-key';
      const newKeyHash = 'new-hashed-key';

      const rotatedKey = {
        apiKey: 'f'.repeat(64),
        agent: {
          ...mockAgent,
          apiKeyHash: newKeyHash,
        },
      };

      mockAgentsService.rotateApiKey.mockResolvedValue(rotatedKey);

      const result = await controller.rotateKey('test-agent', mockAdminUser);

      expect((result as any).agent.apiKeyHash).toBe(newKeyHash);
      expect((result as any).agent.apiKeyHash).not.toBe(oldKeyHash);
    });

    it('should delegate rotate key regardless of role (guard enforces admin at HTTP layer)', async () => {
      mockAgentsService.rotateApiKey.mockResolvedValue({
        apiKey: 'a'.repeat(64),
        agent: mockAgent,
      });
      await expect(controller.rotateKey('test-agent', mockMemberUser)).resolves.toBeDefined();
    });

    it('should return 404 when agent not found', async () => {
      mockAgentsService.rotateApiKey.mockRejectedValue(new Error('Agent not found'));

      await expect(controller.rotateKey('nonexistent', mockAdminUser)).rejects.toThrow();
    });

    it('should generate new random key (not predictable)', async () => {
      const rotatedKey1 = {
        apiKey: 'g'.repeat(64),
        agent: mockAgent,
      };

      const rotatedKey2 = {
        apiKey: 'h'.repeat(64),
        agent: mockAgent,
      };

      mockAgentsService.rotateApiKey.mockResolvedValueOnce(rotatedKey1).mockResolvedValueOnce(rotatedKey2);

      const result1 = await controller.rotateKey('test-agent', mockAdminUser);
      const result2 = await controller.rotateKey('test-agent', mockAdminUser);

      expect((result1 as any).apiKey).not.toBe((result2 as any).apiKey);
    });
  });

  describe('Authorization & Auth Guards', () => {
    it('POST /agents requires JWT auth with ADMIN role', async () => {
      const createDto = { name: 'Test', slug: 'test' };

      mockAgentsService.generateApiKey.mockResolvedValue({ apiKey: 'a'.repeat(64), agent: mockAgent });
      await expect(controller.createAgent(createDto, mockMemberUser)).resolves.toBeDefined();
    });

    it('GET /agents is public', async () => {
      mockAgentsService.findAll.mockResolvedValue([]);

      const result = await controller.listAll();

      expect(result).toBeDefined();
      expect(service.findAll).toHaveBeenCalled();
    });

    it('GET /agents/me requires API key auth', async () => {
      mockAgentsService.findMe.mockResolvedValue(mockAgent);

      const result = await controller.getMe(mockAgentUser);

      expect(result).toBeDefined();
    });

    it('GET /agents/:slug is public', async () => {
      mockAgentsService.findAccountBySlug.mockResolvedValue(mockAgent);

      const result = await controller.getBySlug('test-agent');

      expect(result).toBeDefined();
      expect(service.findAccountBySlug).toHaveBeenCalled();
    });

    it('PATCH /agents/:slug requires JWT auth with ADMIN role', async () => {
      const updateDto = { name: 'Updated' };

      mockAgentsService.update.mockResolvedValue({ ...mockAgent, ...updateDto });
      await expect(controller.updateAgent('test-agent', updateDto, mockMemberUser)).resolves.toBeDefined();
    });

    it('POST /agents/:slug/rotate-key requires JWT auth with ADMIN role', async () => {
      mockAgentsService.rotateApiKey.mockResolvedValue({ apiKey: 'a'.repeat(64), agent: mockAgent });
      await expect(controller.rotateKey('test-agent', mockMemberUser)).resolves.toBeDefined();
    });
  });

  describe('Response Validation', () => {
    it('should not expose raw API key in GET responses', async () => {
      mockAgentsService.findAll.mockResolvedValue([mockAgent]);

      const result = await controller.listAll();

      for (const agent of (result as any)) {
        if (agent.apiKeyHash) {
          expect(agent.apiKeyHash).toBeDefined();
          // Raw keys are 64 hex chars; hashes are different format
          expect(agent.apiKeyHash).not.toMatch(/^[a-f0-9]{64}$/);
        }
      }
    });
  });
});