import { ForbiddenAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { ApprovalCommandRegistry } from '../approvals/approval-command.registry';
import type { ActorPrincipalLoader } from '../auth/principal/actor-principal.loader';
import type { PermissionService } from '../permissions/permission.service';
import type { TicketsService } from './tickets.service';
import type { TicketTransitionsService } from './state-machine/ticket-transitions.service';
import { TicketRouteCommands, TICKET_ROUTE_VARIANTS } from './ticket-route.commands';
import { TICKET_EDGE_KEYS } from './state-machine/transition-keys';

/** The command's permission dependency: every key held unless a case says otherwise. */
const allowsAll = () => ({ can: vi.fn().mockResolvedValue({ allowed: true, reason: 'granted' }) });

describe('TicketRouteCommands', () => {
  it('AC-6/7/8: maps all seven transition results before returning and storing them', async () => {
    const registry = new ApprovalCommandRegistry();
    const principal = { id: 'agent-canonical' };
    const loader = { forContext: vi.fn().mockResolvedValue(principal) };
    const rawTicket = { id: 't1', number: 7, status: 'IN_PROGRESS' };
    const canonicalTicket = {
      id: 't1', ref: 'KODA-7', gitRefUrl: 'https://example.test/tree/main/src/a.ts',
      labels: [{ id: 'l1', projectId: 'p1', name: 'bug', color: '#123456' }],
    };
    const service = { toTransitionResponse: vi.fn().mockResolvedValue(canonicalTicket) };
    const transitions = {
      verify: vi.fn().mockResolvedValue({ ticket: rawTicket }),
      start: vi.fn().mockResolvedValue({ ticket: rawTicket }),
      fix: vi.fn().mockResolvedValue({ ticket: rawTicket }),
      verifyFix: vi.fn().mockResolvedValue({ ticket: rawTicket }),
      close: vi.fn().mockResolvedValue({ ticket: rawTicket }),
      reject: vi.fn().mockResolvedValue({ ticket: rawTicket }),
    };
    new TicketRouteCommands(registry, service as unknown as TicketsService,
      transitions as unknown as TicketTransitionsService, loader as unknown as ActorPrincipalLoader,
      allowsAll() as unknown as PermissionService).onModuleInit();

    const cases = [
      ['ticket.transition.verify', TICKET_ROUTE_VARIANTS.verify, { slug: 'koda', ref: 'KODA-7', body: 'ok' }],
      ['ticket.transition.start', TICKET_ROUTE_VARIANTS.start, { slug: 'koda', ref: 'KODA-7' }],
      ['ticket.transition.fix', TICKET_ROUTE_VARIANTS.fix, { slug: 'koda', ref: 'KODA-7', body: 'fixed' }],
      ['ticket.transition.verify-fix.approve', TICKET_ROUTE_VARIANTS.verifyFix, { slug: 'koda', ref: 'KODA-7', body: 'approved' }],
      ['ticket.transition.verify-fix.return', TICKET_ROUTE_VARIANTS.verifyFix, { slug: 'koda', ref: 'KODA-7', body: 'return' }],
      ['ticket.transition.close', TICKET_ROUTE_VARIANTS.close, { slug: 'koda', ref: 'KODA-7', body: 'closed' }],
      ['ticket.transition.reject', TICKET_ROUTE_VARIANTS.reject, { slug: 'koda', ref: 'KODA-7', body: 'rejected' }],
    ] as const;
    for (const [key, variant, input] of cases) {
      const command = registry.get(key, variant);
      if (!command) throw new Error(`Missing command ${key}`);
      const result = await command.execute(command.parse(input));
      expect(result).toEqual(canonicalTicket);
      expect(command.toResult?.(result)).toEqual(canonicalTicket);
    }
    expect(service.toTransitionResponse).toHaveBeenCalledTimes(7);
    expect(service.toTransitionResponse).toHaveBeenCalledWith('koda', rawTicket);

    service.toTransitionResponse.mockResolvedValue({ ...canonicalTicket, labels: [] });
    for (const [key, variant, input] of cases) {
      const command = registry.get(key, variant);
      if (!command) throw new Error(`Missing command ${key}`);
      const result = await command.execute(command.parse(input));
      expect(result).toMatchObject({ labels: [] });
      expect(command.toResult?.(result)).toMatchObject({ labels: [] });
    }
    expect(service.toTransitionResponse).toHaveBeenCalledTimes(14);
  });
  it('AC-8/9/10: registers and executes gated transition commands', async () => {
    const registry = new ApprovalCommandRegistry();
    const principal = { id: 'agent-1' };
    const loader = { forContext: vi.fn().mockResolvedValue(principal) };
    const resultTicket = { ref: 'AL-1', status: 'VERIFIED' };
    const transitions = {
      verify: vi.fn().mockResolvedValue({ ticket: resultTicket }),
      start: vi.fn().mockResolvedValue({ ticket: resultTicket }),
      fix: vi.fn().mockResolvedValue({ ticket: resultTicket }),
    };
    const service = { toTransitionResponse: vi.fn(async (_slug: string, ticket: unknown) => ticket) };
    new TicketRouteCommands(registry, service as unknown as TicketsService, transitions as unknown as TicketTransitionsService, loader as unknown as ActorPrincipalLoader, allowsAll() as unknown as PermissionService).onModuleInit();
    for (const [key, variant] of [
      ['ticket.transition.verify', 'rest:tickets.verify'],
      ['ticket.transition.start', 'rest:tickets.start'],
      ['ticket.transition.fix', 'rest:tickets.fix'],
    ]) expect(registry.get(key, variant)).toBeDefined();
    const verify = registry.get('ticket.transition.verify', 'rest:tickets.verify');
    if (!verify) throw new Error('Missing verify command');
    const result = await verify.execute(verify.parse({ slug: 'alpha', ref: 'AL-1', body: 'ok' }));
    expect(transitions.verify).toHaveBeenCalledExactlyOnceWith('alpha', 'AL-1', 'ok', principal);
    expect(result).toBe(resultTicket);
    const fix = registry.get('ticket.transition.fix', 'rest:tickets.fix');
    if (!fix) throw new Error('Missing fix command');
    expect(() => fix.parse({ slug: 'alpha', ref: 'AL-1' })).toThrow(ValidationAppException);
    try { fix.parse({ slug: 'alpha', ref: 'AL-1' }); } catch (error) {
      expect(error).toMatchObject({ response: { prefix: 'approvals.invalidInput' } });
    }
  });
  it('AC-8/9: registers and executes the REST assign command with its loaded principal', async () => {
    const registry = new ApprovalCommandRegistry();
    const principal = { id: 'agent-1' };
    const loader = { forContext: vi.fn().mockResolvedValue(principal) };
    const service = {
      softDelete: vi.fn(),
      assign: vi.fn().mockResolvedValue({ ref: 'AL-1' }),
    };
    const commands = new TicketRouteCommands(registry, service as unknown as TicketsService, {} as TicketTransitionsService, loader as unknown as ActorPrincipalLoader, allowsAll() as unknown as PermissionService);
    commands.onModuleInit();

    expect(TICKET_ROUTE_VARIANTS.assign).toBe('rest:tickets.assign');
    const command = registry.get('ticket.assign', 'rest:tickets.assign');
    expect(command).toBeDefined();
    if (!command) throw new Error('Missing assign command');
    const input = { slug: 'alpha', ref: 'AL-1', assignee: { userId: 'cuser1' } };
    const parsed = command.parse(input);
    expect(parsed).toEqual(input);
    await command.execute(parsed);
    expect(service.assign).toHaveBeenCalledExactlyOnceWith('alpha', 'AL-1', { userId: 'cuser1' }, principal);
    expect(loader.forContext).toHaveBeenCalledOnce();
  });

  it('US-005 AC-9/10/11: registers review commands and executes the selected transition with the loaded principal', async () => {
    const registry = new ApprovalCommandRegistry();
    const principal = { id: 'agent-review' };
    const loader = { forContext: vi.fn().mockResolvedValue(principal) };
    const transitions = {
      verifyFix: vi.fn().mockResolvedValue({ ticket: { ref: 'AL-1', status: 'CLOSED' } }),
      close: vi.fn().mockResolvedValue({ ticket: { ref: 'AL-1', status: 'CLOSED' } }),
      reject: vi.fn().mockResolvedValue({ ticket: { ref: 'AL-1', status: 'REJECTED' } }),
    };
    const service = { toTransitionResponse: vi.fn(async (_slug: string, ticket: unknown) => ticket) };
    new TicketRouteCommands(registry, service as unknown as TicketsService, transitions as unknown as TicketTransitionsService, loader as unknown as ActorPrincipalLoader, allowsAll() as unknown as PermissionService).onModuleInit();
    const approve = registry.get('ticket.transition.verify-fix.approve', 'rest:tickets.verify-fix');
    const returning = registry.get('ticket.transition.verify-fix.return', 'rest:tickets.verify-fix');
    expect(approve).toBeDefined();
    expect(returning).toBeDefined();
    expect(registry.get('ticket.transition.close', 'rest:tickets.close')).toBeDefined();
    expect(registry.get('ticket.transition.reject', 'rest:tickets.reject')).toBeDefined();
    if (!approve || !returning) throw new Error('Missing verify-fix command');
    const input = { slug: 'alpha', ref: 'AL-1', body: 'good' };
    expect(await approve.execute(approve.parse(input))).toEqual({ ref: 'AL-1', status: 'CLOSED' });
    expect(await returning.execute(returning.parse(input))).toEqual({ ref: 'AL-1', status: 'CLOSED' });
    expect(transitions.verifyFix).toHaveBeenNthCalledWith(1, 'alpha', 'AL-1', 'good', true, principal);
    expect(transitions.verifyFix).toHaveBeenNthCalledWith(2, 'alpha', 'AL-1', 'good', false, principal);
  });

  it('AC-1/2/3: registers the status update variant for every transition edge and executes start as ticket.update', async () => {
    expect([...TICKET_EDGE_KEYS].sort()).toEqual([
      'ticket.transition.fix',
      'ticket.transition.reject',
      'ticket.transition.start',
      'ticket.transition.stop',
      'ticket.transition.verify',
      'ticket.transition.verify-fix.approve',
      'ticket.transition.verify-fix.return',
    ]);
    const registry = new ApprovalCommandRegistry();
    const principal = { id: 'loaded-agent' };
    const loader = { forContext: vi.fn().mockResolvedValue(principal) };
    const service = {
      findByRef: vi.fn().mockResolvedValue({ id: 't1', projectId: 'p1', ref: 'AL-1', status: 'CREATED' }),
      update: vi.fn().mockResolvedValue({ ref: 'AL-1', status: 'IN_PROGRESS' }),
    };
    new TicketRouteCommands(registry, service as unknown as TicketsService, {} as TicketTransitionsService, loader as unknown as ActorPrincipalLoader, allowsAll() as unknown as PermissionService).onModuleInit();

    for (const key of TICKET_EDGE_KEYS) {
      expect(registry.get(key, TICKET_ROUTE_VARIANTS.updateStatus)).toBeDefined();
    }
    expect(TICKET_ROUTE_VARIANTS.updateStatus).toBe('rest:tickets.update-status');
    const command = registry.get('ticket.transition.start', TICKET_ROUTE_VARIANTS.updateStatus);
    if (!command) throw new Error('Missing status update command');
    const parsed = command.parse({ slug: 'alpha', ref: 'AL-1', patch: { status: 'IN_PROGRESS' } });
    await command.execute(parsed);
    expect(service.update).toHaveBeenCalledExactlyOnceWith('alpha', 'AL-1', { status: 'IN_PROGRESS' }, principal, { gatedEdgeKey: 'ticket.transition.start' });
  });

  it('B1 AC-1/2: a status update revoked of ticket.update after parking writes nothing', async () => {
    const registry = new ApprovalCommandRegistry();
    const principal = { id: 'loaded-agent' };
    const loader = { forContext: vi.fn().mockResolvedValue(principal) };
    const service = {
      findByRef: vi.fn().mockResolvedValue({ id: 't1', projectId: 'p1', ref: 'AL-1', status: 'CREATED' }),
      update: vi.fn().mockResolvedValue({ ref: 'AL-1', status: 'IN_PROGRESS' }),
    };
    // The edge key is still held (so the engine's execution re-check passes); ticket.update was revoked.
    const permissions = { can: vi.fn().mockResolvedValue({ allowed: false, reason: 'not-granted' }) };
    new TicketRouteCommands(registry, service as unknown as TicketsService, {} as TicketTransitionsService,
      loader as unknown as ActorPrincipalLoader, permissions as unknown as PermissionService).onModuleInit();

    const command = registry.get('ticket.transition.start', TICKET_ROUTE_VARIANTS.updateStatus);
    if (!command) throw new Error('Missing status update command');
    const parsed = command.parse({ slug: 'alpha', ref: 'AL-1', patch: { title: 'renamed', status: 'IN_PROGRESS' } });

    await expect(command.execute(parsed)).rejects.toBeInstanceOf(ForbiddenAppException);
    expect(permissions.can).toHaveBeenCalledExactlyOnceWith(principal, 'ticket.update', { projectId: 'p1' });
    expect(service.update).not.toHaveBeenCalled();
  });

  it('B1 AC-3: the status update command checks ticket.update in the ticket\'s project', async () => {
    const registry = new ApprovalCommandRegistry();
    const principal = { id: 'loaded-agent' };
    const loader = { forContext: vi.fn().mockResolvedValue(principal) };
    const service = {
      findByRef: vi.fn().mockResolvedValue({ id: 't1', projectId: 'p7', ref: 'AL-1', status: 'CREATED' }),
      update: vi.fn().mockResolvedValue({ ref: 'AL-1', status: 'IN_PROGRESS' }),
    };
    const permissions = allowsAll();
    new TicketRouteCommands(registry, service as unknown as TicketsService, {} as TicketTransitionsService,
      loader as unknown as ActorPrincipalLoader, permissions as unknown as PermissionService).onModuleInit();

    const command = registry.get('ticket.transition.start', TICKET_ROUTE_VARIANTS.updateStatus);
    if (!command) throw new Error('Missing status update command');
    await command.execute(command.parse({ slug: 'alpha', ref: 'AL-1', patch: { status: 'IN_PROGRESS' } }));
    expect(permissions.can).toHaveBeenCalledExactlyOnceWith(principal, 'ticket.update', { projectId: 'p7' });
  });

  it('B1 AC-4: a plain ticket.update PATCH does not need a second key', async () => {
    const registry = new ApprovalCommandRegistry();
    const principal = { id: 'loaded-agent' };
    const loader = { forContext: vi.fn().mockResolvedValue(principal) };
    const service = {
      findByRef: vi.fn(),
      update: vi.fn().mockResolvedValue({ ref: 'AL-1' }),
    };
    const permissions = allowsAll();
    new TicketRouteCommands(registry, service as unknown as TicketsService, {} as TicketTransitionsService,
      loader as unknown as ActorPrincipalLoader, permissions as unknown as PermissionService).onModuleInit();

    const command = registry.get('ticket.update', TICKET_ROUTE_VARIANTS.update);
    if (!command) throw new Error('Missing update command');
    await command.execute(command.parse({ slug: 'alpha', ref: 'AL-1', patch: { title: 'renamed' } }));
    expect(permissions.can).not.toHaveBeenCalled();
    expect(service.findByRef).not.toHaveBeenCalled();
    expect(service.update).toHaveBeenCalledExactlyOnceWith('alpha', 'AL-1', { title: 'renamed' }, principal, { gatedEdgeKey: null });
  });

  it('AC-8: registers create and update route commands', () => {
    const registry = new ApprovalCommandRegistry();
    const loader = { forContext: vi.fn() };
    const service = { create: vi.fn(), update: vi.fn(), assign: vi.fn(), softDelete: vi.fn() };
    new TicketRouteCommands(registry, service as unknown as TicketsService, {} as TicketTransitionsService, loader as unknown as ActorPrincipalLoader, allowsAll() as unknown as PermissionService).onModuleInit();

    expect(registry.get('ticket.create', 'rest:tickets.create')).toBeDefined();
    expect(registry.get('ticket.update', 'rest:tickets.update')).toBeDefined();
  });

  it('AC-10/11/12: registers, parses and executes rest:tickets.delete', async () => {
    const registry = new ApprovalCommandRegistry();
    const principal = { id: 'a1' };
    const loader = { forContext: vi.fn().mockResolvedValue(principal) };
    const service = { softDelete: vi.fn().mockResolvedValue({ ref: 'AL-1' }) };
    new TicketRouteCommands(registry, service as unknown as TicketsService, {} as TicketTransitionsService, loader as unknown as ActorPrincipalLoader, allowsAll() as unknown as PermissionService).onModuleInit();
    expect(TICKET_ROUTE_VARIANTS.delete).toBe('rest:tickets.delete');
    const command = registry.get('ticket.delete', 'rest:tickets.delete');
    if (!command) throw new Error('Missing command');
    const input = {"slug": "alpha", "ref": "AL-1"};
    expect(command.parse({ ...input, ignored: true })).toEqual(input);
    const result = await command.execute(command.parse(input));
    expect(service.softDelete).toHaveBeenCalledExactlyOnceWith('alpha', 'AL-1', principal);
    expect(loader.forContext).toHaveBeenCalledOnce();
    expect(result).toEqual({ ref: 'AL-1' });
    expect(command.toResult?.(result)).toEqual(result);
    for (const field of Object.keys(input)) {
      const bad = { ...input } as Record<string, unknown>;
      delete bad[field];
      try { command.parse(bad); throw new Error('accepted invalid input'); }
      catch (error) { expect(error).toBeInstanceOf(ValidationAppException); expect(error).toMatchObject({ response: { prefix: 'approvals.invalidInput' } }); }
    }
  });
});
