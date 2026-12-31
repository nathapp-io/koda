import { EMAIL_CATEGORY_DEFAULTS } from './notification.types';
import { NotificationPreferencesService, PreferencesView } from './notification-preferences.service';

interface Row {
  userId: string;
  tenantId?: string;
  category?: string;
  channel?: string;
  enabled?: boolean;
}

/** Minimal filter over the fake rows: handles a scalar and a Prisma `{ in: [...] }` equality. */
function matchWhere(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    const value = (row as unknown as Record<string, unknown>)[key];
    if (condition !== null && typeof condition === 'object' && 'in' in (condition as Record<string, unknown>)) {
      return (condition as { in: readonly unknown[] }).in.includes(value);
    }
    return value === condition;
  });
}

function setup(rows: { master?: Row[]; category?: Row[]; connected?: readonly string[] } = {}) {
  const masterRows = rows.master ?? [];
  const categoryRows = rows.category ?? [];
  const notificationCategoryPreference = {
    findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => categoryRows.filter((r) => matchWhere(r, where))),
    upsert: vi.fn().mockResolvedValue({}),
  };
  const notificationPreference = {
    findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => masterRows.filter((r) => matchWhere(r, where))),
  };
  const txManager = { run: vi.fn((fn: () => Promise<unknown>) => fn()), getClient: vi.fn(), isInTransaction: vi.fn(() => false) };
  const packagePrefs = {
    getPreferences: vi.fn(async () => []),
    updatePreference: vi.fn(async () => ({})),
    isChannelEnabled: vi.fn(async () => true),
  };
  const email = { configured: true };
  const audit = {
    // The real signature: `audited(fn, entriesOf)`; only the second argument is read by the AC-7 test.
    audited: vi.fn(async (fn: () => Promise<unknown>, _entriesOf?: (result: unknown) => unknown) => fn()),
    record: vi.fn(async () => undefined),
  };
  // operator-telegram US-005: `TelegramConnections` answers the connected users of the ones asked about.
  const telegram = {
    connectedUserIds: vi.fn(async (userIds: readonly string[]) => new Set((rows.connected ?? []).filter((id) => userIds.includes(id)))),
  };
  const service = new NotificationPreferencesService(
    { client: { notificationCategoryPreference, notificationPreference } } as never,
    txManager as never,
    packagePrefs as never,
    email as never,
    audit as never,
    telegram as never,
  );
  return { service, notificationCategoryPreference, notificationPreference, packagePrefs, txManager, email, audit, telegram };
}

const emailsOf = (view: PreferencesView): Record<string, boolean> =>
  Object.fromEntries(view.items.map((item) => [item.category, item.email]));

const telegramOf = (view: PreferencesView): Record<string, boolean> =>
  Object.fromEntries(view.items.map((item) => [item.category, item.telegram]));

describe('NotificationPreferencesService (S4a §2.1, D503)', () => {
  it('returns the users who switched the category off on the channel', async () => {
    const { service, notificationCategoryPreference } = setup({ category: [{ userId: 'u2', category: 'WATCHED_ACTIVITY', channel: 'in_app', enabled: false }] });
    const off = await service.disabledUserIds(['u1', 'u2'], 'WATCHED_ACTIVITY', 'in_app');
    expect([...off]).toEqual(['u2']);
    expect(notificationCategoryPreference.findMany).toHaveBeenCalledWith({
      where: { userId: { in: ['u1', 'u2'] }, category: 'WATCHED_ACTIVITY', channel: 'in_app', enabled: false },
      select: { userId: true },
    });
  });

  it('asks nothing for no users', async () => {
    const { service, notificationCategoryPreference } = setup();
    expect((await service.disabledUserIds([], 'ASSIGNED', 'in_app')).size).toBe(0);
    expect(notificationCategoryPreference.findMany).not.toHaveBeenCalled();
  });

  it('propagates a read failure instead of defaulting to on (spec §6)', async () => {
    const { service, notificationCategoryPreference } = setup();
    notificationCategoryPreference.findMany.mockRejectedValueOnce(new Error('db down'));
    await expect(service.disabledUserIds(['u1'], 'ASSIGNED', 'in_app')).rejects.toThrow('db down');
  });
});

