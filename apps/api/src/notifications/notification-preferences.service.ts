import { Inject, Injectable } from '@nestjs/common';
import { PrismaClient } from '../generated/prisma/client';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { IPreferenceService, PREFERENCE_SERVICE } from '@nathapp/nestjs-notify';
import { EmailAvailability } from '../email/email-availability';
import { AuditRecorder } from '../audit/audit-recorder.service';
import { KODA_TENANT_ID } from '../email/koda-tenant';
import { TelegramConnections } from '../telegram/telegram-connections';
import {
  EMAIL_CATEGORY_DEFAULTS, NOTIFICATION_CATEGORIES, NotificationCategory, NotificationChannelValue,
  TELEGRAM_CATEGORY_DEFAULTS,
} from './notification.types';

export interface PreferenceItem {
  category: NotificationCategory;
  inApp: boolean;
  email: boolean;
  telegram: boolean;
}

export interface PreferencesView {
  emailAvailable: boolean;
  emailEnabled: boolean;
  /** A chat is connected and a bot token is configured, so the telegram boxes can be switched. */
  telegramConnected: boolean;
  items: readonly PreferenceItem[];
}

export interface PreferencesChange {
  emailEnabled?: boolean;
  items?: ReadonlyArray<{ category: NotificationCategory; inApp?: boolean; email?: boolean; telegram?: boolean }>;
}

export type EmailDecision = { allowed: true } | { allowed: false; reason: 'EMAIL_OFF' | 'CATEGORY_OFF' };

const IN_APP = 'in_app';
const EMAIL = 'email';
const TELEGRAM = 'telegram';

/**
 * Fleet S4a D503 + S4b §3.1: in-app switches in `NotificationCategoryPreference`; the email master switch is
 * nestjs-notify's `NotificationPreference` `(userId, KODA_TENANT_ID, 'email')`; email per-category defaults are
 * `EMAIL_CATEGORY_DEFAULTS`. A missing row means on (in-app) / per-default (email).
 *
 * operator-telegram US-005: telegram is a third channel in the same table, defaulted by
 * `TELEGRAM_CATEGORY_DEFAULTS`, and there is no master switch: a chat is connected or it is not.
 */
@Injectable()
export class NotificationPreferencesService {
  constructor(
    private readonly prisma: PrismaService<PrismaClient>,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    @Inject(PREFERENCE_SERVICE) private readonly packagePrefs: IPreferenceService,
    private readonly email: EmailAvailability,
    private readonly audit: AuditRecorder,
    private readonly telegram: TelegramConnections,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  /** Throws on a read failure: the producer's outbox retry is safer than notifying someone who opted out. */
  async disabledUserIds(userIds: readonly string[], category: NotificationCategory, channel: NotificationChannelValue): Promise<ReadonlySet<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await this.db.notificationCategoryPreference.findMany({
      where: { userId: { in: [...userIds] }, category, channel, enabled: false },
      select: { userId: true },
    });
    return new Set(rows.map((r) => r.userId));
  }

  /** Availability, the master switch, whether a chat is connected, and every category's three channels. */
  async list(userId: string): Promise<PreferencesView> {
    const [categoryRows, masterRows, connected] = await Promise.all([
      this.db.notificationCategoryPreference.findMany({
        where: { userId, channel: { in: [IN_APP, EMAIL, TELEGRAM] } },
        select: { category: true, channel: true, enabled: true },
      }),
      this.db.notificationPreference.findMany({
        where: { userId, tenantId: KODA_TENANT_ID, channel: EMAIL },
        select: { enabled: true },
      }),
      this.telegram.connectedUserIds([userId]),
    ]);
    const inApp = new Map(categoryRows.filter((r) => r.channel === IN_APP).map((r) => [r.category, r.enabled]));
    const email = new Map(categoryRows.filter((r) => r.channel === EMAIL).map((r) => [r.category, r.enabled]));
    const telegram = new Map(categoryRows.filter((r) => r.channel === TELEGRAM).map((r) => [r.category, r.enabled]));
    const items = NOTIFICATION_CATEGORIES.map((category) => ({
      category,
      inApp: inApp.get(category) ?? true,
      email: email.get(category) ?? EMAIL_CATEGORY_DEFAULTS[category],
      telegram: telegram.get(category) ?? TELEGRAM_CATEGORY_DEFAULTS[category],
    }));
    const master = masterRows[0];
    return {
      emailAvailable: this.email.configured,
      emailEnabled: master ? master.enabled : true,
      telegramConnected: connected.has(userId),
      items,
    };
  }

