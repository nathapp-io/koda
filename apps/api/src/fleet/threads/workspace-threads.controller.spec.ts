import { Test, type TestingModule } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { ValidationPipe } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { GlobalExceptionsFilter } from '@nathapp/nestjs-common';
import { WorkspaceThreadsController } from './workspace-threads.controller';
import { WorkspaceThreadsService } from './workspace-threads.service';
import { PermissionService } from '../../permissions/permission.service';
import { validateCreateWorkspaceThread } from './thread-input';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import type { Mock } from 'vitest';

// Principal injection reads request.user, as CombinedAuthGuard does in production.
describe('WorkspaceThreadsController list status (US-004)', () => {
  const controller = (threads: { list: ReturnType<typeof vi.fn> }) => new WorkspaceThreadsController(threads as unknown as WorkspaceThreadsService, {} as unknown as ApprovalRouteGate);
  const principal = { actorType: 'user', id: 'u1' } as never;

  it.each([{ q: ['bad'] }, { q: 'a'.repeat(101) }, { size: '101' }, { page: '0' }, { status: 'all' }, { scope: 'other' }])(
    'rejects malformed history filters %j', async query => {
      await expect(controller({ list: vi.fn() }).history(query, principal)).rejects.toMatchObject({ prefix: 'threads.input' });
    },
  );

  it('AC-11: accepts CLOSED and passes it to WorkspaceThreadsService.list', async () => {
    const threads = { list: vi.fn().mockResolvedValue([]) };
    await controller(threads).list({ status: 'CLOSED' }, principal);
    expect(threads.list).toHaveBeenCalledWith('u1', 'CLOSED', 0, 20);
  });

  it('AC-12: rejects OPEN with threads.input', async () => {
    await expect(controller({ list: vi.fn() }).list({ status: 'OPEN' }, principal)).rejects.toMatchObject({ prefix: 'threads.input' });
  });
});

