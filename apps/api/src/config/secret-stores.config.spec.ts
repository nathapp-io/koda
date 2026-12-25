import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { restoreEnvAfterEach } from '../common/test-helpers/restore-env';
import { parseSecretStoresConfig, SECRET_STORES_CFG, secretStoresConfig } from './secret-stores.config';

const FILE = 'KODA_SECRET_STORES_FILE';
const INLINE = 'KODA_SECRET_STORES';

const STORE = {
  kind: 'openbao',
  address: 'https://bao.example.test:8200',
  mount: 'everyday',
  tokenFile: '/run/secrets/openbao-token',
  caCertFile: '/run/secrets/openbao-ca.pem',
};
const DOCUMENT = { stores: { bao: STORE }, bindings: { low: 'bao', standard: 'bao' } };

const noFile = (): string => {
  throw new Error('no file expected');
};
const parseInline = (document: unknown) =>
  parseSecretStoresConfig({ [INLINE]: typeof document === 'string' ? document : JSON.stringify(document) }, noFile);
const withStore = (store: Record<string, unknown>) => ({ stores: { bao: store } });
const without = (field: keyof typeof STORE) =>
  Object.fromEntries(Object.entries(STORE).filter(([key]) => key !== field));

describe('parseSecretStoresConfig', () => {
  describe('source', () => {
    it('neither variable set gives empty stores and bindings', () => {
      expect(parseSecretStoresConfig({}, noFile)).toEqual({ stores: {}, bindings: {} });
    });

    it.each(['', '  \n\t '])('a variable set to %j counts as unset', (blank) => {
      expect(parseSecretStoresConfig({ [FILE]: blank, [INLINE]: blank }, noFile)).toEqual({
        stores: {},
        bindings: {},
      });
      expect(parseSecretStoresConfig({ [FILE]: blank, [INLINE]: JSON.stringify(DOCUMENT) }, noFile).stores).toEqual({
        bao: STORE,
      });
      expect(parseSecretStoresConfig({ [INLINE]: blank, [FILE]: '/cfg.json' }, () => JSON.stringify(DOCUMENT)).stores)
        .toEqual({ bao: STORE });
    });

    it('a file source and an inline source parse to the same config', () => {
      const read: string[] = [];
      const fromFile = parseSecretStoresConfig({ [FILE]: '/cfg.json' }, (path) => {
        read.push(path);
        return JSON.stringify(DOCUMENT);
      });

      expect(read).toEqual(['/cfg.json']);
      expect(fromFile).toEqual(parseInline(DOCUMENT));
    });

    it('refuses both variables set', () => {
      expect(() => parseSecretStoresConfig({ [FILE]: '/cfg.json', [INLINE]: '{}' }, noFile)).toThrow(
        new RegExp(`${FILE}.*${INLINE}`),
      );
    });

    it('names the variable, not the content, when the file cannot be read', () => {
      const read = (): string => {
        throw new Error('EACCES: hidden-content');
      };

      expect(() => parseSecretStoresConfig({ [FILE]: '/cfg.json' }, read)).toThrow(FILE);
      expect(() => parseSecretStoresConfig({ [FILE]: '/cfg.json' }, read)).not.toThrow(/hidden-content/);
    });

    it.each([FILE, INLINE])('refuses unparseable JSON from %s without echoing it', (variable) => {
      const env = { [variable]: variable === FILE ? '/cfg.json' : 'hidden-content' };
      const parse = () => parseSecretStoresConfig(env, () => 'hidden-content');

      expect(parse).toThrow(variable);
      expect(parse).not.toThrow(/hidden-content/);
    });
  });

  describe('shape', () => {
    it.each<[string, unknown, string]>([
      ['a document that is not an object', [], INLINE],
      ['an unknown top-level field', { extra: 1 }, 'extra'],
      ['stores that is not an object', { stores: [] }, 'stores must be an object'],
      ['bindings that is not an object', { bindings: 'bao' }, 'bindings'],
      ['a store that is not an object', { stores: { bao: 'x' } }, 'stores.bao'],
      ['an unknown store field', withStore({ ...STORE, token: 'x' }), 'stores.bao.token'],
      ['a store id with capitals', { stores: { Bao: STORE } }, 'stores.Bao'],
      ['a store id starting with a digit', { stores: { '1bao': STORE } }, 'stores.1bao'],
      ['a store id that is too long', { stores: { ['a'.repeat(33)]: STORE } }, `stores.${'a'.repeat(33)}`],
      ['the reserved store id', { stores: { local: STORE } }, 'stores.local'],
      ['an unknown kind', withStore({ ...STORE, kind: 'vault' }), 'stores.bao.kind'],
      ['a missing kind', withStore(without('kind')), 'stores.bao.kind'],
      ['a missing address', withStore(without('address')), 'stores.bao.address'],
      ['a missing mount', withStore(without('mount')), 'stores.bao.mount'],
      ['a missing tokenFile', withStore(without('tokenFile')), 'stores.bao.tokenFile'],
      ['a blank tokenFile', withStore({ ...STORE, tokenFile: ' ' }), 'stores.bao.tokenFile'],
      ['a namespace that is not a string', withStore({ ...STORE, namespace: 1 }), 'stores.bao.namespace'],
      ['an empty caCertFile', withStore({ ...STORE, caCertFile: '' }), 'stores.bao.caCertFile'],
      ['an unknown binding key', { ...DOCUMENT, bindings: { LOW: 'bao' } }, 'bindings.LOW'],
      ['a binding to an undefined store', { ...DOCUMENT, bindings: { low: 'other' } }, 'bindings.low'],
      ['a binding to an inherited name', { ...DOCUMENT, bindings: { low: 'constructor' } }, 'bindings.low'],
      ['a binding that is not a string', { ...DOCUMENT, bindings: { standard: null } }, 'bindings.standard'],
    ])('refuses %s and names the field', (_name, document, field) => {
      expect(() => parseInline(document)).toThrow(field);
    });

    it.each(['bao', 'other', null])('refuses a high binding to %j', (storeId) => {
      expect(() => parseInline({ ...DOCUMENT, bindings: { high: storeId } })).toThrow(
        'the high level cannot be bound in this version',
      );
    });

    it('binding keys are lower case in JSON and upper case in the result', () => {
      expect(parseInline(DOCUMENT).bindings).toEqual({ LOW: 'bao', STANDARD: 'bao' });
    });

    it('the example file parses', () => {
      const example = resolve(__dirname, '../../../../docs/deployment/openbao/secret-stores.example.json');
      const config = parseSecretStoresConfig({ [FILE]: example }, (path) => readFileSync(path, 'utf8'));

      expect(Object.keys(config.stores)).toEqual(['openbao']);
      expect(config.bindings).toEqual({ LOW: 'openbao', STANDARD: 'openbao' });
    });

    it('keeps the optional fields only when given', () => {
      const bare = { kind: 'openbao', address: STORE.address, mount: STORE.mount, tokenFile: STORE.tokenFile };

      expect(parseInline(withStore(bare))).toEqual({ stores: { bao: bare }, bindings: {} });
      expect(parseInline(withStore({ ...STORE, namespace: 'team' })).stores.bao).toEqual({
        ...STORE,
        namespace: 'team',
      });
    });
  });
});

describe('secretStores namespace', () => {
  restoreEnvAfterEach();
  const root = mkdtempSync(join(tmpdir(), 'koda-secret-stores-config-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('registers under the namespace named in the brief', () => {
    expect(SECRET_STORES_CFG).toBe('secretStores');
    expect(secretStoresConfig.KEY).toBe('CONFIGURATION(secretStores)');
  });

  it('reads the file named by the process environment', () => {
    const path = join(root, 'stores.json');
    writeFileSync(path, JSON.stringify(DOCUMENT));
    delete process.env[INLINE];
    process.env[FILE] = path;

    expect(secretStoresConfig().stores).toEqual({ bao: STORE });
  });
});
