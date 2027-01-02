import { Logger } from '@nestjs/common';
import type { ITelegramDeliveryRepository, ITelegramLinkRepository, TelegramLinkRecord } from './domain/telegram.domain';
import { TelegramDigestScheduler } from './telegram-digest.scheduler';

const T0 = new Date('2027-03-01T10:00:00Z');

const link = (userId: string, over: Partial<TelegramLinkRecord> = {}): TelegramLinkRecord => ({
  userId, chatId: '42', chatName: '@ann', linkedAt: new Date(0), blockedAt: null, minimalText: false,
  digestEnabled: true, digestTime: '08:00', timezone: 'Asia/Singapore', digestNextAt: T0, digestLastAt: null,
  ...over,
});

describe('TelegramDigestScheduler', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a link whose digest cannot be scheduled is logged and the links behind it still get theirs', async () => {
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const links = {
      dueDigests: vi.fn(async () => [link('u1', { timezone: 'Not/AZone' }), link('u2')]),
      moveDigest: vi.fn(async () => true),
    };
    const deliveries = {
      queueDigest: vi.fn(async () => undefined), deleteOldDigests: vi.fn(async () => 0), dropWaitingDigests: vi.fn(async () => null),
    };
    const scheduler = new TelegramDigestScheduler(
      links as unknown as ITelegramLinkRepository,
      deliveries as unknown as ITelegramDeliveryRepository,
      { run: async (fn: () => Promise<unknown>) => fn() } as never,
    );

    await scheduler.scheduleDue(T0);

    expect(deliveries.queueDigest).toHaveBeenCalledTimes(1);
    expect(deliveries.queueDigest).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u2' }));
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('digest of u1'));
  });

  it.each([
    ['its period too', new Date('2027-02-26T08:00:00Z'), new Date('2027-02-26T08:00:00Z')],
    ['seven days at most', new Date('2027-02-01T08:00:00Z'), new Date('2027-02-22T10:00:00Z')],
  ])('a digest that still waits is replaced by the new one, which covers %s', async (_what, waiting, start) => {
    const links = { dueDigests: vi.fn(async () => [link('u1', { digestLastAt: new Date('2027-02-28T10:00:00Z') })]), moveDigest: vi.fn(async () => true) };
    const deliveries = {
      queueDigest: vi.fn(async () => undefined), deleteOldDigests: vi.fn(async () => 0), dropWaitingDigests: vi.fn(async () => waiting),
    };
    const scheduler = new TelegramDigestScheduler(
      links as unknown as ITelegramLinkRepository, deliveries as unknown as ITelegramDeliveryRepository,
      { run: async (fn: () => Promise<unknown>) => fn() } as never,
    );

    await scheduler.scheduleDue(T0);

    expect(deliveries.queueDigest).toHaveBeenCalledExactlyOnceWith({ userId: 'u1', periodStart: start, periodEnd: T0, dueAt: T0 });
  });
});