describe('NotificationPreferencesService (US-001 two-layer email preferences)', () => {
  it('US-001 AC8: list defaults email per category for a user with no preference rows', async () => {
    const { service } = setup();
    const view = await service.list('u1');
    expect(view.emailEnabled).toBe(true);
    expect(emailsOf(view)).toEqual({
      ASSIGNED: true,
      MENTIONED: true,
      WATCHED_ACTIVITY: false,
      FLEET_NEEDS_YOU: true,
      FLEET_HEALTH: false,
      REMINDERS: true,
    });
    expect(emailsOf(view)).toEqual({ ...EMAIL_CATEGORY_DEFAULTS });
    expect(view.items).toHaveLength(6);
    expect(view.items.every((item) => item.inApp)).toBe(true);
  });

  it('US-001 AC8: list keeps an explicit category email row over the default', async () => {
    const { service } = setup({ category: [{ userId: 'u1', category: 'WATCHED_ACTIVITY', channel: 'email', enabled: true }, { userId: 'u1', category: 'ASSIGNED', channel: 'email', enabled: false }] });
    const view = await service.list('u1');
    expect(emailsOf(view)).toEqual(expect.objectContaining({ WATCHED_ACTIVITY: true, ASSIGNED: false, FLEET_HEALTH: false }));
  });

  it('US-001 AC9: list reports emailAvailable from EmailAvailability.configured', async () => {
    const { service, email } = setup();
    email.configured = false;
    await expect(service.list('u1')).resolves.toEqual(expect.objectContaining({ emailAvailable: false }));
    email.configured = true;
    await expect(service.list('u1')).resolves.toEqual(expect.objectContaining({ emailAvailable: true }));
  });

  it('US-001 AC10: emailAllowedUserIds drops a user whose master email switch is off', async () => {
    const { service } = setup({ master: [{ userId: 'off', tenantId: 'default', channel: 'email', enabled: false }] });
    const allowed = await service.emailAllowedUserIds(['off', 'plain'], 'ASSIGNED');
    expect([...allowed]).toEqual(['plain']);
  });

  it('US-001 AC11: emailAllowedUserIds keeps an opt-in watched-activity user', async () => {
    const { service } = setup({ category: [{ userId: 'opt-in', category: 'WATCHED_ACTIVITY', channel: 'email', enabled: true }] });
    const allowed = await service.emailAllowedUserIds(['opt-in'], 'WATCHED_ACTIVITY');
    expect([...allowed]).toEqual(['opt-in']);
  });

  it('US-001 AC12: emailAllowed reports EMAIL_OFF when the master switch is off', async () => {
    const { service } = setup({ master: [{ userId: 'off', tenantId: 'default', channel: 'email', enabled: false }] });
    await expect(service.emailAllowed('off', 'ASSIGNED')).resolves.toEqual({ allowed: false, reason: 'EMAIL_OFF' });
  });

  it('US-001 AC13: emailAllowed reports CATEGORY_OFF when the category email switch is off', async () => {
    const { service } = setup({ category: [{ userId: 'u', category: 'ASSIGNED', channel: 'email', enabled: false }] });
    await expect(service.emailAllowed('u', 'ASSIGNED')).resolves.toEqual({ allowed: false, reason: 'CATEGORY_OFF' });
  });

  it('US-001: emailAllowed allows when master and category are both on', async () => {
    const { service } = setup();
    await expect(service.emailAllowed('u', 'MENTIONED')).resolves.toEqual({ allowed: true });
  });

  it('US-001 AC14: update writes the email master switch through the package preference service', async () => {
    const { service, packagePrefs } = setup();
    await service.update('u1', { emailEnabled: false });
    expect(packagePrefs.updatePreference).toHaveBeenCalledWith('u1', 'default', 'email', false);
  });

  it('US-001 AC15: update with only an email field leaves the inApp value unchanged', async () => {
    const { service, notificationCategoryPreference } = setup();
    await service.update('u1', { items: [{ category: 'MENTIONED', email: false }] });
    expect(notificationCategoryPreference.upsert).toHaveBeenCalledTimes(1);
    expect(notificationCategoryPreference.upsert).toHaveBeenCalledWith({
      where: { userId_category_channel: { userId: 'u1', category: 'MENTIONED', channel: 'email' } },
      create: { userId: 'u1', category: 'MENTIONED', channel: 'email', enabled: false },
      update: { enabled: false },
    });
    expect(notificationCategoryPreference.upsert.mock.calls.some(([arg]) => arg.where.userId_category_channel.channel === 'in_app')).toBe(false);
  });

  it('US-001: update writes only the in-app channel when only inApp is supplied', async () => {
    const { service, notificationCategoryPreference } = setup();
    await service.update('u1', { items: [{ category: 'ASSIGNED', inApp: false }] });
    expect(notificationCategoryPreference.upsert).toHaveBeenCalledTimes(1);
    expect(notificationCategoryPreference.upsert).toHaveBeenCalledWith({
      where: { userId_category_channel: { userId: 'u1', category: 'ASSIGNED', channel: 'in_app' } },
      create: { userId: 'u1', category: 'ASSIGNED', channel: 'in_app', enabled: false },
      update: { enabled: false },
    });
  });
});

