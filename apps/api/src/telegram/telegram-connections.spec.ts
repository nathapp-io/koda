import type { ITelegramLinkRepository } from './domain/telegram.domain';
import type { TelegramClient } from './telegram-client';
import { TelegramConnections } from './telegram-connections';

function setup(options: { configured?: boolean; connected?: readonly string[] } = {}) {
  const links = {
    connectedUserIds: vi.fn(async (userIds: readonly string[]) =>
      new Set((options.connected ?? []).filter((id) => userIds.includes(id)))),
    find: vi.fn(async () => null),
    block: vi.fn(async () => true),
    oweBlock: vi.fn(async () => undefined),
    owedBlocks: vi.fn(async () => []),
    owedBlock: vi.fn(async () => null),
    clearOwedBlock: vi.fn(async () => true),
  };
  const client = { configured: options.configured ?? true };
  const connections = new TelegramConnections(
    links as unknown as ITelegramLinkRepository,
    client as unknown as TelegramClient,
  );
  return { connections, links, client };
}

describe('TelegramConnections (operator-telegram US-005)', () => {
  it('AC-8: connectedUserIds without a configured token answers an empty set and does not call the repository', async () => {
    const { connections, links } = setup({ configured: false, connected: ['u1'] });

    const connected = await connections.connectedUserIds(['u1']);

    expect(connected.size).toBe(0);
    expect(links.connectedUserIds).not.toHaveBeenCalled();
  });

  it('US-005: connectedUserIds answers the repository\'s users while a token is configured', async () => {
    const { connections, links } = setup({ configured: true, connected: ['u1'] });

    const connected = await connections.connectedUserIds(['u1', 'u2']);

    expect([...connected]).toEqual(['u1']);
    expect(links.connectedUserIds).toHaveBeenCalledWith(['u1', 'u2']);
  });

  it('US-007: find and block pass through to the link repository', async () => {
    const { connections, links } = setup();
    const T0 = new Date('2027-03-01T10:00:00Z');

    await connections.find('u1');
    await connections.block('u1', '42', T0);

    expect(links.find).toHaveBeenCalledWith('u1');
    expect(links.block).toHaveBeenCalledWith('u1', '42', T0);
  });

  it('US-007, B12: a block owed for a connection version passes that version on', async () => {
    const { connections, links } = setup();
    const T0 = new Date('2027-03-01T10:00:00Z');
    const linkedAt = new Date('2027-02-28T10:00:00Z');

    await connections.block('u1', '42', T0, linkedAt);

    expect(links.block).toHaveBeenCalledWith('u1', '42', T0, linkedAt);
  });

  it('US-007: the durable block obligations pass through to the link repository', async () => {
    const { connections, links } = setup();
    const obligation = { userId: 'u1', chatId: '42', linkedAt: new Date('2027-02-28T10:00:00Z') };

    await connections.oweBlock(obligation);
    await connections.owedBlocks(20, 'u0');
    await connections.owedBlock('u1');
    await connections.clearOwedBlock(obligation);

    expect(links.oweBlock).toHaveBeenCalledWith(obligation);
    expect(links.owedBlocks).toHaveBeenCalledWith(20, 'u0');
    expect(links.owedBlock).toHaveBeenCalledWith('u1');
    expect(links.clearOwedBlock).toHaveBeenCalledWith(obligation);
  });
});
