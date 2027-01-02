import type { PermissionService } from '../permissions/permission.service';
import type { NotificationCategory } from './notification.types';

/** What decides who may still receive a notification that waited. */
export interface NotificationAccessSubject {
  projectId: string | null;
  category: NotificationCategory;
}

/**
 * Whether the user may still be told this. Access is checked when a notification is written, and it is sent later:
 * seconds for Telegram, minutes for e-mail, and much longer after an outage.
 *
 * A project's notification needs `project.read` there. One without a project, such as a fleet health notice or
 * an approval request, went to the global admins only, and needs the same key held globally. A reminder is the user's
 * own and needs nothing. A new category is checked until it is named here.
 */
export async function mayStillReceive(
  permissions: Pick<PermissionService, 'effectiveKeys'>, userId: string, subject: NotificationAccessSubject,
): Promise<boolean> {
  if (subject.projectId === null && subject.category === 'REMINDERS') return true;
  const scope = subject.projectId === null ? 'global' : { projectId: subject.projectId };
  return (await permissions.effectiveKeys({ type: 'USER', id: userId }, scope)).has('project.read');
}
