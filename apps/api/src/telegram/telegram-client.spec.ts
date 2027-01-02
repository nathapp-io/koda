import { TelegramClient, TelegramError } from './telegram-client';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const BASE = `https://api.telegram.org/bot${TOKEN}`;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const client = (botToken: string | null = TOKEN): TelegramClient => new TelegramClient({ botToken });

describe('TelegramClient (operator-telegram US-001)', () => {
  let fetchStub: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    fetchStub = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchStub);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** The JSON body of the one call the client made. */
  const postedBody = (): Record<string, unknown> => {
    const init = fetchStub.mock.calls[0][1];
    return JSON.parse(String(init?.body)) as Record<string, unknown>;
  };

  it('AC-4: sendMessage posts chat_id, the text and link_preview_options without a parse_mode', async () => {
    fetchStub.mockResolvedValue(json({ ok: true, result: { message_id: 9 } }));

    await client().sendMessage('42', 'hi');

    expect(fetchStub).toHaveBeenCalledOnce();
    const [url, init] = fetchStub.mock.calls[0];
    expect(url).toBe(`${BASE}/sendMessage`);
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({ 'content-type': 'application/json' });
    expect(postedBody()).toEqual({
      chat_id: '42',
      text: 'hi',
      link_preview_options: { is_disabled: true },
    });
    expect(postedBody()).not.toHaveProperty('parse_mode');
  });

  it('AC-5: sendMessage trims a text over 4096 units to whole lines and a last line …', async () => {
    fetchStub.mockResolvedValue(json({ ok: true, result: { message_id: 9 } }));
    const lines = Array.from({ length: 50 }, (_, i) => `${String(i).padStart(3, '0')}${'x'.repeat(97)}`);

    await client().sendMessage('42', lines.join('\n'));

    const sent = postedBody()['text'] as string;
    expect(sent.length).toBeLessThanOrEqual(4096);
    const sentLines = sent.split('\n');
    expect(sentLines.at(-1)).toBe('…');
    const kept = sentLines.slice(0, -1);
    expect(kept).toEqual(lines.slice(0, kept.length));
    // 40 whole lines: one more line would take the rest and the last line over 4096 units.
    expect(kept).toHaveLength(40);
  });

  it('AC-5: a first line that alone is over 4096 units goes whole, and only the … line is posted', async () => {
    fetchStub.mockResolvedValue(json({ ok: true, result: { message_id: 9 } }));

    await client().sendMessage('42', 'x'.repeat(5000));

    // Whole lines only: the overlong line is dropped, not cut, so nothing of it is posted.
    expect(postedBody()['text']).toBe('…');
  });

  it('AC-6: sendMessage rejects with refused on a 403', async () => {
    fetchStub.mockResolvedValue(
      json({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }, 403),
    );

    const error = (await client().sendMessage('42', 'hi').catch((thrown: unknown) => thrown)) as TelegramError;

    expect(error).toBeInstanceOf(TelegramError);
    expect(error.failure).toEqual({ kind: 'refused' });
    expect(error.message).toBe('telegram sendMessage: refused');
  });

  it('AC-7: sendMessage rejects with refused on a 400 that says chat not found, and rejected on another 400', async () => {
    fetchStub.mockResolvedValueOnce(json({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }, 400));
    await expect(client().sendMessage('999', 'hi')).rejects.toMatchObject({ failure: { kind: 'refused' } });

    fetchStub.mockResolvedValueOnce(
      json({ ok: false, error_code: 400, description: 'Bad Request: message text is empty' }, 400),
    );
    await expect(client().sendMessage('42', 'hi')).rejects.toMatchObject({ failure: { kind: 'rejected' } });
  });

  it('AC-8: sendMessage rejects with rate_limited and the retry_after of a 429', async () => {
    fetchStub.mockResolvedValue(
      json(
        { ok: false, error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } },
        429,
      ),
    );

    await expect(client().sendMessage('42', 'hi')).rejects.toMatchObject({
      failure: { kind: 'rate_limited', retryAfterSec: 7 },
    });
  });

  it('AC-9: a 429 without a usable retry_after counts as 30 seconds', async () => {
    fetchStub.mockResolvedValueOnce(json({ ok: false, error_code: 429, description: 'Too Many Requests' }, 429));
    await expect(client().sendMessage('42', 'hi')).rejects.toMatchObject({
      failure: { kind: 'rate_limited', retryAfterSec: 30 },
    });

    fetchStub.mockResolvedValueOnce(json({ ok: false, error_code: 429, parameters: { retry_after: 'soon' } }, 429));
    await expect(client().sendMessage('42', 'hi')).rejects.toMatchObject({
      failure: { kind: 'rate_limited', retryAfterSec: 30 },
    });
  });

  it('AC-10: an unreachable fetch rejects with unavailable and keeps the token out of the error', async () => {
    fetchStub.mockRejectedValue(new TypeError(`request to ${BASE}/sendMessage failed, reason: ECONNREFUSED`));

    const error = (await client().sendMessage('42', 'hi').catch((thrown: unknown) => thrown)) as TelegramError;

    expect(error).toBeInstanceOf(TelegramError);
    expect(error.failure).toEqual({ kind: 'unavailable' });
    expect(error.message).toBe('telegram sendMessage: unavailable');
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain('api.telegram.org');
    expect(error.cause).toBeUndefined();
    expect('cause' in error).toBe(false);
  });

  it('AC-11: updates(5) asks getUpdates with offset 5, timeout 0, limit 100 and allowed_updates message', async () => {
    fetchStub.mockResolvedValue(json({ ok: true, result: [] }));

    await expect(client().updates(5)).resolves.toEqual([]);

    expect(fetchStub.mock.calls[0][0]).toBe(`${BASE}/getUpdates`);
    expect(fetchStub.mock.calls[0][1]?.method).toBe('POST');
    expect(postedBody()).toEqual({ offset: 5, timeout: 0, limit: 100, allowed_updates: ['message'] });
  });

  it('AC-11: updates(undefined) asks getUpdates without an offset', async () => {
    fetchStub.mockResolvedValue(json({ ok: true, result: [] }));

    await client().updates(undefined);

    expect(postedBody()).toEqual({ timeout: 0, limit: 100, allowed_updates: ['message'] });
  });

  it('AC-12: updates answers an update without a text message with its id and an empty text', async () => {
    fetchStub.mockResolvedValue(
      json({
        ok: true,
        result: [
          { update_id: 71, callback_query: { id: 'cb' } },
          { update_id: 72, message: { chat: { id: 42, type: 'private', username: 'ada_l' }, photo: [] } },
        ],
      }),
    );

    await expect(client().updates(undefined)).resolves.toEqual([
      { updateId: 71, chatId: '', chatType: '', chatName: '', text: '' },
      { updateId: 72, chatId: '42', chatType: 'private', chatName: '@ada_l', text: '' },
    ]);
  });

  it('AC-12: updates maps a text message to its chat, chat name and text', async () => {
    fetchStub.mockResolvedValue(
      json({
        ok: true,
        result: [
          { update_id: 80, message: { chat: { id: 42, type: 'private', username: 'ada_l' }, text: '/start abc' } },
          {
            update_id: 81,
            message: { chat: { id: 43, type: 'private', first_name: 'Ada', last_name: 'Lovelace' }, text: 'hi' },
          },
          { update_id: 82, message: { chat: { id: -1001, type: 'group', title: 'Team' }, text: 'hi' } },
        ],
      }),
    );

    await expect(client().updates(undefined)).resolves.toEqual([
      { updateId: 80, chatId: '42', chatType: 'private', chatName: '@ada_l', text: '/start abc' },
      { updateId: 81, chatId: '43', chatType: 'private', chatName: 'Ada Lovelace', text: 'hi' },
      { updateId: 82, chatId: '-1001', chatType: 'group', chatName: '', text: 'hi' },
    ]);
  });

  it('AC-13: botUsername asks getMe again after a failure and not again after a success', async () => {
    const bot = client();
    fetchStub.mockResolvedValueOnce(json({ ok: false, error_code: 401, description: 'Unauthorized' }, 401));

    await expect(bot.botUsername()).rejects.toMatchObject({ failure: { kind: 'bot_refused' } });
    expect(fetchStub.mock.calls[0][0]).toBe(`${BASE}/getMe`);

    fetchStub.mockResolvedValueOnce(json({ ok: true, result: { id: 1, is_bot: true, username: 'koda_bot' } }));
    await expect(bot.botUsername()).resolves.toBe('koda_bot');
    await expect(bot.botUsername()).resolves.toBe('koda_bot');
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it('AC-14: sendMessage never follows a redirect and answers unavailable on a 302', async () => {
    fetchStub.mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }));

    await expect(client().sendMessage('42', 'hi')).rejects.toMatchObject({ failure: { kind: 'unavailable' } });
    expect(fetchStub.mock.calls[0][1]?.redirect).toBe('manual');
  });

  it('AC-15: sendMessage rejects with unavailable when no answer has come after 10 seconds', async () => {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const asked: number[] = [];
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds?: number) => {
      asked.push(milliseconds ?? 0);
      // The real budget, shortened so the test does not wait for it.
      return realTimeout(25);
    });
    fetchStub.mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), {
            once: true,
          });
        }),
    );

    await expect(client().sendMessage('42', 'hi')).rejects.toMatchObject({ failure: { kind: 'unavailable' } });
    expect(asked).toEqual([10_000]);
  });

  it('configured follows the token', () => {
    expect(client().configured).toBe(true);
    expect(client(null).configured).toBe(false);
  });

  it('answers unavailable for a 5xx and for a body that is not JSON', async () => {
    fetchStub.mockResolvedValueOnce(json({ ok: false, description: 'Internal Server Error' }, 500));
    await expect(client().sendMessage('42', 'hi')).rejects.toMatchObject({ failure: { kind: 'unavailable' } });

    fetchStub.mockResolvedValueOnce(new Response('<html>proxy error</html>', { status: 200 }));
    await expect(client().sendMessage('42', 'hi')).rejects.toMatchObject({ failure: { kind: 'unavailable' } });

    fetchStub.mockResolvedValueOnce(new Response('', { status: 200 }));
    await expect(client().sendMessage('42', 'hi')).rejects.toMatchObject({ failure: { kind: 'unavailable' } });
  });

  it('without a token every call is unavailable and nothing is fetched', async () => {
    await expect(client(null).sendMessage('42', 'hi')).rejects.toMatchObject({ failure: { kind: 'unavailable' } });
    await expect(client(null).updates(undefined)).rejects.toMatchObject({ failure: { kind: 'unavailable' } });
    await expect(client(null).botUsername()).rejects.toMatchObject({ failure: { kind: 'unavailable' } });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('answers unavailable when getUpdates answers something other than a list', async () => {
    fetchStub.mockResolvedValue(json({ ok: true, result: { update_id: 1 } }));

    await expect(client().updates(undefined)).rejects.toMatchObject({ failure: { kind: 'unavailable' } });
  });

  it.each([401, 404])('a %i is bot_refused: the token is wrong, whoever the message is for', async (status) => {
    fetchStub.mockResolvedValueOnce(json({ ok: false, error_code: status, description: 'x' }, status));

    await expect(client().sendMessage('42', 'hi')).rejects.toMatchObject({ failure: { kind: 'bot_refused' } });
  });
});
