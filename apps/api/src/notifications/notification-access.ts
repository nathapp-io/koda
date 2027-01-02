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
 * A project's notification needs `project.read` there. A fleet health notice without a project goes to the global
 * admins only, and the same key held globally is what makes one. Any other notification without a project, such as
 * a reminder, is the user's own.
 */
export async function mayStillReceive(
  permissions: Pick<PermissionService, 'effectiveKeys'>, userId: string, subject: NotificationAccessSubject,
): Promise<boolean> {
  if (subject.projectId === null && subject.category !== 'FLEET_HEALTH') return true;
  const scope = subject.projectId === null ? 'global' : { projectId: subject.projectId };
  return (await permissions.effectiveKeys({ type: 'USER', id: userId }, scope)).has('project.read');
}
