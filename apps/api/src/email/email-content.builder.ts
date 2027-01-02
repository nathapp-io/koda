import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { PrismaClient } from '../generated/prisma/client';
import { EmailAvailability } from './email-availability';
import { EmailScheduleRow, SkipReason } from './schedule/email-schedule.types';
import { NotificationPreferencesService } from '../notifications/notification-preferences.service';
import { PermissionService } from '../permissions/permission.service';
import { userProjectRole } from '../permissions/membership.queries';
import type { NotificationCategory } from '../notifications/notification.types';

/**
 * Fleet S4b US-002: turns one claimed `EmailSchedule` row into either a skip reason or the template
 * data the notify service renders. The dispatcher never reads a notification itself.
 */
export type EmailContent =
  | { skip: SkipReason }
  | { data: Record<string, unknown>; userId: string | null };

/**
 * Fleet S4b US-002: the notification-email build order — SOURCE_GONE, READ, USER_DISABLED, NO_ACCESS, the
 * `emailAllowed` reason, then the template data. MEMBER_ADDED content belongs to US-004.
 */
@Injectable()
export class EmailContentBuilder {
  constructor(
    private readonly prisma: PrismaService<PrismaClient>,
    private readonly preferences: NotificationPreferencesService,
    private readonly email: EmailAvailability,
    private readonly permissions: PermissionService,
  ) {}

  async build(row: EmailScheduleRow): Promise<EmailContent> {
    if (row.kind === 'MEMBER_ADDED') return this.buildMemberAdded(row);

    if (row.kind !== 'NOTIFICATION' || !row.notificationId) return { skip: 'SOURCE_GONE' };

    const notification = await this.prisma.client.notification.findUnique({
      where: { id: row.notificationId },
      select: { id: true, readAt: true, category: true, title: true, body: true, link: true, projectId: true },
    });
    if (!notification) return { skip: 'SOURCE_GONE' };
    if (notification.readAt) return { skip: 'READ' };

    const user = row.userId
      ? await this.prisma.client.user.findUnique({ where: { id: row.userId }, select: { id: true, disabled: true } })
      : null;
    if (!user || user.disabled) return { skip: 'USER_DISABLED' };

    // Access is checked when the notification is written; the e-mail goes minutes later, or after an outage.
    if (notification.projectId !== null) {
      const keys = await this.permissions.effectiveKeys({ type: 'USER', id: user.id }, { projectId: notification.projectId });
      if (!keys.has('project.read')) return { skip: 'NO_ACCESS' };
    }

    const decision = await this.preferences.emailAllowed(user.id, notification.category as NotificationCategory);
    if (decision.allowed === false) return { skip: decision.reason };

    return {
      data: {
        title: notification.title,
        body: notification.body ?? '',
        url: this.email.webUrl(notification.link),
        prefsUrl: this.email.webUrl('/settings/notifications'),
      },
      userId: user.id,
    };
  }

  /**
   * Fleet S4b US-004 build order: user missing or disabled → USER_DISABLED; project missing or
   * soft-deleted → SOURCE_GONE; no access source in the project → SOURCE_GONE; otherwise the member
   * data.
   *
   * Permissions P1b US-005: the role comes from `userProjectRole` over the
   * user's PROJECT-scope bindings — in the project and
   * `projectId`-null — so a membership that lives only in a binding answers its own legacy role
   * (`ADMIN`/`DEVELOPER`/`VIEWER`) instead of falling through to SOURCE_GONE.
   */
  private async buildMemberAdded(row: EmailScheduleRow): Promise<EmailContent> {
    const user = row.userId
      ? await this.prisma.client.user.findUnique({ where: { id: row.userId }, select: { id: true, disabled: true } })
      : null;
    if (!user || user.disabled) return { skip: 'USER_DISABLED' };

    const projectId = row.projectId;
    if (!projectId) return { skip: 'SOURCE_GONE' };
    const project = await this.prisma.client.project.findUnique({
      where: { id: projectId },
      select: { name: true, slug: true, deletedAt: true },
    });
    if (!project || project.deletedAt) return { skip: 'SOURCE_GONE' };

    const role = await userProjectRole(this.prisma.client, user.id, projectId);
    if (role === null) return { skip: 'SOURCE_GONE' };

    return {
      data: { projectName: project.name, role, url: this.email.webUrl(`/${project.slug}`) },
      userId: user.id,
    };
  }
}