  /** Writes only the supplied fields: the master switch through the package service, each item per channel. */
  async update(userId: string, change: PreferencesChange): Promise<void> {
    const items = change.items ?? [];
    const fields = new Set<string>();
    if (change.emailEnabled !== undefined) fields.add('emailEnabled');
    for (const item of items) {
      if (item.inApp !== undefined) fields.add(`${item.category}.inApp`);
      if (item.email !== undefined) fields.add(`${item.category}.email`);
      if (item.telegram !== undefined) fields.add(`${item.category}.telegram`);
    }
    await this.audit.audited(async () => {
      if (change.emailEnabled !== undefined) {
        await this.packagePrefs.updatePreference(userId, KODA_TENANT_ID, EMAIL, change.emailEnabled);
      }
      if (items.length === 0) return;
      await this.txManager.run(async () => {
        const client = this.txnClient();
        for (const item of items) {
          if (item.inApp !== undefined) await this.upsertCategory(client, userId, item.category, IN_APP, item.inApp);
          if (item.email !== undefined) await this.upsertCategory(client, userId, item.category, EMAIL, item.email);
          if (item.telegram !== undefined) await this.upsertCategory(client, userId, item.category, TELEGRAM, item.telegram);
        }
      });
    }, () => fields.size === 0 ? [] : [{
      key: 'notification.preference.update',
      resourceType: 'user',
      resourceId: userId,
      projectId: null,
      summary: `fields: ${[...fields].sort().join(', ')}`,
    }]);
  }

  /** The transactional Prisma client when one is open; otherwise the global one. */
  private txnClient(): PrismaClient {
    return this.txManager.getClient<PrismaClient>() ?? this.db;
  }

  /** The users for whom both the master switch and the category's email switch are on. */
  async emailAllowedUserIds(userIds: readonly string[], category: NotificationCategory): Promise<ReadonlySet<string>> {
    if (userIds.length === 0) return new Set();
    const ids = [...userIds];
    const [masterRows, categoryRows] = await Promise.all([
      this.db.notificationPreference.findMany({
        where: { userId: { in: ids }, tenantId: KODA_TENANT_ID, channel: EMAIL },
        select: { userId: true, enabled: true },
      }),
      this.db.notificationCategoryPreference.findMany({
        where: { userId: { in: ids }, category, channel: EMAIL },
        select: { userId: true, enabled: true },
      }),
    ]);
    const master = new Map(masterRows.map((r) => [r.userId, r.enabled]));
    const categoryPref = new Map(categoryRows.map((r) => [r.userId, r.enabled]));
    const allowed = new Set<string>();
    for (const id of ids) {
      if (master.get(id) === false) continue;
      const on = categoryPref.get(id) ?? EMAIL_CATEGORY_DEFAULTS[category];
      if (on) allowed.add(id);
    }
    return allowed;
  }

  /**
   * operator-telegram US-005: the users of those given who have a chat and have the category on for
   * Telegram. There is no master switch, and a user who is not connected gets nothing whatever the
   * category says. A category that is off in-app creates no notification, so no caller has to ask.
   */
  async telegramAllowedUserIds(userIds: readonly string[], category: NotificationCategory): Promise<ReadonlySet<string>> {
    if (userIds.length === 0) return new Set();
    const ids = [...userIds];
    const [connected, categoryRows] = await Promise.all([
      this.telegram.connectedUserIds(ids),
      this.db.notificationCategoryPreference.findMany({
        where: { userId: { in: ids }, category, channel: TELEGRAM },
        select: { userId: true, enabled: true },
      }),
    ]);
    const explicit = new Map(categoryRows.map((r) => [r.userId, r.enabled]));
    const allowed = new Set<string>();
    for (const id of ids) {
      if (!connected.has(id)) continue;
      if (explicit.get(id) ?? TELEGRAM_CATEGORY_DEFAULTS[category]) allowed.add(id);
    }
    return allowed;
  }

  /** Why one user's email for one category is or is not allowed; EMAIL_OFF outranks CATEGORY_OFF. */
  async emailAllowed(userId: string, category: NotificationCategory): Promise<EmailDecision> {
    const [masterRows, categoryRows] = await Promise.all([
      this.db.notificationPreference.findMany({
        where: { userId, tenantId: KODA_TENANT_ID, channel: EMAIL },
        select: { enabled: true },
      }),
      this.db.notificationCategoryPreference.findMany({
        where: { userId, category, channel: EMAIL },
        select: { enabled: true },
      }),
    ]);
    if (masterRows[0]?.enabled === false) return { allowed: false, reason: 'EMAIL_OFF' };
    const categoryOn = categoryRows[0] ? categoryRows[0].enabled : EMAIL_CATEGORY_DEFAULTS[category];
    if (!categoryOn) return { allowed: false, reason: 'CATEGORY_OFF' };
    return { allowed: true };
  }

  private async upsertCategory(client: PrismaClient, userId: string, category: NotificationCategory, channel: string, enabled: boolean): Promise<void> {
    await client.notificationCategoryPreference.upsert({
      where: { userId_category_channel: { userId, category, channel } },
      create: { userId, category, channel, enabled },
      update: { enabled },
    });
  }
}
