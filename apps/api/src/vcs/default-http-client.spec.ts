import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultHttpClient, createVcsProvider } from './factory';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createDefaultHttpClient', () => {
  it('AC-1: GET uses manual redirects and an AbortSignal', async () => {
    const fetchStub = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', fetchStub);

    const result = await createDefaultHttpClient().get('https://api.example.test/x', { headers: {} });

    expect(result.data).toEqual({ ok: true });
    expect(fetchStub).toHaveBeenCalledOnce();
    const options = fetchStub.mock.calls[0][1];
    expect(options?.redirect).toBe('manual');
    expect(options?.signal).toBeInstanceOf(AbortSignal);
  });

  it('AC-2: POST uses manual redirects and an AbortSignal', async () => {
    const fetchStub = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', fetchStub);

    const result = await createDefaultHttpClient().post('https://api.example.test/x', { headers: {}, body: {} });

    expect(result.data).toEqual({ ok: true });
    expect(fetchStub).toHaveBeenCalledOnce();
    const options = fetchStub.mock.calls[0][1];
    expect(options?.redirect).toBe('manual');
    expect(options?.signal).toBeInstanceOf(AbortSignal);
  });

  it('AC-3: GET rejects a redirect with its HTTP status', async () => {
    const fetchStub = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 302 }));
    vi.stubGlobal('fetch', fetchStub);

    await expect(createDefaultHttpClient().get('https://api.example.test/x', { headers: {} }))
      .rejects.toMatchObject({ response: { status: 302 } });
    expect(fetchStub).toHaveBeenCalledOnce();
  });

  it('AC-4: GET rejects when its configured timeout aborts fetch', async () => {
    const fetchStub = vi.fn<typeof fetch>().mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    vi.stubGlobal('fetch', fetchStub);

    const startedAt = Date.now();
    await expect(createDefaultHttpClient({ timeoutMs: 50 }).get('https://api.example.test/x', { headers: {} }))
      .rejects.toBeDefined();
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(fetchStub.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('AC-5: POST rejects when its configured timeout aborts fetch', async () => {
    const fetchStub = vi.fn<typeof fetch>().mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    vi.stubGlobal('fetch', fetchStub);

    const startedAt = Date.now();
    await expect(createDefaultHttpClient({ timeoutMs: 50 }).post('https://api.example.test/x', { headers: {}, body: {} }))
      .rejects.toBeDefined();
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(fetchStub.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('#535 SEC-1: GET rejects a body larger than its cap and cancels the stream', async () => {
    // 100 chunks of 64 bytes (6,400 in all) against a 256-byte cap: the reader must stop early and cancel.
    let cancelled = false;
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode('x'.repeat(64)));
        if (pulled === 100) controller.close();
      },
      cancel() { cancelled = true; },
    });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status: 200 })));

    await expect(createDefaultHttpClient({ maxBodyBytes: 256 }).get('https://api.example.test/x', { headers: {} }))
      .rejects.toMatchObject({ code: 'VCS_RESPONSE_TOO_LARGE' });
    expect(cancelled).toBe(true);
  });

  it('#535 SEC-1: POST rejects a body larger than its cap', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ text: 'x'.repeat(512) }), { status: 201 }),
    ));

    await expect(createDefaultHttpClient({ maxBodyBytes: 256 }).post('https://api.example.test/x', { headers: {}, body: {} }))
      .rejects.toMatchObject({ code: 'VCS_RESPONSE_TOO_LARGE' });
  });

  it('#535 SEC-1: a body at the cap still parses', async () => {
    const json = JSON.stringify({ text: 'x'.repeat(100) });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(json, { status: 200 })));

    const result = await createDefaultHttpClient({ maxBodyBytes: Buffer.byteLength(json) })
      .get('https://api.example.test/x', { headers: {} });
    expect(result.data).toEqual({ text: 'x'.repeat(100) });
  });

  it('#535 SEC-1: a leading UTF-8 BOM and a multi-byte character split across chunks still parse', async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"name":"caf\u00e9"}')]);
    const split = bytes.indexOf(0xc3) + 1; // inside the two-byte e-acute
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, split));
        controller.enqueue(bytes.subarray(split));
        controller.close();
      },
    });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status: 200 })));

    const result = await createDefaultHttpClient().get('https://api.example.test/x', { headers: {} });
    expect(result.data).toEqual({ name: 'caf\u00e9' });
  });

  it('#535 SEC-1: an oversized error body keeps the status and drops the data', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ message: 'x'.repeat(512) }), { status: 409 }),
    ));

    const error = await createDefaultHttpClient({ maxBodyBytes: 256 })
      .get('https://api.example.test/x', { headers: {} })
      .catch((err: unknown) => err);
    expect(error).toMatchObject({ response: { status: 409, data: undefined } });
  });

  it('#535 SEC-1: a small error body is still parsed', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ message: 'Branch already exists' }), { status: 400 }),
    ));

    await expect(createDefaultHttpClient().post('https://api.example.test/x', { headers: {}, body: {} }))
      .rejects.toMatchObject({ response: { status: 400, data: { message: 'Branch already exists' } } });
  });

  it('AC-6: createVcsProvider uses the protected default HTTP client', async () => {
    const fetchStub = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ default_branch: 'main' }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', fetchStub);
    const provider = createVcsProvider('github', {
      provider: 'github',
      token: 't',
      repoUrl: 'https://github.com/acme/widgets',
    });

    await expect(provider.getDefaultBranch()).resolves.toBe('main');
    expect(fetchStub).toHaveBeenCalledOnce();
    expect(fetchStub.mock.calls[0][1]?.redirect).toBe('manual');
  });
});
