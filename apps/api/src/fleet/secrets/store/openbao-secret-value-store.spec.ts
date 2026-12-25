import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenBaoSecretValueStore, type OpenBaoStoreOptions } from './openbao-secret-value-store';
import { SecretStoreUnavailableError } from './secret-value-store';
import { startFakeOpenBao, type FakeOpenBao } from './test-helpers/fake-openbao';
import { describeSecretValueStoreContract } from './test-helpers/secret-value-store.contract';

/** Every temporary server, closed in `afterAll` so that a failed assertion does not leave one open. */
const opened: Server[] = [];

const listen = async (handler: RequestListener): Promise<{ server: Server; address: string }> => {
  const server = createServer(handler);
  opened.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, address: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
};

const shut = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

/** An address that refuses connections: a port that was just released. */
const closedAddress = async (): Promise<string> => {
  const { server, address } = await listen(() => undefined);
  await shut(server);
  return address;
};

const errorOf = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => undefined,
    (reason: unknown) => reason,
  );

describe('OpenBaoSecretValueStore', () => {
  let fake: FakeOpenBao;

  beforeAll(async () => {
    fake = await startFakeOpenBao();
  });

  afterAll(async () => {
    await Promise.all(opened.map(shut));
    await fake.close();
  });

  beforeEach(() => {
    fake.setMode('ok');
  });

  const makeStore = (overrides: Partial<OpenBaoStoreOptions> = {}): OpenBaoSecretValueStore =>
    new OpenBaoSecretValueStore({
      id: 'bao',
      address: fake.address,
      mount: 'everyday',
      readToken: async () => fake.token,
      ...overrides,
    });

  const requestsSince = (mark: number) => fake.requests.slice(mark);

  it('has the given id, the openbao kind and a locked area', () => {
    const store = makeStore();

    expect([store.id, store.kind, store.lockedArea]).toEqual(['bao', 'openbao', true]);
  });

  it('put sends POST <mount>/data/<key> with the token header and {"data":{"value":V}}', async () => {
    const mark = fake.requests.length;

    await makeStore().put('low/abc/1-2', 'v-put');

    const [request, ...rest] = requestsSince(mark);
    expect(rest).toEqual([]);
    expect(request).toMatchObject({ method: 'POST', path: '/v1/everyday/data/low/abc/1-2' });
    expect(request.headers['x-vault-token']).toBe(fake.token);
    expect(request.body).toEqual({ data: { value: 'v-put' } });
    expect(fake.valueOf('everyday', 'low/abc/1-2')).toBe('v-put');
  });

  it('the namespace option is sent as X-Vault-Namespace, and is absent without it', async () => {
    const mark = fake.requests.length;

    await makeStore({ namespace: 'team/a' }).get('low/ns');
    await makeStore().get('low/ns');

    const [withNamespace, without] = requestsSince(mark);
    expect(withNamespace.headers['x-vault-namespace']).toBe('team/a');
    expect(without.headers).not.toHaveProperty('x-vault-namespace');
  });

  it('get maps 404 to null and 200 to data.data.value', async () => {
    const store = makeStore();

    await expect(store.get('low/get-absent')).resolves.toBeNull();
    await store.put('low/get-present', 'v-get');
    await expect(store.get('low/get-present')).resolves.toBe('v-get');
  });

  it('delete calls DELETE <mount>/metadata/<key> and accepts 404', async () => {
    const store = makeStore();
    await store.put('low/gone', 'value');
    const mark = fake.requests.length;

    await store.delete('low/gone');

    expect(requestsSince(mark)).toEqual([
      expect.objectContaining({ method: 'DELETE', path: '/v1/everyday/metadata/low/gone' }),
    ]);
    expect(fake.keys('everyday')).not.toContain('low/gone');

    const absent = await listen((_request, response) => response.writeHead(404).end('{"errors":[]}'));
    await expect(makeStore({ address: absent.address }).delete('low/gone')).resolves.toBeUndefined();
  });

  it.each(['{"errors":[]}', '{"data":{"data":null,"metadata":{"deletion_time":"2026-01-01T00:00:00Z"}}}'])(
    'a 404 that OpenBao answers for a missing value means absent: %s',
    async (body) => {
      const absent = await listen((_request, response) => response.writeHead(404).end(body));
      const store = makeStore({ address: absent.address });

      await expect(store.get('low/a')).resolves.toBeNull();
      await expect(store.delete('low/a')).resolves.toBeUndefined();
    },
  );

  it.each([
    '',
    '{}',
    '<html><body>404 Not Found</body></html>',
    'null',
    '[]',
    '{"data":null}',
    '{"errors":null,"data":{}}',
    '{"errors":["no handler for route"]}',
  ])('a 404 that is not an OpenBao answer for a missing value throws unreachable: "%s"', async (body) => {
    const misrouted = await listen((_request, response) => response.writeHead(404).end(body));
    const store = makeStore({ address: misrouted.address });

    for (const call of [store.get('low/a'), store.delete('low/a')]) {
      await expect(errorOf(call)).resolves.toMatchObject({ failure: 'unreachable' });
    }
  });

  it('get on an unknown mount throws unreachable, not null', async () => {
    const error = await errorOf(makeStore({ mount: 'nowhere' }).get('low/a'));

    expect(error).toBeInstanceOf(SecretStoreUnavailableError);
    expect(error).toMatchObject({ failure: 'unreachable', message: 'secret store bao is unreachable' });
  });

  it('delete on an unknown mount throws unreachable', async () => {
    await expect(errorOf(makeStore({ mount: 'nowhere' }).delete('low/a'))).resolves.toMatchObject({
      failure: 'unreachable',
      message: 'secret store bao is unreachable',
    });
  });

  it('put on an unknown mount throws unreachable', async () => {
    await expect(errorOf(makeStore({ mount: 'nowhere' }).put('low/a', 'v'))).resolves.toMatchObject({
      failure: 'unreachable',
      message: 'secret store bao is unreachable',
    });
    expect(fake.keys('nowhere')).toEqual([]);
  });

  it('503 on get throws locked; 403 throws denied; 500 throws unreachable; a closed port throws unreachable', async () => {
    const failureOf = (store: OpenBaoSecretValueStore) => errorOf(store.get('low/a'));

    fake.setMode('locked');
    await expect(failureOf(makeStore())).resolves.toMatchObject({ storeId: 'bao', failure: 'locked' });
    fake.setMode('error');
    await expect(failureOf(makeStore())).resolves.toMatchObject({ failure: 'unreachable' });
    fake.setMode('ok');
    await expect(failureOf(makeStore({ readToken: async () => 'other' }))).resolves.toMatchObject({ failure: 'denied' });
    await expect(failureOf(makeStore({ address: await closedAddress() }))).resolves.toMatchObject({ failure: 'unreachable' });
    await expect(failureOf(makeStore({ address: await closedAddress() }))).resolves.toBeInstanceOf(SecretStoreUnavailableError);
  });

  it.each([401, 403])('%i throws denied from put, get and delete', async (status) => {
    const refusing = await listen((_request, response) => response.writeHead(status).end());
    const store = makeStore({ address: refusing.address });

    for (const call of [store.put('low/a', 'v'), store.get('low/a'), store.delete('low/a')]) {
      await expect(errorOf(call)).resolves.toMatchObject({ failure: 'denied' });
    }
  });

  it('a request slower than timeoutMs throws unreachable', async () => {
    fake.setMode('slow');

    await expect(errorOf(makeStore({ timeoutMs: 50 }).get('low/a'))).resolves.toMatchObject({ failure: 'unreachable' });
  });

  it('no thrown error message contains the value or the token', async () => {
    const value = 'SENTINEL-VALUE-7f3a';
    const token = 'SENTINEL-TOKEN-91bc';
    const store = makeStore({ readToken: async () => token });
    const errors: unknown[] = [];

    for (const mode of ['ok', 'locked', 'error'] as const) {
      fake.setMode(mode);
      errors.push(await errorOf(store.put('low/a', value)));
      errors.push(await errorOf(store.get('low/a')));
      errors.push(await errorOf(store.delete('low/a')));
    }
    // A token that is not a legal header value makes the transport itself throw.
    errors.push(await errorOf(makeStore({ readToken: async () => `${token}\n${token}` }).put('low/a', value)));

    expect(errors).toHaveLength(10);
    for (const error of errors) {
      expect(error).toBeInstanceOf(SecretStoreUnavailableError);
      const shown = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack}`;
      expect(shown).not.toContain(value);
      expect(shown).not.toContain(token);
      expect((error as Error).message).toMatch(/^secret store bao is (unreachable|locked|denied)$/);
    }
  });

  it('a token that cannot be read throws denied without the reason', async () => {
    const store = makeStore({
      readToken: async () => {
        throw new Error('ENOENT: /some/token/file');
      },
    });
    const mark = fake.requests.length;

    await expect(errorOf(store.get('low/a'))).resolves.toMatchObject({
      failure: 'denied',
      message: 'secret store bao is denied',
    });
    await expect(store.renewToken()).resolves.toBe(false);
    expect(requestsSince(mark)).toEqual([]);
  });

  it('white space around the token is not sent', async () => {
    const mark = fake.requests.length;

    await makeStore({ readToken: async () => `${fake.token}\n` }).get('low/a');

    expect(requestsSince(mark)[0].headers['x-vault-token']).toBe(fake.token);
  });

  it('a redirect is not followed', async () => {
    const mark = fake.requests.length;
    const redirecting = await listen((request, response) =>
      response.writeHead(307, { Location: `${fake.address}${request.url}` }).end(),
    );

    await expect(errorOf(makeStore({ address: redirecting.address }).get('low/a'))).resolves.toMatchObject({
      failure: 'unreachable',
    });
    expect(requestsSince(mark)).toEqual([]);
  });

  it('a response body over 1 MiB throws unreachable', async () => {
    const value = 'x'.repeat(1024 * 1024);
    const large = await listen((_request, response) =>
      response.writeHead(200).end(JSON.stringify({ data: { data: { value } } })),
    );

    await expect(errorOf(makeStore({ address: large.address }).get('low/a'))).resolves.toMatchObject({
      failure: 'unreachable',
    });
  });

  it.each(['not json', 'null', '{"data":{"data":{"other":"v"}}}'])(
    'a 200 answer to get without a string value throws unreachable: %s',
    async (body) => {
      const odd = await listen((_request, response) => response.writeHead(200).end(body));

      await expect(errorOf(makeStore({ address: odd.address }).get('low/a'))).resolves.toMatchObject({
        failure: 'unreachable',
      });
    },
  );

  it('health maps 200 -> {true,false}, 503 -> {true,true}, 501 and a closed port -> {false,false}', async () => {
    const mark = fake.requests.length;

    await expect(makeStore().health()).resolves.toEqual({ reachable: true, locked: false });
    expect(requestsSince(mark)[0]).toMatchObject({ method: 'GET', path: '/v1/sys/health' });
    expect(requestsSince(mark)[0].headers).not.toHaveProperty('x-vault-token');
    fake.setMode('locked');
    await expect(makeStore().health()).resolves.toEqual({ reachable: true, locked: true });

    const uninitialised = await listen((_request, response) => response.writeHead(501).end());
    await expect(makeStore({ address: uninitialised.address }).health()).resolves.toEqual({
      reachable: false,
      locked: false,
    });
    await expect(makeStore({ address: await closedAddress() }).health()).resolves.toEqual({
      reachable: false,
      locked: false,
    });
  });

  it('health sends no token and no namespace header, even when a namespace is configured', async () => {
    const mark = fake.requests.length;

    await expect(makeStore({ namespace: 'team/a' }).health()).resolves.toEqual({ reachable: true, locked: false });

    const [request] = requestsSince(mark);
    expect(request.headers).not.toHaveProperty('x-vault-token');
    expect(request.headers).not.toHaveProperty('x-vault-namespace');
  });

  it.each([429, 472, 473])('health maps %i -> {true,false}', async (status) => {
    const standby = await listen((_request, response) => response.writeHead(status).end());

    await expect(makeStore({ address: standby.address }).health()).resolves.toEqual({ reachable: true, locked: false });
  });

  it('an http: address that is not loopback is refused in the constructor', () => {
    expect(() => makeStore({ address: 'http://bao.example.com:8200' })).toThrow('invalid secret store address');
    expect(() => makeStore({ address: 'http://127.0.0.1.example.com:8200' })).toThrow('invalid secret store address');
    for (const address of ['http://localhost:8200', 'http://[::1]:8200', 'https://bao.example.com:8200']) {
      expect(() => makeStore({ address })).not.toThrow();
    }
  });

  it.each(['', 'ftp://127.0.0.1', 'https://user:pass@host:8200', 'https://host:8200/prefix', 'https://host:8200?a=1'])(
    'an address that is not a bare http(s) origin is refused: "%s"',
    (address) => {
      expect(() => makeStore({ address })).toThrow(/^invalid secret store address$/);
    },
  );

  it.each(['', '-a', 'a/b', '..', 'a b', 'a'.repeat(65)])('a bad mount is refused: "%s"', (mount) => {
    expect(() => makeStore({ mount })).toThrow(/^invalid secret store mount$/);
  });

  it.each(['', '/a', '..', 'a\r\nb', 'a'.repeat(129)])('a bad namespace is refused: "%s"', (namespace) => {
    expect(() => makeStore({ namespace })).toThrow(/^invalid secret store namespace$/);
  });

  it('a bad key is refused and no request reaches the server', async () => {
    const store = makeStore();
    const mark = fake.requests.length;

    for (const call of [store.put('../x', 'v'), store.get('A'), store.delete('a?b')]) {
      await expect(call).rejects.toThrow('invalid secret store key');
    }
    expect(requestsSince(mark)).toEqual([]);
  });

  it('renewToken answers true on 200 and false on 403', async () => {
    const mark = fake.requests.length;

    await expect(makeStore().renewToken()).resolves.toBe(true);
    expect(requestsSince(mark)[0]).toMatchObject({ method: 'POST', path: '/v1/auth/token/renew-self' });
    await expect(makeStore({ readToken: async () => 'other' }).renewToken()).resolves.toBe(false);
    await expect(makeStore({ address: await closedAddress() }).renewToken()).resolves.toBe(false);
  });

  it('the token is read again on every call', async () => {
    let reads = 0;
    const store = makeStore({ readToken: async () => `token-${++reads}` });
    const mark = fake.requests.length;

    await errorOf(store.get('low/a'));
    await errorOf(store.get('low/a'));
    await store.renewToken();

    expect(requestsSince(mark).map((request) => request.headers['x-vault-token'])).toEqual([
      'token-1',
      'token-2',
      'token-3',
    ]);
  });

  describeSecretValueStoreContract('openbao over the fake', () => makeStore());
});
