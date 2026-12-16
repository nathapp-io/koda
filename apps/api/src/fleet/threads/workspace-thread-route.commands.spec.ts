import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import type { ActorPrincipalLoader } from '../../auth/principal/actor-principal.loader';
import { WorkspaceThreadsService } from './workspace-threads.service';
import { WorkspaceThreadRouteCommands, WORKSPACE_THREAD_ROUTE_VARIANTS } from './workspace-thread-route.commands';

describe('WorkspaceThreadRouteCommands', () => {
  it('AC-7: registers the four home-scoped route commands with execution key rechecks skipped', () => {
    const registry = new ApprovalCommandRegistry();
    const service = { create: vi.fn(), archive: vi.fn(), get: vi.fn(), updateCap: vi.fn(), stop: vi.fn(), endSession: vi.fn(), answer: vi.fn(), decide: vi.fn() } as unknown as WorkspaceThreadsService;
    const commands = new WorkspaceThreadRouteCommands(registry, service, {} as ActorPrincipalLoader);
    commands.onModuleInit();

    for (const [key, variant] of [
      ['thread.cap.update', 'rest:workspace-threads.update'],
      ['thread.stop', 'rest:workspace-threads.stop'],
      ['thread.end-session', 'rest:workspace-threads.end-session'],
      ['thread.answer', 'rest:workspace-threads.answer'],
      ['thread.answer', 'rest:workspace-threads.approve'],
    ]) {
      expect(registry.get(key, variant)).toMatchObject({ key, variant, skipKeyRecheck: true });
    }
  });

  it('US-008: the workspace decision command parses the route ids and the body and calls decide', async () => {
    const registry = new ApprovalCommandRegistry();
    const principal = { id: 'u1', actorType: 'user' };
    const loader = { forContext: vi.fn().mockResolvedValue(principal) };
    const service = { decide: vi.fn().mockResolvedValue(undefined) } as unknown as WorkspaceThreadsService;
    new WorkspaceThreadRouteCommands(registry, service, loader as unknown as ActorPrincipalLoader).onModuleInit();
    const command = registry.get('thread.answer', WORKSPACE_THREAD_ROUTE_VARIANTS.approve);
    if (!command) throw new Error('Missing workspace approve command');

    await command.execute(command.parse({ id: 't1', requestId: 'r1', approval: { decision: 'deny' } }));

    expect(service.decide).toHaveBeenCalledExactlyOnceWith(principal, 't1', 'r1', 'deny', undefined);
    expect(command.toResult?.({})).toEqual({});
  });

  const stopCommand = () => {
    const registry = new ApprovalCommandRegistry();
    const principal = { id: 'u1', actorType: 'user' };
    const loader = { forContext: vi.fn().mockResolvedValue(principal) };
    const service = { stop: vi.fn().mockResolvedValue(undefined) } as unknown as WorkspaceThreadsService;
    new WorkspaceThreadRouteCommands(registry, service, loader as unknown as ActorPrincipalLoader).onModuleInit();
    const command = registry.get('thread.stop', WORKSPACE_THREAD_ROUTE_VARIANTS.stop);
    if (!command) throw new Error('Missing workspace stop command');
    return { command, service, principal };
  };

  it('AC-11: parses the expected ids of a confirmed stop, and only the id of a plain one', () => {
    const { command } = stopCommand();

    expect(command.parse({ id: 't1', expectedJobId: 'j1', expectedTurnId: 'turn1' }))
      .toEqual({ id: 't1', expectedJobId: 'j1', expectedTurnId: 'turn1' });
    expect(command.parse({ id: 't1' })).toEqual({ id: 't1' });
    expect(() => command.parse({ id: 't1', expectedJobId: 'j1' })).toThrow();
  });

  it('AC-12: a confirmed stop run passes the parsed expected ids to WorkspaceThreadsService.stop', async () => {
    const { command, service, principal } = stopCommand();

    const result = await command.execute(command.parse({ id: 't1', expectedJobId: 'j1', expectedTurnId: 'turn1' }));

    expect(service.stop).toHaveBeenCalledExactlyOnceWith(principal, 't1', 'j1', 'turn1');
    expect(result).toEqual({});
  });

  it('AC-5: registers the global workspace message command without prepare', () => {
    const registry = new ApprovalCommandRegistry();
    const service = { sendMessage: vi.fn() } as unknown as WorkspaceThreadsService;
    const commands = new WorkspaceThreadRouteCommands(registry, service, {} as ActorPrincipalLoader);
    commands.onModuleInit();

    const command = registry.get('thread.workspace.message.send', WORKSPACE_THREAD_ROUTE_VARIANTS.message);
    expect(command).toMatchObject({ key: 'thread.workspace.message.send', variant: 'rest:workspace-threads.message' });
    expect(command?.prepare).toBeUndefined();
  });

  it('AC-7: registers the global workspace create and archive route variants', () => {
    const registry = new ApprovalCommandRegistry();
    const service = { create: vi.fn(), archive: vi.fn(), get: vi.fn() } as unknown as WorkspaceThreadsService;
    const commands = new WorkspaceThreadRouteCommands(registry, service, {} as ActorPrincipalLoader);

    commands.onModuleInit();

    expect(registry.get('thread.workspace.create', WORKSPACE_THREAD_ROUTE_VARIANTS.create)).toMatchObject({
      key: 'thread.workspace.create', variant: 'rest:workspace-threads.create',
    });
    expect(registry.get('thread.workspace.archive', WORKSPACE_THREAD_ROUTE_VARIANTS.archive)).toMatchObject({
      key: 'thread.workspace.archive', variant: 'rest:workspace-threads.archive',
    });
  });

  it('thread-steer US-005: registers the message-discard variant under the workspace send key', async () => {
    const registry = new ApprovalCommandRegistry();
    const principal = { id: 'u1', actorType: 'user' };
    const loader = { forContext: vi.fn().mockResolvedValue(principal) };
    const service = { discardMessage: vi.fn().mockResolvedValue({ message: { id: 'm1', status: 'discarded' } }) } as unknown as WorkspaceThreadsService;
    new WorkspaceThreadRouteCommands(registry, service, loader as unknown as ActorPrincipalLoader).onModuleInit();

    const command = registry.get('thread.workspace.message.send', WORKSPACE_THREAD_ROUTE_VARIANTS.messageDiscard);
    if (!command) throw new Error('Missing workspace message-discard command');
    expect(command).toMatchObject({ key: 'thread.workspace.message.send', variant: 'rest:workspace-threads.message-discard' });

    const result = await command.execute(command.parse({ id: 't1', messageId: 'm1' }));

    expect(service.discardMessage).toHaveBeenCalledExactlyOnceWith(principal, 't1', 'm1');
    expect(command.toResult?.(result)).toEqual({ message: { id: 'm1', status: 'discarded' } });
    expect(() => command.parse({ id: 't1' })).toThrow();
  });
});
