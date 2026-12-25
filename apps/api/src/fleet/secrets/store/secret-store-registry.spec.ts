import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { ISecretStoresConfig, OpenBaoStoreDefinition } from '../../../config/secret-stores.config';
import { OpenBaoSecretValueStore } from './openbao-secret-value-store';
import { ConfiguredSecretStoreRegistry, SECRET_STORE_HEALTH_TTL_MS, SECRET_STORE_REGISTRY } from './secret-store-registry';
import { SecretStoreUnavailableError, type SecretStoreHealth, type SecretValueStore } from './secret-value-store';
import { InMemorySecretValueStore } from './test-helpers/in-memory-secret-value-store';
import { StaticSecretStoreRegistry } from './test-helpers/static-secret-store-registry';

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

/** A self-signed public certificate; its private key was discarded when it was made. */
const CA_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIICoDCCAYgCCQC8lilBIvzOoDANBgkqhkiG9w0BAQsFADASMRAwDgYDVQQDDAd0
ZXN0LWNhMB4XDTI2MTIyNTEwMjYyN1oXDTM2MTIyMjEwMjYyN1owEjEQMA4GA1UE
AwwHdGVzdC1jYTCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBALlwcTdp
NHd7zLZG4Vs0uWz5d+8gv6hY+VQ3WS40IECE9VOMupil17kzUWiherlBEnssx2mv
uPeSED23KZLq2X9+Z4m0q8si/g0jJsgGi/5mN2mdrbUDeCPoj4+n26B3bt8iLVRu
XsHpZLxBH3n+Q2fvdmeIFBd7wnbxbRuW9L09YpgohctGkjESvJMIOGDAP9wiPTq9
los6jG9OgSRsDEkcxjscKFqxA/GlcQYKww638xpAROKFLlG+Im44Avm1v1yP28sN
WZ42ZpVMjCBQgBXwVm2Or/tyiMUxM7hXFYUoU3qRnAYQyIMYDmiW0Ky8BWnDo1ye
fzoMckp7KuQdyucCAwEAATANBgkqhkiG9w0BAQsFAAOCAQEAG2HVGPEpRT/jhDIe
mfk9jgM9hStPNwZs/jFYGroRrhy6WlNn0eMLV32agder1l44l7DRmMln/Qkh4zE0
7KlPtStKjx8/u1caBY3gdrqa8aXkZH50rmeNVPCGbWJuMwda6OtsaWOLXitZHU5R
OKkcDFOekKr2WDwkai4wU9dLGniae8EFMQoaEnLs2TLY3CY0icpcC0DFB5IPb02O
7posbDzG731sEaZ95+Kgki54y1QsRdx7rA57ixaN9UUFzF3mxoFL4bglBfYY3KJo
a7l3I14xuuMJM8ifU5+vEA90w5u4nJbWiZSdtbxCGG5dXpwgnjGfO0mM+Mq9Pl55
ojrZZw==
-----END CERTIFICATE-----
`;

const root = mkdtempSync(join(tmpdir(), 'koda-secret-store-registry-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const definition = (overrides: Partial<OpenBaoStoreDefinition> = {}): OpenBaoStoreDefinition => ({
  kind: 'openbao',
  address: 'https://bao.example.test:8200',
  mount: 'everyday',
  tokenFile: join(root, 'absent-token'),
  ...overrides,
});

describe('StaticSecretStoreRegistry', () => {
  const low = new InMemorySecretValueStore('low-store');
  const spare = new InMemorySecretValueStore('spare');
  const registry = new StaticSecretStoreRegistry([low, spare], { LOW: 'low-store' });

  it('storeFor answers the bound store and null for an unbound level', () => {
    expect(registry.storeFor('LOW')).toBe(low);
    expect(registry.storeFor('STANDARD')).toBeNull();
    expect(registry.storeFor('HIGH')).toBeNull();
  });

  it('a defined but unbound store is reachable by storeById and by no level', () => {
    expect(registry.storeById('spare')).toBe(spare);
    expect(registry.storeById('missing')).toBeNull();
    expect(registry.bindings().map(({ storeId }) => storeId)).not.toContain('spare');
  });

  it('bindings() lists all three levels with null for the unbound ones', () => {
    expect(registry.bindings()).toEqual([
      { level: 'LOW', storeId: 'low-store' },
      { level: 'STANDARD', storeId: null },
      { level: 'HIGH', storeId: null },
    ]);
  });

  it('stores() lists every store', () => {
    expect(registry.stores()).toEqual([low, spare]);
  });
});

describe('healthSnapshot', () => {
  const T0 = new Date('2026-10-05T12:00:00.000Z');
  const at = (ms: number) => new Date(T0.getTime() + ms);
  const UP: SecretStoreHealth = { reachable: true, locked: false };
  const LOCKED: SecretStoreHealth = { reachable: true, locked: true };
  const DOWN: SecretStoreHealth = { reachable: false, locked: false };

  /** A bound store whose next health answer the test sets. */
  const setup = (first: SecretStoreHealth = UP) => {
    const store = new InMemorySecretValueStore('bao');
    const health = vi.spyOn(store, 'health').mockResolvedValue(first);
    return { health, registry: new StaticSecretStoreRegistry([store], { LOW: 'bao' }) };
  };
  const past = SECRET_STORE_HEALTH_TTL_MS + 1;

  it('checks bound stores only, once per store however many levels it serves', async () => {
    const bound = new InMemorySecretValueStore('bao');
    const spare = new InMemorySecretValueStore('spare');
    const boundHealth = vi.spyOn(bound, 'health');
    const spareHealth = vi.spyOn(spare, 'health');
    const registry = new StaticSecretStoreRegistry([bound, spare], { LOW: 'bao', STANDARD: 'bao' });

    await expect(registry.healthSnapshot(T0)).resolves.toEqual([
      { storeId: 'bao', reachable: true, locked: false, checkedAt: T0, since: null },
    ]);
    expect(boundHealth).toHaveBeenCalledTimes(1);
    expect(spareHealth).not.toHaveBeenCalled();
  });

  it('keeps the answer until it is older than the TTL', async () => {
    const { registry, health } = setup();
    await registry.healthSnapshot(T0);
    health.mockResolvedValue(LOCKED);

    await expect(registry.healthSnapshot(at(SECRET_STORE_HEALTH_TTL_MS))).resolves.toMatchObject([{ locked: false, checkedAt: T0 }]);
    expect(health).toHaveBeenCalledTimes(1);
    await expect(registry.healthSnapshot(at(past))).resolves.toMatchObject([{ locked: true, checkedAt: at(past) }]);
    expect(health).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight check between concurrent callers', async () => {
    const { registry, health } = setup();
    let answer: (value: SecretStoreHealth) => void = () => undefined;
    health.mockReturnValue(new Promise<SecretStoreHealth>((resolve) => { answer = resolve; }));

    const both = Promise.all([registry.healthSnapshot(T0), registry.healthSnapshot(at(5))]);
    answer(LOCKED);
    const [first, second] = await both;

    expect(health).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
  });

  it('leaves since unknown for a store that was already down when first seen, however long it stays', async () => {
    const { registry } = setup(DOWN);
    await expect(registry.healthSnapshot(T0)).resolves.toMatchObject([{ since: null }]);
    await expect(registry.healthSnapshot(at(past))).resolves.toMatchObject([{ since: null, checkedAt: at(past) }]);
  });

  it('dates an outage from the first down answer after a healthy one, keeps it, and clears it on recovery', async () => {
    const { registry, health } = setup();
    await registry.healthSnapshot(T0);
    health.mockResolvedValue(DOWN);
    await expect(registry.healthSnapshot(at(past))).resolves.toMatchObject([{ since: at(past) }]);
    await expect(registry.healthSnapshot(at(2 * past))).resolves.toMatchObject([{ since: at(past), checkedAt: at(2 * past) }]);
    health.mockResolvedValue(UP);
    await expect(registry.healthSnapshot(at(3 * past))).resolves.toMatchObject([{ since: null }]);
  });

  it('starts since again when the store goes from one non-healthy state to the other', async () => {
    const { registry, health } = setup();
    await registry.healthSnapshot(T0);
    health.mockResolvedValue(DOWN);
    await registry.healthSnapshot(at(past));
    health.mockResolvedValue(LOCKED);
    await expect(registry.healthSnapshot(at(2 * past))).resolves.toMatchObject([{ locked: true, since: at(2 * past) }]);
  });

  it('keeps since unknown across a change of state when the store was never seen healthy', async () => {
    const { registry, health } = setup(DOWN);
    await registry.healthSnapshot(T0);
    health.mockResolvedValue(LOCKED);
    await expect(registry.healthSnapshot(at(past))).resolves.toMatchObject([{ locked: true, since: null }]);
  });

  it('continues an outage while the reported state stays locked, whatever reachable says', async () => {
    const { registry, health } = setup();
    await registry.healthSnapshot(T0);
    health.mockResolvedValue(LOCKED);
    await registry.healthSnapshot(at(past));
    health.mockResolvedValue({ reachable: false, locked: true });
    await expect(registry.healthSnapshot(at(2 * past))).resolves.toMatchObject([{ reachable: false, locked: true, since: at(past) }]);
  });

  it('counts a rejecting or throwing health() as unreachable, and checks again after the TTL', async () => {
    const { registry, health } = setup();
    await registry.healthSnapshot(T0);
    health.mockRejectedValueOnce(new Error('boom'));
    await expect(registry.healthSnapshot(at(past))).resolves.toMatchObject([{ reachable: false, locked: false, since: at(past) }]);
    health.mockImplementationOnce(() => { throw new Error('boom'); });
    await expect(registry.healthSnapshot(at(2 * past))).resolves.toMatchObject([{ reachable: false, since: at(past) }]);
    await expect(registry.healthSnapshot(at(3 * past))).resolves.toMatchObject([{ reachable: true, since: null }]);
  });
});

describe('ConfiguredSecretStoreRegistry', () => {
  let registry: ConfiguredSecretStoreRegistry | undefined;

  const build = (config: ISecretStoresConfig): ConfiguredSecretStoreRegistry => {
    registry = new ConfiguredSecretStoreRegistry(config);
    return registry;
  };

  afterEach(() => {
    registry?.onModuleDestroy();
    registry = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('has an injection token for the services built on it', () => {
    expect(typeof SECRET_STORE_REGISTRY).toBe('symbol');
  });

  it('builds one OpenBao store per definition and binds only what the bindings say', () => {
    const caCertFile = join(root, 'ca.pem');
    writeFileSync(caCertFile, CA_CERTIFICATE);
    const built = build({
      stores: { bao: definition(), spare: definition({ namespace: 'team', caCertFile }) },
      bindings: { LOW: 'bao' },
    });

    expect(built.stores().map((store) => [store.id, store.kind])).toEqual([
      ['bao', 'openbao'],
      ['spare', 'openbao'],
    ]);
    expect(built.storeFor('LOW')).toBe(built.storeById('bao'));
    expect(built.storeFor('STANDARD')).toBeNull();
    expect(built.storeById('spare')).not.toBeNull();
  });

  it('binds no level when nothing is configured', () => {
    const built = build({ stores: {}, bindings: {} });

    expect(built.stores()).toEqual([]);
    expect(built.bindings().map(({ storeId }) => storeId)).toEqual([null, null, null]);
  });

  it.each<[string, Partial<OpenBaoStoreDefinition>, string]>([
    ['address', { address: 'http://bao.example.test:8200' }, 'invalid secret store address'],
    ['mount', { mount: 'a/b' }, 'invalid secret store mount'],
  ])('stops on a bad %s', (_field, overrides, message) => {
    expect(() => build({ stores: { bao: definition(overrides) }, bindings: {} }))
      .toThrow(`secret stores: stores.bao: ${message}`);
  });

  it('stops on a missing CA file, naming the store and the field', () => {
    const config = { stores: { bao: definition({ caCertFile: join(root, 'absent-ca.pem') }) }, bindings: {} };

    expect(() => build(config)).toThrow('stores.bao.caCertFile');
  });

  it.each([
    ['empty', ''],
    ['blank', ' \n\t\n'],
  ])('stops on a CA file that is %s, naming the store and the field', (name, content) => {
    const caCertFile = join(root, `${name}-ca.pem`);
    writeFileSync(caCertFile, content);

    expect(() => build({ stores: { bao: definition({ caCertFile }) }, bindings: {} }))
      .toThrow('secret stores: stores.bao.caCertFile is empty');
  });

  it('stops on a CA file that is not a certificate, naming the store and the field', () => {
    const caCertFile = join(root, 'not-a-ca.pem');
    writeFileSync(caCertFile, 'not a certificate');

    expect(() => build({ stores: { bao: definition({ caCertFile }) }, bindings: {} }))
      .toThrow('secret stores: stores.bao.caCertFile is not a certificate');
  });

  describe('token file', () => {
    const tokens: (string | string[] | undefined)[] = [];
    const namespaces: (string | string[] | undefined)[] = [];
    let server: Server;
    let address: string;

    beforeAll(async () => {
      server = createServer((request, response) => {
        tokens.push(request.headers['x-vault-token']);
        namespaces.push(request.headers['x-vault-namespace']);
        response.end(JSON.stringify({ data: { data: { value: 'v' } } }));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((resolve) => void server.close(() => resolve())));

    const storeWith = (tokenFile: string): SecretValueStore => {
      const store = build({ stores: { bao: definition({ address, tokenFile }) }, bindings: {} }).storeById('bao');
      if (!store) throw new Error('the bao store was not built');
      return store;
    };

    it('is read and trimmed at every call', async () => {
      const tokenFile = join(root, 'rotating-token');
      writeFileSync(tokenFile, '  first\n');
      const store = storeWith(tokenFile);
      tokens.length = 0;

      await store.get('a/key');
      writeFileSync(tokenFile, 'second\n');
      await store.get('a/key');

      expect(tokens).toEqual(['first', 'second']);
    });

    it('sends the configured namespace with the call', async () => {
      const tokenFile = join(root, 'namespace-token');
      writeFileSync(tokenFile, 'first');
      const store = build({ stores: { bao: definition({ address, tokenFile, namespace: 'team' }) }, bindings: {} })
        .storeById('bao');
      namespaces.length = 0;

      await store?.get('a/key');

      expect(namespaces).toEqual(['team']);
    });

    it.each([
      ['missing', undefined],
      ['empty', ' \n'],
    ])('that is %s denies the call before any request', async (name, content) => {
      const tokenFile = join(root, `${name}-token`);
      if (content !== undefined) writeFileSync(tokenFile, content);
      const store = storeWith(tokenFile);
      tokens.length = 0;

      await expect(store.get('a/key')).rejects.toEqual(new SecretStoreUnavailableError('bao', 'denied'));
      expect(tokens).toEqual([]);
    });
  });

  describe('token renewal', () => {
    const config = { stores: { bao: definition(), spare: definition() }, bindings: {} };

    it('renews every store once at start', () => {
      vi.useFakeTimers();
      const renew = vi.spyOn(OpenBaoSecretValueStore.prototype, 'renewToken').mockResolvedValue(true);

      build(config).onModuleInit();

      expect(renew).toHaveBeenCalledTimes(2);
    });

    it('renewal runs every six hours and stops after onModuleDestroy', async () => {
      vi.useFakeTimers();
      const renew = vi.spyOn(OpenBaoSecretValueStore.prototype, 'renewToken').mockResolvedValue(true);
      const built = build(config);
      built.onModuleInit();
      renew.mockClear();

      await vi.advanceTimersByTimeAsync(SIX_HOURS_MS - 1);
      expect(renew).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(renew).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(SIX_HOURS_MS);
      expect(renew).toHaveBeenCalledTimes(4);

      built.onModuleDestroy();
      await vi.advanceTimersByTimeAsync(SIX_HOURS_MS);
      expect(renew).toHaveBeenCalledTimes(4);
    });

    it('warns with the store id only when a renewal fails, and never throws', async () => {
      vi.spyOn(OpenBaoSecretValueStore.prototype, 'renewToken').mockImplementation(async function (
        this: OpenBaoSecretValueStore,
      ) {
        if (this.id === 'bao') return false;
        throw new Error('hidden-detail');
      });
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      warn.mockClear();

      await expect(build(config).renewAll()).resolves.toBeUndefined();

      expect(warn.mock.calls).toEqual([
        ['token renewal failed for secret store bao'],
        ['token renewal failed for secret store spare'],
      ]);
    });
  });
});
