import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import type { PermissionService } from '../../permissions/permission.service';
import type { CommentDeletePermissions } from './mock-comments.service';
import { mockKey, type MockScope } from './mock-scope';

/** What the caller may delete a comment under, through either door. A workspace key belongs to no project. */
export async function commentDeletePermissions(
  permissions: Pick<PermissionService, 'can'>,
  principal: KodaPrincipal,
  scope: MockScope,
): Promise<CommentDeletePermissions> {
  const context = scope.kind === 'project' ? { projectId: scope.projectId } : {};
  const comment = await permissions.can(principal, mockKey(scope, 'comment'), context);
  const manage = await permissions.can(principal, mockKey(scope, 'manage'), context);
  // `not-owner` is an own-row manager: the service compares the thread's creator.
  const manages = manage.allowed || manage.reason === 'not-owner' ? { canAny: manage.allowed } : undefined;
  return { canComment: comment.allowed, manage: manages };
}
