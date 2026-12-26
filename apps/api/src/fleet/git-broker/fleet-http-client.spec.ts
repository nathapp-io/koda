import { FleetHttpClient } from './fleet-http-client';
import { RepoCheckException } from './repo-check.exception';
import { FakeForge, startFakeForge } from '../../../test/helpers/fake-forge';

describe('FleetHttpClient', () => {
  let forge: FakeForge;
  const client = new FleetHttpClient({ httpTimeoutMs: 1000 } as never);

  beforeAll(async () => {
    forge = await startFakeForge();
  });
  afterAll(() => forge.close());

  it('sends PUT JSON bodies unchanged', async () => {
    const body = { message: 'm', branch: 'feat/a', sha: 'b1', content: 'aGVsbG8=' };
    forge.routes.set('PUT /put', () => ({ status: 200, body: {} }));
    await client.request('PUT', `${forge.url}/put`, { authorization: 'Bearer t' }, body);
    expect(forge.requests.at(-1)).toMatchObject({ method: 'PUT', path: '/put', headers: { authorization: 'Bearer t' }, body });
  });

  it('keeps POST JSON bodies unchanged', async () => {
    const body = { value: 7 };
    forge.routes.set('POST /post', () => ({ status: 200, body: {} }));
    await client.request('POST', `${forge.url}/post`, {}, body);
    expect(forge.requests.at(-1)).toMatchObject({ method: 'POST', path: '/post', body });
  });

  it('sends DELETE with no body and accepts an empty 204', async () => {
    forge.routes.set('DELETE /gone', () => ({ status: 204 }));
    await expect(client.request('DELETE', `${forge.url}/gone`, {})).resolves.toEqual({ status: 204, body: undefined });
    expect(forge.requests.at(-1)).toMatchObject({ method: 'DELETE', path: '/gone', body: undefined });
  });

  it('returns status and parsed body', async () => {
    forge.routes.set('GET /ok', () => ({ status: 200, body: { a: 1 } }));
    await expect(client.request('GET', `${forge.url}/ok`, {})).resolves.toEqual({ status: 200, body: { a: 1 } });
  });

  it('returns non-2xx without throwing', async () => {
    await expect(client.request('GET', `${forge.url}/missing`, {})).resolves.toEqual(expect.objectContaining({ status: 404 }));
  });

  it('refuses to follow a redirect (the token must not travel)', async () => {
    forge.routes.set('GET /moved', () => ({ status: 302, headers: { location: `${forge.url}/ok` } }));
    await expect(client.request('GET', `${forge.url}/moved`, { Authorization: 'Bearer t' })).rejects.toMatchObject({ reason: 'provider_unreachable' });
    expect(forge.requests.filter((r) => r.path === '/ok' && r.headers.authorization)).toHaveLength(0);
  });

  it('gives up at the configured timeout', async () => {
    forge.routes.set('GET /slow', () => ({ status: 200, body: {}, delayMs: 3000 }));
    const started = Date.now();
    await expect(client.request('GET', `${forge.url}/slow`, {})).rejects.toBeInstanceOf(RepoCheckException);
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('maps a 200 whose body is not JSON to provider_error, not provider_unreachable (#160)', async () => {
    forge.routes.set('GET /html', () => ({ status: 200, rawBody: '<html>proxy error</html>', headers: { 'content-type': 'text/html' } }));
    await expect(client.request('GET', `${forge.url}/html`, {})).rejects.toMatchObject({ reason: 'provider_error' });
  });

  it('returns an undefined body for an empty 204', async () => {
    forge.routes.set('GET /empty', () => ({ status: 204 }));
    await expect(client.request('GET', `${forge.url}/empty`, {})).resolves.toEqual({ status: 204, body: undefined });
  });

  it('maps a mid-body stall to provider_unreachable (the timeout also bounds the body read)', async () => {
    forge.routes.set('GET /stall-body', () => ({ status: 200, body: { a: 1 }, stallBodyMs: 3000 }));
    const started = Date.now();
    await expect(client.request('GET', `${forge.url}/stall-body`, {})).rejects.toMatchObject({ reason: 'provider_unreachable' });
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('AC-15: without an override the request still aborts at the configured httpTimeoutMs', async () => {
    forge.routes.set('GET /slow-default', () => ({ status: 200, body: {}, delayMs: 3000 }));
    const started = Date.now();
    await expect(client.request('GET', `${forge.url}/slow-default`, {})).rejects.toBeInstanceOf(RepoCheckException);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(700);
    expect(elapsed).toBeLessThan(2500);
  });

  it('AC-15: a per-request timeout override applies to that call only', async () => {
    forge.routes.set('GET /slow-override', () => ({ status: 200, body: {}, delayMs: 3000 }));
    const started = Date.now();
    await expect(client.request('GET', `${forge.url}/slow-override`, {}, undefined, { timeoutMs: 300 }))
      .rejects.toMatchObject({ reason: 'provider_unreachable' });
    expect(Date.now() - started).toBeLessThan(800);
    forge.routes.set('GET /after-override', () => ({ status: 200, body: { ok: true } }));
    await expect(client.request('GET', `${forge.url}/after-override`, {})).resolves.toEqual({ status: 200, body: { ok: true } });
  });
});
