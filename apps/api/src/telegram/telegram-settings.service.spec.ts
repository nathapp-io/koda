import { TelegramSettingsService } from './telegram-settings.service';

describe('TelegramSettingsService.settings', () => {
  it('a chat that connects while the settings are read is never answered as neither waiting nor connected', async () => {
    let connected = false;
    const links = {
      // The connect commits right after this read: the code is gone and the link is there.
      pendingCode: vi.fn(async () => { const until = connected ? null : '2027-03-01T10:10:00.000Z'; connected = true; return until; }),
      find: vi.fn(async () => (connected
        ? { userId: 'u1', chatId: '1', chatName: '@ann', linkedAt: new Date(0), blockedAt: null, minimalText: false,
          digestEnabled: true, digestTime: '08:00', timezone: 'UTC', digestNextAt: null, digestLastAt: null }
        : null)),
    };
    const service = Object.create(TelegramSettingsService.prototype) as TelegramSettingsService;
    Object.assign(service, { links, client: { configured: true } });

    const view = await service.settings('u1');

    expect(view.link?.chatName).toBe('@ann');
  });
});