describe('NotificationPreferencesService (operator-telegram US-005 Telegram switches)', () => {
  it('AC-1: list defaults telegram on for FLEET_NEEDS_YOU and FLEET_HEALTH and off for the others', async () => {
    const { service } = setup();
    const view = await service.list('u1');
    expect(telegramOf(view)).toEqual({
      ASSIGNED: false,
      MENTIONED: false,
      WATCHED_ACTIVITY: false,
      FLEET_NEEDS_YOU: true,
      FLEET_HEALTH: true,
      REMINDERS: true,
    });
  });

  it('AC-2: list answers telegramConnected true for a user in connectedUserIds', async () => {
    const { service, telegram } = setup({ connected: ['u1'] });
    const view = await service.list('u1');
    expect(view.telegramConnected).toBe(true);
    expect(telegram.connectedUserIds).toHaveBeenCalledWith(['u1']);
  });

  it('AC-3: list answers telegramConnected false for a user who is not in connectedUserIds', async () => {
    const { service } = setup({ connected: ['someone-else'] });
    const view = await service.list('u1');
    expect(view.telegramConnected).toBe(false);
  });

  it('US-005: list keeps an explicit category telegram row over the default', async () => {
    const { service } = setup({
      category: [
        { userId: 'u1', category: 'FLEET_HEALTH', channel: 'telegram', enabled: false },
        { userId: 'u1', category: 'ASSIGNED', channel: 'telegram', enabled: true },
      ],
    });
    const view = await service.list('u1');
    expect(telegramOf(view)).toEqual(expect.objectContaining({ FLEET_HEALTH: false, ASSIGNED: true, MENTIONED: false }));
  });

  it('AC-5: telegramAllowedUserIds for FLEET_HEALTH leaves out a connected user with telegram off', async () => {
    const { service } = setup({
      connected: ['off', 'on'],
      category: [{ userId: 'off', category: 'FLEET_HEALTH', channel: 'telegram', enabled: false }],
    });
    const allowed = await service.telegramAllowedUserIds(['off', 'on'], 'FLEET_HEALTH');
    expect([...allowed]).toEqual(['on']);
  });

  it('AC-6: telegramAllowedUserIds for ASSIGNED answers only the connected user with telegram on', async () => {
    const { service } = setup({
      connected: ['on', 'off', 'plain'],
      category: [
        { userId: 'on', category: 'ASSIGNED', channel: 'telegram', enabled: true },
        { userId: 'off', category: 'ASSIGNED', channel: 'telegram', enabled: false },
      ],
    });
    const allowed = await service.telegramAllowedUserIds(['on', 'off', 'plain'], 'ASSIGNED');
    expect([...allowed]).toEqual(['on']);
  });

  it('AC-9: telegramAllowedUserIds for FLEET_HEALTH leaves out a user who is not connected', async () => {
    const { service } = setup({ connected: ['connected'] });
    const allowed = await service.telegramAllowedUserIds(['connected', 'stranger'], 'FLEET_HEALTH');
    expect([...allowed]).toEqual(['connected']);
  });

  it('US-005: telegramAllowedUserIds asks nothing for no users', async () => {
    const { service, telegram, notificationCategoryPreference } = setup();
    expect((await service.telegramAllowedUserIds([], 'FLEET_HEALTH')).size).toBe(0);
    expect(telegram.connectedUserIds).not.toHaveBeenCalled();
    expect(notificationCategoryPreference.findMany).not.toHaveBeenCalled();
  });

  it('US-005: update writes the telegram channel for the category and leaves the other channels alone', async () => {
    const { service, notificationCategoryPreference } = setup();
    await service.update('u1', { items: [{ category: 'ASSIGNED', telegram: true }] });
    expect(notificationCategoryPreference.upsert).toHaveBeenCalledTimes(1);
    expect(notificationCategoryPreference.upsert).toHaveBeenCalledWith({
      where: { userId_category_channel: { userId: 'u1', category: 'ASSIGNED', channel: 'telegram' } },
      create: { userId: 'u1', category: 'ASSIGNED', channel: 'telegram', enabled: true },
      update: { enabled: true },
    });
  });

  it('AC-7: the audit entry of a change of telegram for ASSIGNED has the summary fields: ASSIGNED.telegram', async () => {
    const { service, audit } = setup();
    await service.update('u1', { items: [{ category: 'ASSIGNED', telegram: true }] });
    const entriesOf = audit.audited.mock.calls[0][1];
    expect(entriesOf?.(undefined)).toEqual([expect.objectContaining({
      key: 'notification.preference.update',
      resourceType: 'user',
      resourceId: 'u1',
      projectId: null,
      summary: 'fields: ASSIGNED.telegram',
    })]);
  });
});
