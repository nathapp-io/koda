import { NotFoundAppException } from '@nathapp/nestjs-common';
import type { UserPrincipal } from '../../auth/principal/koda-principal.types';
import type { PermissionService } from '../../permissions/permission.service';
import type { MockCommentSendService } from './mock-comment-send.service';
import type { MockCommentsService } from './mock-comments.service';
import type { MockManageService } from './mock-manage.service';
import type { MockReadService } from './mock-read.service';
import { WorkspaceMockCommentsController } from './workspace-mock-comments.controller';
import type { WorkspaceMockDoor } from './workspace-mock-door';
import { WorkspaceMockManageController } from './workspace-mock-manage.controller';
import { WorkspaceMocksController } from './workspace-mocks.controller';

const USER = { id: 'u1', actorType: 'user' } as unknown as UserPrincipal;
const ACTOR = { type: 'USER', id: 'u1' };
const SCOPE = { kind: 'workspace', userId: 'u1' };

/** The three controllers over a door that refuses: nothing behind it may be reached. */
function build() {
  const hidden = new NotFoundAppException({}, 'mocks.notFound');
  const door = {
    thread: vi.fn().mockResolvedValue(SCOPE),
    mock: vi.fn().mockResolvedValue(SCOPE),
    comment: vi.fn().mockResolvedValue(SCOPE),
  };
  const spies = () => new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
    get: (target, name: string) => (target[name] ??= vi.fn().mockResolvedValue({})),
  });
  const reads = spies();
  const comments = spies();
  const sender = spies();
  const manage = spies();
  const permissions = { can: vi.fn().mockResolvedValue({ allowed: true, reason: 'granted' }) };
  const asDoor = door as unknown as WorkspaceMockDoor;
  const asReads = reads as unknown as MockReadService;
  const mocks = new WorkspaceMocksController(asDoor, asReads);
  const commenting = new WorkspaceMockCommentsController(
    asDoor, asReads, comments as unknown as MockCommentsService, sender as unknown as MockCommentSendService,
    permissions as unknown as PermissionService,
  );
  const managing = new WorkspaceMockManageController(asDoor, asReads, manage as unknown as MockManageService);
  const calls: (() => Promise<unknown>)[] = [
    () => mocks.list('t1', USER),
    () => mocks.get('t1', 'm1', USER),
    () => mocks.content('t1', 'm1', '1', USER, {} as never),
    () => commenting.list('t1', 'm1', USER),
    () => commenting.create('t1', 'm1', { version: 1, body: 'b' } as never, USER),
    () => commenting.send('t1', 'm1', {}, USER),
    () => commenting.edit('t1', 'm1', 'c1', { body: 'b' }, USER),
    () => commenting.remove('t1', 'm1', 'c1', USER),
    () => commenting.setResolved('t1', 'm1', 'c1', { resolved: true }, USER),
    () => managing.rename('t1', 'm1', { title: 'New' }, USER),
    () => managing.archive('t1', 'm1', USER),
    () => managing.restore('t1', 'm1', USER),
    () => managing.remove('t1', 'm1', USER),
  ];
  const refuse = () => [door.thread, door.mock, door.comment].forEach((check) => check.mockRejectedValue(hidden));
  const behind = () => [reads, comments, sender, manage].flatMap((service) => Object.keys(service).map((name) => service[name]));
  return { door, reads, comments, sender, manage, permissions, mocks, commenting, managing, calls, refuse, behind, hidden };
}

describe('the workspace mock controllers', () => {
  it('reach no service when the door refuses, on any route', async () => {
    const { calls, refuse, behind, permissions, hidden } = build();
    refuse();

    for (const call of calls) await expect(call()).rejects.toBe(hidden);

    for (const spy of behind()) expect(spy).not.toHaveBeenCalled();
    expect(permissions.can).not.toHaveBeenCalled();
  });

  it('hand each manage call to the service under the workspace scope, with no any-row authority', async () => {
    const { managing, manage, door } = build();

    await managing.rename('t1', 'm1', { title: 'New' }, USER);
    await managing.archive('t1', 'm1', USER);
    await managing.restore('t1', 'm1', USER);
    await managing.remove('t1', 'm1', USER);

    expect(door.mock).toHaveBeenCalledWith('u1', 't1', 'm1');
    expect(manage['rename']).toHaveBeenCalledExactlyOnceWith(ACTOR, SCOPE, 'm1', 'New', false);
    for (const method of ['archive', 'restore', 'remove']) {
      expect(manage[method]).toHaveBeenCalledExactlyOnceWith(ACTOR, SCOPE, 'm1', false);
    }
  });

  it('delete a comment under the workspace keys, asked with no project', async () => {
    const { commenting, comments, permissions, door } = build();

    await commenting.remove('t1', 'm1', 'c1', USER);

    expect(door.comment).toHaveBeenCalledWith('u1', 't1', 'm1', 'c1');
    expect(permissions.can.mock.calls).toEqual([[USER, 'mock.workspace.comment', {}], [USER, 'mock.workspace.manage', {}]]);
    expect(comments['remove']).toHaveBeenCalledWith(ACTOR, SCOPE, 'c1', { canComment: true, manage: { canAny: true } });
  });

  it('send under the workspace scope, narrowed to the caller with mine', async () => {
    const { commenting, sender } = build();

    await commenting.send('t1', 'm1', { mine: true }, USER);

    expect(sender['send']).toHaveBeenCalledExactlyOnceWith(SCOPE, 'm1', { mine: true, actor: ACTOR });
  });
});