describe('WorkspaceThreadsController gated stop', () => {
  it('AC-8: pre-reads the owned thread and gates stop in its home project', async () => {
    const thread = { id: 't1', projectId: 'p1' };
    const service = { requireOwnedThread: vi.fn().mockResolvedValue(thread), stop: vi.fn() };
    const routeGate = { run: vi.fn().mockResolvedValue({ status: 'executed', result: {} }) };
    const controller = new WorkspaceThreadsController(service as unknown as WorkspaceThreadsService, routeGate as unknown as ApprovalRouteGate);
    const principal = { actorType: 'agent', id: 'a1' } as never;

    await controller.stop('t1', principal);

    expect(service.requireOwnedThread).toHaveBeenCalledWith('a1', 't1');
    expect(routeGate.run).toHaveBeenCalledWith({ key: 'thread.stop', variant: 'rest:workspace-threads.stop', projectId: 'p1', input: { id: 't1' } });
  });

  it('AC-8: refuses a confirmed stop that names an expected job without an expected turn', async () => {
    const service = { requireOwnedThread: vi.fn(), stop: vi.fn() };
    const routeGate = { run: vi.fn() };
    const controller = new WorkspaceThreadsController(service as unknown as WorkspaceThreadsService, routeGate as unknown as ApprovalRouteGate);

    await expect(controller.stop('t1', { actorType: 'user', id: 'u1' } as never, 'j1', undefined))
      .rejects.toMatchObject({ prefix: 'threads.input', httpStatus: 400 });
    expect(routeGate.run).not.toHaveBeenCalled();
  });

  it('AC-9: refuses an expected id longer than 200 characters', async () => {
    const service = { requireOwnedThread: vi.fn(), stop: vi.fn() };
    const routeGate = { run: vi.fn() };
    const controller = new WorkspaceThreadsController(service as unknown as WorkspaceThreadsService, routeGate as unknown as ApprovalRouteGate);

    await expect(controller.stop('t1', { actorType: 'user', id: 'u1' } as never, 'j'.repeat(201), 'turn1'))
      .rejects.toMatchObject({ prefix: 'threads.input', httpStatus: 400 });
    await expect(controller.stop('t1', { actorType: 'user', id: 'u1' } as never, 'j1', 't'.repeat(201)))
      .rejects.toMatchObject({ prefix: 'threads.input', httpStatus: 400 });
    expect(routeGate.run).not.toHaveBeenCalled();
  });

  it('AC-10: a confirmed stop passes the expected ids to the route gate', async () => {
    const thread = { id: 't1', projectId: 'p1' };
    const service = { requireOwnedThread: vi.fn().mockResolvedValue(thread), stop: vi.fn() };
    const routeGate = { run: vi.fn().mockResolvedValue({ status: 'executed', result: {} }) };
    const controller = new WorkspaceThreadsController(service as unknown as WorkspaceThreadsService, routeGate as unknown as ApprovalRouteGate);

    await controller.stop('t1', { actorType: 'user', id: 'u1' } as never, 'j1', 'turn1');

    expect(routeGate.run).toHaveBeenCalledWith({
      key: 'thread.stop', variant: 'rest:workspace-threads.stop', projectId: 'p1',
      input: { id: 't1', expectedJobId: 'j1', expectedTurnId: 'turn1' },
    });
  });
});
describe('WorkspaceThreadsController gated message send', () => {
  it('AC-6: preserves the 200 duplicate response and omits the deduplicated flag', async () => {
    const message = { id: 'm1', content: 'hello' };
    const response = { status: vi.fn() };
    const routeGate = { run: vi.fn().mockResolvedValue({ status: 'executed', result: { message, jobId: null, deduplicated: true } }) };
    const controller = new WorkspaceThreadsController({} as WorkspaceThreadsService, routeGate as unknown as ApprovalRouteGate);

    const result = await controller.send('t1', { text: 'hello', clientMessageId: 'c1' }, { actorType: 'agent', id: 'a1' } as never, response);

    expect(routeGate.run).toHaveBeenCalledWith({ key: 'thread.workspace.message.send', variant: 'rest:workspace-threads.message', projectId: null, input: { id: 't1', message: { text: 'hello', clientMessageId: 'c1' } } });
    expect(response.status).toHaveBeenCalledWith(200);
    expect(result).toEqual(expect.objectContaining({ data: { message, jobId: null } }));
    expect(result).not.toEqual(expect.objectContaining({ data: expect.objectContaining({ deduplicated: true }) }));
  });

  it('thread-steer US-005: gates the message discard under the workspace send key and answers the discarded message', async () => {
    const message = { id: 'm1', status: 'discarded' };
    const routeGate = { run: vi.fn().mockResolvedValue({ status: 'executed', result: { message } }) };
    const controller = new WorkspaceThreadsController({} as WorkspaceThreadsService, routeGate as unknown as ApprovalRouteGate);

    const result = await controller.discardMessage('t1', 'm1', { actorType: 'user', id: 'u1' } as never);

    expect(routeGate.run).toHaveBeenCalledWith({
      key: 'thread.workspace.message.send', variant: 'rest:workspace-threads.message-discard', projectId: null,
      input: { id: 't1', messageId: 'm1' },
    });
    expect(result).toEqual(expect.objectContaining({ data: { message } }));
  });

  it('thread-steer US-005: routes a pending discard to the approval request', async () => {
    const routeGate = { run: vi.fn().mockResolvedValue({ status: 'pending', request: { id: 'approval1' } }) };
    const controller = new WorkspaceThreadsController({} as WorkspaceThreadsService, routeGate as unknown as ApprovalRouteGate);

    await expect(controller.discardMessage('t1', 'm1', { actorType: 'user', id: 'u1' } as never)).rejects.toBeInstanceOf(ApprovalPending);
  });
});

describe('workspace POST body whitelist', () => {
  let app: NestFastifyApplication;
  let module: TestingModule;
  let service: { create: Mock<(principal: unknown, dto: unknown) => Promise<unknown>> };
  beforeEach(async () => {
    service = { create: vi.fn(async (_principal, dto) => validateCreateWorkspaceThread(dto as Parameters<typeof validateCreateWorkspaceThread>[0])) };
    module = await Test.createTestingModule({
      controllers: [WorkspaceThreadsController],
      providers: [
        { provide: WorkspaceThreadsService, useValue: service },
        { provide: ApprovalRouteGate, useValue: { run: vi.fn(async (call: { input: { thread: unknown } }) => ({ status: 'executed', result: await service.create({ actorType: 'user', id: 'u', role: 'MEMBER' }, call.input.thread) })) } },
        // US-003: the routes carry `RequiresGuard`, which reads the global PermissionService.
        { provide: PermissionService, useValue: { can: vi.fn(async () => ({ allowed: true, reason: 'granted' })) } },
      ],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useGlobalFilters(new GlobalExceptionsFilter(app.get(HttpAdapterHost)));
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.getHttpAdapter().getInstance().addHook('preHandler', async (req) => { (req as { user?: unknown }).user = { actorType: 'user', id: 'u', role: 'MEMBER' }; });
    await app.init(); await app.getHttpAdapter().getInstance().ready();
  });
  afterEach(async () => { await app?.close(); });
  it('AC-5: retains repoId for domain validation', async () => {
    const res = await app.inject({ method: 'POST', url: '/threads', payload: { title: 't', backend: { kind: 'native' }, repoId: 'r1' } });
    expect(res.statusCode).toBe(400);
  });
});
