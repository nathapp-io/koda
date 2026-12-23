import { JsonResponse } from '@nathapp/nestjs-common';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import type { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import type { UserPrincipal } from '../../auth/principal/koda-principal.types';
import type { PermissionService } from '../../permissions/permission.service';
import { MockApprovalController } from './mock-approval.controller';
import type { MockManageService } from './mock-manage.service';
import type { MockReadService } from './mock-read.service';
import { MockException } from './mock.exception';

const ctx = { project: { id: 'p1', slug: 'web' } };
const DTO = { id: 'm1', approvedVersion: 2 };
const USER = { id: 'u1', actorType: 'user' } as unknown as UserPrincipal;
const ACTOR = { type: 'USER', id: 'u1' };

describe('MockApprovalController', () => {
  function build() {
    const order: string[] = [];
    const reads = {
      requireVisibleMock: vi.fn(async () => { order.push('visible'); }),
      get: vi.fn(async () => { order.push('read'); return DTO; }),
    };
    const run = vi.fn(async () => { order.push('gate'); return { status: 'executed' } as unknown; });
    const manage = {
      assertCanApprove: vi.fn(async () => { order.push('precheck'); }),
      assertCanWithdraw: vi.fn(async () => { order.push('precheck'); return 2; }),
    };
    const permissions = { can: vi.fn().mockResolvedValue({ allowed: true, reason: 'granted' }) };
    const controller = new MockApprovalController(
      reads as unknown as MockReadService,
      { run } as unknown as ApprovalRouteGate,
      manage as unknown as MockManageService,
      permissions as unknown as PermissionService,
    );
    const approve = () => controller.approve('m1', { version: 2 }, ctx, USER);
    const withdraw = () => controller.withdraw('m1', ctx, USER);
    return { order, reads, run, manage, permissions, approve, withdraw };
  }

  it('approve asks the gate, then answers the current mock', async () => {
    const { approve, run, reads, order } = build();

    expect(await approve()).toEqual(JsonResponse.Ok(DTO));
    expect(run).toHaveBeenCalledExactlyOnceWith({
      key: 'mock.approve', variant: 'rest:mocks.approve', projectId: 'p1',
      input: { slug: 'web', projectId: 'p1', mockId: 'm1', version: 2 },
    });
    expect(reads.get).toHaveBeenCalledWith('p1', 'm1');
    expect(order).toEqual(['visible', 'precheck', 'gate', 'read']);
  });

  it('withdraw freezes the version approved now into the request, then answers the current mock', async () => {
    const { withdraw, run, order } = build();

    expect(await withdraw()).toEqual(JsonResponse.Ok(DTO));
    expect(run).toHaveBeenCalledExactlyOnceWith({
      key: 'mock.approve', variant: 'rest:mocks.withdraw', projectId: 'p1',
      input: { slug: 'web', projectId: 'p1', mockId: 'm1', version: 2 },
    });
    expect(order).toEqual(['visible', 'precheck', 'gate', 'read']);
  });

  it('answers 404 for a mock of a hidden thread before any gate call', async () => {
    const { approve, withdraw, run, reads } = build();
    reads.requireVisibleMock.mockRejectedValue(new MockException(404, 'mocks.notFound'));

    await expect(approve()).rejects.toMatchObject({ prefix: 'mocks.notFound' });
    await expect(withdraw()).rejects.toMatchObject({ prefix: 'mocks.notFound' });
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    [{ allowed: true, reason: 'granted' }, true],
    [{ allowed: false, reason: 'not-owner' }, false],
  ])('prechecks with canAny from the permission read (%o)', async (decision, canAny) => {
    const { approve, withdraw, manage, permissions } = build();
    permissions.can.mockResolvedValue(decision);

    await approve();
    await withdraw();

    expect(permissions.can).toHaveBeenCalledWith(USER, 'mock.approve', { projectId: 'p1' });
    expect(manage.assertCanApprove).toHaveBeenCalledExactlyOnceWith(ACTOR, 'p1', 'm1', 2, canAny);
    expect(manage.assertCanWithdraw).toHaveBeenCalledExactlyOnceWith(ACTOR, 'p1', 'm1', canAny);
  });

  it('opens no request for a change the precheck refuses', async () => {
    const { approve, withdraw, manage, run } = build();
    manage.assertCanApprove.mockRejectedValue(new MockException(409, 'mocks.archived'));
    manage.assertCanWithdraw.mockRejectedValue(new MockException(409, 'mocks.notApproved'));

    await expect(approve()).rejects.toMatchObject({ prefix: 'mocks.archived' });
    await expect(withdraw()).rejects.toMatchObject({ prefix: 'mocks.notApproved' });
    expect(run).not.toHaveBeenCalled();
  });

  it('turns a pending outcome into ApprovalPending', async () => {
    const { approve, withdraw, run, reads } = build();
    run.mockResolvedValue({ status: 'pending', request: { id: 'approval1' } });

    await expect(approve()).rejects.toBeInstanceOf(ApprovalPending);
    await expect(withdraw()).rejects.toBeInstanceOf(ApprovalPending);
    expect(reads.get).not.toHaveBeenCalled();
  });
});
