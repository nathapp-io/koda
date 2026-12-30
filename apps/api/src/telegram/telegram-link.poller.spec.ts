import { Logger } from '@nestjs/common';
import { TelegramClient, type TelegramUpdate } from './telegram-client';
import { TelegramLinkPoller } from './telegram-link.poller';
import type { TelegramSettingsService } from './telegram-settings.service';

const NOW = new Date('2027-03-01T10:00:00Z');
const CODE = 'code-1';

function update(over: Partial<TelegramUpdate> = {}): TelegramUpdate {
  return {
    updateId: 1,
    chatId: '4242',
    chatType: 'private',
    chatName: '@ann',
    text: `/start ${CODE}`,
    ...over,
  };
}

function setup(options: { configured?: boolean; sweepEnabled?: boolean } = {}) {
  const settings = {
    hasPendingCode: vi.fn(async (_now: Date) => true),
    connectChat: vi.fn(async () => true),
  };
  const client = {
    configured: options.configured ?? true,
    updates: vi.fn(async (_offset: number | undefined): Promise<TelegramUpdate[]> => []),
    sendMessage: vi.fn(async (_chatId: string, _text: string) => undefined),
  };
  const poller = new TelegramLinkPoller(
    settings as unknown as TelegramSettingsService,
    client as unknown as TelegramClient,
    { sweepEnabled: options.sweepEnabled ?? true },
  );
  return { poller, settings, client };
}

describe('TelegramLinkPoller (operator-telegram US-004)', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    warn.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('AC-4: poll without a pending code does not call updates', async () => {
    const { poller, settings, client } = setup();
    settings.hasPendingCode.mockResolvedValue(false);

    await poller.poll(NOW);

    expect(settings.hasPendingCode).toHaveBeenCalledWith(NOW);
    expect(client.updates).not.toHaveBeenCalled();
  });

  it('AC-5: an update with a right code from a group chat does not call connectChat', async () => {
    const { poller, settings, client } = setup();
    client.updates.mockResolvedValue([update({ chatType: 'group' })]);

    await poller.poll(NOW);

    expect(settings.connectChat).not.toHaveBeenCalled();
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it('AC-6: an update with the text hello leads to no sendMessage', async () => {
    const { poller, settings, client } = setup();
    client.updates.mockResolvedValue([update({ text: 'hello' })]);

    await poller.poll(NOW);

    expect(settings.connectChat).not.toHaveBeenCalled();
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it.each(['\n', '\r', '\r\n', '\u2028', '\u2029', ' ', '\t', ' extra', '\nextra'])(
    'AC-6: a start command with trailing characters %j is ignored without a reply',
    async (suffix) => {
      const { poller, settings, client } = setup();
      client.updates.mockResolvedValue([update({ text: `/start ${CODE}${suffix}` })]);

      await poller.poll(NOW);

      expect(settings.connectChat).not.toHaveBeenCalled();
      expect(client.sendMessage).not.toHaveBeenCalled();
    },
  );

  it('AC-7: when connectChat answers false there is no sendMessage', async () => {
    const { poller, settings, client } = setup();
    client.updates.mockResolvedValue([update()]);
    settings.connectChat.mockResolvedValue(false);

    await poller.poll(NOW);

    expect(settings.connectChat).toHaveBeenCalledOnce();
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it('AC-8: after updates with the ids 7 and 9 the next poll calls updates(10)', async () => {
    const { poller, client } = setup();
    client.updates.mockResolvedValueOnce([
      update({ updateId: 7, text: 'hello' }),
      update({ updateId: 9, text: 'hello' }),
    ]);

    await poller.poll(NOW);
    await poller.poll(NOW);

    expect(client.updates).toHaveBeenNthCalledWith(1, undefined);
    expect(client.updates).toHaveBeenNthCalledWith(2, 10);
  });

  it('AC-9: when connectChat answers true sendMessage is called once with the chat id and the confirmation', async () => {
    const { poller, settings, client } = setup();
    client.updates.mockResolvedValue([update()]);

    await poller.poll(NOW);

    expect(settings.connectChat).toHaveBeenCalledWith(
      { code: CODE, chatId: '4242', chatName: '@ann' },
      NOW,
    );
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(client.sendMessage).toHaveBeenCalledWith('4242', 'This chat is connected to koda.');
  });

  it('AC-10: when the confirmation sendMessage rejects, poll resolves', async () => {
    const { poller, settings, client } = setup();
    client.updates.mockResolvedValue([update()]);
    settings.connectChat.mockResolvedValue(true);
    client.sendMessage.mockRejectedValue(new Error('telegram sendMessage: unavailable'));

    await expect(poller.poll(NOW)).resolves.toBeUndefined();
  });

  it('AC-11: when updates rejects poll resolves and logs a warning, and the next poll calls updates again', async () => {
    const { poller, client } = setup();
    client.updates.mockRejectedValueOnce(new Error('telegram getUpdates: unavailable'));

    await expect(poller.poll(NOW)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('telegram getUpdates: unavailable');

    await poller.poll(NOW);
    expect(client.updates).toHaveBeenCalledTimes(2);
  });

  it('AC-12: a second poll while the first waits for updates does not call updates again', async () => {
    const { poller, client } = setup();
    let release!: (updates: TelegramUpdate[]) => void;
    const waiting = new Promise<TelegramUpdate[]>((resolve) => {
      release = resolve;
    });
    client.updates.mockImplementationOnce(() => waiting);

    const first = poller.poll(NOW);
    await Promise.resolve();
    await poller.poll(NOW);
    expect(client.updates).toHaveBeenCalledTimes(1);

    release([]);
    await first;
  });

  it('AC-13: onModuleInit with a configured token and sweepEnabled calls hasPendingCode after 3 seconds, and without a token never', async () => {
    vi.useFakeTimers();
    const enabled = setup({ configured: true, sweepEnabled: true });
    enabled.poller.onModuleInit();
    expect(enabled.settings.hasPendingCode).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(3_000);
    expect(enabled.settings.hasPendingCode).toHaveBeenCalled();
    enabled.poller.onModuleDestroy();

    const disabled = setup({ configured: false, sweepEnabled: true });
    disabled.poller.onModuleInit();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(disabled.settings.hasPendingCode).not.toHaveBeenCalled();
    disabled.poller.onModuleDestroy();
  });

  it('AC-14: when connectChat rejects for the first of two updates, it is still called for the second, and poll resolves', async () => {
    const { poller, settings, client } = setup();
    client.updates.mockResolvedValue([update({ updateId: 1 }), update({ updateId: 2, text: '/start code-2' })]);
    settings.connectChat
      .mockRejectedValueOnce(new Error('database is down'))
      .mockResolvedValueOnce(false);

    await expect(poller.poll(NOW)).resolves.toBeUndefined();

    expect(settings.connectChat).toHaveBeenCalledTimes(2);
    expect(settings.connectChat).toHaveBeenNthCalledWith(1, { code: CODE, chatId: '4242', chatName: '@ann' }, NOW);
    expect(settings.connectChat).toHaveBeenNthCalledWith(
      2,
      { code: 'code-2', chatId: '4242', chatName: '@ann' },
      NOW,
    );
    expect(warn).toHaveBeenCalled();
  });
});
