import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { ISecretStoresConfig, OpenBaoStoreDefinition } from '../../../config/secret-stores.config';
import { OpenBaoSecretValueStore } from './openbao-secret-value-store';
import { ConfiguredSecretStoreRegistry, SECRET_STORE_REGISTRY } from './secret-store-registry';
import { SecretStoreUnavailableError, type SecretValueStore } from './secret-value-store';
import { InMemorySecretValueStore } from './test-helpers/in-memory-secret-value-store';
import { StaticSecretStoreRegistry } from './test-helpers/static-secret-store-registry';

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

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
    writeFileSync(caCertFile, 'a certificate');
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
