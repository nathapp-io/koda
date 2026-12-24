import { ForbiddenAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import type { ActorPrincipalLoader } from '../../auth/principal/actor-principal.loader';
import type { AgentPrincipal, UserPrincipal } from '../../auth/principal/koda-principal.types';
import type { PermissionService } from '../../permissions/permission.service';
import { AfterCommitService } from '../../permissions/after-commit.service';
import type { AuditRecorder } from '../../audit/audit-recorder.service';
import type { ThreadEventBus } from '../../live/thread-event-bus';
import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import { MockManageService } from './mock-manage.service';
import type { MockRepository } from './mock.repository';
import type { MockReadService } from './mock-read.service';
import { MockException } from './mock.exception';
import { MOCK_ROUTE_VARIANTS, MockRouteCommands } from './mock-route.commands';

const AGENT = { id: 'a1', actorType: 'agent', slug: 'agent', status: 'ACTIVE', capabilities: [], name: 'Test', blacklisted: false, revoked: false, authorities: [] } satisfies AgentPrincipal;
const USER = { id: 'u1', actorType: 'user', email: 'kl@koda.test', role: 'MEMBER' } as unknown as UserPrincipal;
const ROUTE = { slug: 'web', projectId: 'p1', mockId: 'm1' };

describe('MockRouteCommands', () => {
  function build(service?: MockManageService) {
    const registry = new ApprovalCommandRegistry();
    const loader = { forContext: vi.fn().mockResolvedValue(AGENT) };
    const manage = { approve: vi.fn(), withdrawApproval: vi.fn() };
    const reads = { requireVisibleMock: vi.fn() };
    const permissions = { can: vi.fn().mockResolvedValue({ allowed: true, reason: 'granted' }) };
    new MockRouteCommands(
      registry,
      service ?? (manage as unknown as MockManageService),
      reads as unknown as MockReadService,
      permissions as unknown as PermissionService,
      loader as unknown as ActorPrincipalLoader,
    ).onModuleInit();
    const command = (variant: string) => {
      const found = registry.get('mock.approve', variant);
      if (!found) throw new Error(`Missing command ${variant}`);
      return found;
    };
    const run = (variant: string, input: object = { ...ROUTE, version: 2 }) =>
      command(variant).execute(command(variant).parse(input));
    return { command, run, loader, manage, reads, permissions };
  }

  it('registers both variants under mock.approve', () => {
    const { command } = build();

    expect(MOCK_ROUTE_VARIANTS).toEqual({ approve: 'rest:mocks.approve', withdraw: 'rest:mocks.withdraw' });
    for (const variant of Object.values(MOCK_ROUTE_VARIANTS)) {
      expect(command(variant)).toMatchObject({ key: 'mock.approve', variant });
    }
  });

  it('parses the frozen input and drops what it does not name', () => {
    const { command } = build();

    expect(command(MOCK_ROUTE_VARIANTS.approve).parse({ ...ROUTE, version: 2, extra: true })).toEqual({ ...ROUTE, version: 2 });
    expect(command(MOCK_ROUTE_VARIANTS.withdraw).parse({ ...ROUTE, version: 2, extra: true })).toEqual({ ...ROUTE, version: 2 });
  });

  it.each([undefined, null, '2', 1.5, 0, -1, 2_147_483_648])('refuses the version %s', (version) => {
    const { command } = build();

    for (const variant of Object.values(MOCK_ROUTE_VARIANTS)) {
      expect(() => command(variant).parse({ ...ROUTE, version })).toThrow(ValidationAppException);
    }
  });

  it.each(['slug', 'projectId', 'mockId'])('refuses an input without %s', (name) => {
    const { command } = build();

    for (const variant of Object.values(MOCK_ROUTE_VARIANTS)) {
      expect(() => command(variant).parse({ ...ROUTE, version: 2, [name]: '' })).toThrow(ValidationAppException);
    }
  });

  it.each([
    [{ allowed: true, reason: 'granted' }, true],
    [{ allowed: false, reason: 'not-owner' }, false],
  ])('passes canAny from the permission read (%o)', async (decision, canAny) => {
    const { run, manage, permissions } = build();
    permissions.can.mockResolvedValue(decision);

    await run(MOCK_ROUTE_VARIANTS.approve);
    await run(MOCK_ROUTE_VARIANTS.withdraw);

    expect(permissions.can).toHaveBeenCalledWith(AGENT, 'mock.approve', { projectId: 'p1' });
    expect(manage.approve).toHaveBeenCalledExactlyOnceWith({ type: 'AGENT', id: 'a1' }, 'p1', 'm1', 2, canAny);
    expect(manage.withdrawApproval).toHaveBeenCalledExactlyOnceWith({ type: 'AGENT', id: 'a1' }, 'p1', 'm1', canAny, 2);
  });

  it('acts as the user the loader rebuilt', async () => {
    const { run, manage, loader } = build();
    loader.forContext.mockResolvedValue(USER);

    await run(MOCK_ROUTE_VARIANTS.approve);

    expect(manage.approve).toHaveBeenCalledWith({ type: 'USER', id: 'u1' }, 'p1', 'm1', 2, true);
  });

  it('refuses a replay for a caller who lost the key', async () => {
    const { run, manage, permissions } = build();
    permissions.can.mockResolvedValue({ allowed: false, reason: 'not-granted' });

    for (const variant of Object.values(MOCK_ROUTE_VARIANTS)) {
      await expect(run(variant)).rejects.toBeInstanceOf(ForbiddenAppException);
    }
    expect(manage.approve).not.toHaveBeenCalled();
    expect(manage.withdrawApproval).not.toHaveBeenCalled();
  });

  it('refuses the replay of an own-row holder who did not create the thread', async () => {
    const setApproval = vi.fn();
    const mock = { id: 'm1', projectId: 'p1', threadId: 't1', status: 'ACTIVE', approvedVersion: 2 };
    const manage = new MockManageService(
      { lockById: async () => mock, findThreadDoor: async () => ({ kind: 'PROJECT', createdById: 'a2' }), setApproval } as unknown as MockRepository,
      { audited: (fn: () => Promise<unknown>) => fn() } as unknown as AuditRecorder,
      { publish: vi.fn() } as unknown as ThreadEventBus,
      { get: async () => ({ createdById: 'a2', createdByType: 'AGENT' }) } as unknown as ChatThreadRepository,
      new AfterCommitService(), {} as never,
    );
    const { run, permissions } = build(manage);
    permissions.can.mockResolvedValue({ allowed: false, reason: 'not-owner' });

    for (const variant of Object.values(MOCK_ROUTE_VARIANTS)) {
      await expect(run(variant)).rejects.toBeInstanceOf(ForbiddenAppException);
    }
    expect(setApproval).not.toHaveBeenCalled();
  });

  it('applies the read rule again before the write, so a replay cannot reach a hidden mock', async () => {
    const { run, manage, reads } = build();
    reads.requireVisibleMock.mockRejectedValue(new MockException(404, 'mocks.notFound'));

    for (const variant of Object.values(MOCK_ROUTE_VARIANTS)) {
      await expect(run(variant)).rejects.toBeInstanceOf(MockException);
    }
    expect(reads.requireVisibleMock).toHaveBeenCalledWith({ kind: 'project', projectId: 'p1' }, 'm1');
    expect(manage.approve).not.toHaveBeenCalled();
    expect(manage.withdrawApproval).not.toHaveBeenCalled();
  });
});
