import type { ITelegramDeliveryRepository, NewTelegramNotification } from './domain/telegram.domain';
import type { TelegramClient } from './telegram-client';
import { TelegramDeliveryService } from './telegram-delivery.service';

const T0 = new Date('2027-03-01T10:00:00Z');

function setup(options: { configured?: boolean } = {}) {
  const deliveries = {
    queueNotifications: vi.fn(async () => undefined),
    claimDue: vi.fn(async () => []),
    content: vi.fn(async () => ({ userDisabled: false, notification: null })),
    settle: vi.fn(async () => undefined),
    retryAt: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
  };
  const client = { configured: options.configured ?? true };
  const service = new TelegramDeliveryService(
    deliveries as unknown as ITelegramDeliveryRepository,
    client as unknown as TelegramClient,
  );
  return { service, deliveries, client };
}

describe('TelegramDeliveryService (operator-telegram US-006)', () => {
  const rows: NewTelegramNotification[] = [{ notificationId: 'n1', userId: 'u1', dueAt: T0 }];

  it('AC-7: queueNotifications without a configured token does not call the repository', async () => {
    const { service, deliveries } = setup({ configured: false });

    await service.queueNotifications(rows);

    expect(deliveries.queueNotifications).not.toHaveBeenCalled();
  });

  it('US-006: queueNotifications passes the rows to the repository while a token is configured', async () => {
    const { service, deliveries } = setup({ configured: true });

    await service.queueNotifications(rows);

    expect(deliveries.queueNotifications).toHaveBeenCalledWith(rows);
  });

  it('lets a queueing failure reach the caller, so the insert that queued is rolled back', async () => {
    const { service, deliveries } = setup();
    deliveries.queueNotifications.mockRejectedValueOnce(new Error('delivery store down'));

    await expect(service.queueNotifications(rows)).rejects.toThrow('delivery store down');
  });

  it('US-006: offers the rest of the repository: claimDue, settle, retryAt and release', async () => {
    const { service, deliveries } = setup();
    deliveries.claimDue.mockResolvedValueOnce([]);

    await service.claimDue(T0, 20, ['NOTIFICATION']);
    await service.settle('d1', { status: 'SENT' }, T0);
    await service.retryAt('d1', T0, 'unavailable');
    await service.release('d1', T0, 'bot_refused');

    expect(deliveries.claimDue).toHaveBeenCalledWith(T0, 20, ['NOTIFICATION']);
    expect(deliveries.settle).toHaveBeenCalledWith('d1', { status: 'SENT' }, T0);
    expect(deliveries.retryAt).toHaveBeenCalledWith('d1', T0, 'unavailable');
    expect(deliveries.release).toHaveBeenCalledWith('d1', T0, 'bot_refused');
  });

  it('US-007: passes content(row) on to the repository and answers what it read', async () => {
    const { service, deliveries } = setup();
    const row = { id: 'd1' } as never;
    const content = { userDisabled: true, notification: null };
    deliveries.content.mockResolvedValueOnce(content);

    await expect(service.content(row)).resolves.toBe(content);

    expect(deliveries.content).toHaveBeenCalledWith(row);
  });
});
