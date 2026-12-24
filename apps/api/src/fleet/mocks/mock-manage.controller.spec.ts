import { JsonResponse } from '@nathapp/nestjs-common';
import type { UserPrincipal } from '../../auth/principal/koda-principal.types';
import type { PermissionService } from '../../permissions/permission.service';
import { MockManageController } from './mock-manage.controller';
import type { MockManageService } from './mock-manage.service';
import type { MockReadService } from './mock-read.service';
import { MockException } from './mock.exception';

const ctx = { project: { id: 'p1', slug: 'web' } };
const DTO = { id: 'm1' };
const USER = { id: 'u1', actorType: 'user' } as unknown as UserPrincipal;
const ACTOR = { type: 'USER', id: 'u1' };

describe('MockManageController', () => {
  function build() {
    const order: string[] = [];
    const reads = {
      requireVisibleMock: vi.fn(async () => { order.push('visible'); }),
      get: vi.fn(async () => { order.push('read'); return DTO; }),
    };
    const change = () => vi.fn(async () => { order.push('change'); });
    const manage = { rename: change(), archive: change(), restore: change(), remove: change(), setTargets: change() };
    const permissions = { can: vi.fn().mockResolvedValue({ allowed: true, reason: 'granted' }) };
    const controller = new MockManageController(
      reads as unknown as MockReadService,
      manage as unknown as MockManageService,
      permissions as unknown as PermissionService,
    );
    return { order, reads, manage, permissions, controller };
  }

  it.each([
    [{ allowed: true, reason: 'granted' }, true],
    [{ allowed: false, reason: 'not-owner' }, false],
  ])('passes canAny from the permission read (%o)', async (decision, canAny) => {
    const { controller, manage, permissions } = build();
    permissions.can.mockResolvedValue(decision);

    await controller.rename('m1', { title: 'New' }, ctx, USER);
    await controller.archive('m1', ctx, USER);
    await controller.restore('m1', ctx, USER);
    await controller.remove('m1', ctx, USER);
    await controller.setTargets('m1', { repoIds: ['r1'] }, ctx, USER);

    expect(permissions.can).toHaveBeenCalledWith(USER, 'mock.manage', { projectId: 'p1' });
    expect(manage.rename).toHaveBeenCalledExactlyOnceWith(ACTOR, { kind: 'project', projectId: 'p1' }, 'm1', 'New', canAny);
    expect(manage.setTargets).toHaveBeenCalledExactlyOnceWith(ACTOR, 'p1', 'm1', ['r1'], canAny);
    for (const method of [manage.archive, manage.restore, manage.remove]) {
      expect(method).toHaveBeenCalledExactlyOnceWith(ACTOR, { kind: 'project', projectId: 'p1' }, 'm1', canAny);
    }
  });

  it('answers the current mock after a change, and nothing after a delete', async () => {
    const { controller, order } = build();

    expect(await controller.archive('m1', ctx, USER)).toEqual(JsonResponse.Ok(DTO));
    expect(order).toEqual(['visible', 'change', 'read']);
    order.length = 0;

    expect(await controller.remove('m1', ctx, USER)).toBeUndefined();
    expect(order).toEqual(['visible', 'change']);
  });

  it('changes nothing for a mock of a hidden thread', async () => {
    const { controller, reads, manage } = build();
    reads.requireVisibleMock.mockRejectedValue(new MockException(404, 'mocks.notFound'));

    await expect(controller.rename('m1', { title: 'New' }, ctx, USER)).rejects.toMatchObject({ prefix: 'mocks.notFound' });
    await expect(controller.remove('m1', ctx, USER)).rejects.toMatchObject({ prefix: 'mocks.notFound' });
    expect(manage.rename).not.toHaveBeenCalled();
    expect(manage.remove).not.toHaveBeenCalled();
  });
});
