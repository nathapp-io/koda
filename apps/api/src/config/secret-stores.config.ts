import { registerAs } from '@nestjs/config';
import { readFileSync } from 'node:fs';

export const SECRET_STORES_CFG = 'secretStores';

export const SECRET_LEVELS = ['LOW', 'STANDARD', 'HIGH'] as const;
export type SecretLevel = (typeof SECRET_LEVELS)[number];

export interface OpenBaoStoreDefinition {
  kind: 'openbao';
  address: string;
  mount: string;
  namespace?: string;
  tokenFile: string;
  caCertFile?: string;
}

export interface ISecretStoresConfig {
  stores: Readonly<Record<string, OpenBaoStoreDefinition>>;
  bindings: Readonly<Partial<Record<SecretLevel, string>>>;
}

const FILE_VARIABLE = 'KODA_SECRET_STORES_FILE';
const INLINE_VARIABLE = 'KODA_SECRET_STORES';
const STORE_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
/** The built-in store. */
const RESERVED_STORE_ID = 'local';
const TOP_LEVEL_FIELDS: readonly string[] = ['stores', 'bindings'];
const STORE_FIELDS: readonly string[] = ['kind', 'address', 'mount', 'namespace', 'tokenFile', 'caCertFile'];
const BINDING_LEVELS: Readonly<Record<string, SecretLevel>> = { low: 'LOW', standard: 'STANDARD' };

/** Messages name a variable or a field, never what a file or a variable holds. */
const refuse = (message: string): Error => new Error(`secret stores: ${message}`);

function readObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw refuse(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertKnownFields(object: Record<string, unknown>, known: readonly string[], prefix: string): void {
  const unknownField = Object.keys(object).find((key) => !known.includes(key));
  if (unknownField !== undefined) throw refuse(`unknown field ${prefix}${unknownField}`);
}

function readText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw refuse(`${field} must be a non-empty string`);
  return value;
}

function parseStore(id: string, value: unknown): OpenBaoStoreDefinition {
  const field = `stores.${id}`;
  if (!STORE_ID_PATTERN.test(id)) throw refuse(`${field} is not a valid store id`);
  if (id === RESERVED_STORE_ID) throw refuse(`${field} uses a reserved store id`);
  const store = readObject(value, field);
  assertKnownFields(store, STORE_FIELDS, `${field}.`);
  if (store['kind'] !== 'openbao') throw refuse(`${field}.kind must be openbao`);
  const { namespace, caCertFile } = store;
  return {
    kind: 'openbao',
    address: readText(store['address'], `${field}.address`),
    mount: readText(store['mount'], `${field}.mount`),
    tokenFile: readText(store['tokenFile'], `${field}.tokenFile`),
    ...(namespace !== undefined && { namespace: readText(namespace, `${field}.namespace`) }),
    ...(caCertFile !== undefined && { caCertFile: readText(caCertFile, `${field}.caCertFile`) }),
  };
}

function parseBinding(
  key: string,
  value: unknown,
  stores: ISecretStoresConfig['stores'],
): [SecretLevel, string] {
  if (key === 'high') throw refuse('the high level cannot be bound in this version');
  if (!Object.hasOwn(BINDING_LEVELS, key)) throw refuse(`unknown field bindings.${key}`);
  const storeId = readText(value, `bindings.${key}`);
  if (!Object.hasOwn(stores, storeId)) throw refuse(`bindings.${key} names a store that is not defined`);
  return [BINDING_LEVELS[key], storeId];
}

/** The JSON text and the variable it came from, or null when neither variable is set. */
function readSource(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string,
): { variable: string; text: string } | null {
  const path = env[FILE_VARIABLE]?.trim();
  const inline = env[INLINE_VARIABLE]?.trim();
  if (path && inline) throw refuse(`set ${FILE_VARIABLE} or ${INLINE_VARIABLE}, not both`);
  if (inline) return { variable: INLINE_VARIABLE, text: inline };
  if (!path) return null;
  try {
    return { variable: FILE_VARIABLE, text: readFile(path) };
  } catch {
    throw refuse(`the file named by ${FILE_VARIABLE} cannot be read`);
  }
}

function parseJson({ variable, text }: { variable: string; text: string }): Record<string, unknown> {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    // The parser's message quotes the input.
    throw refuse(`${variable} does not hold valid JSON`);
  }
  return readObject(document, variable);
}

export function parseSecretStoresConfig(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string,
): ISecretStoresConfig {
  const source = readSource(env, readFile);
  if (source === null) return { stores: {}, bindings: {} };

  const document = parseJson(source);
  assertKnownFields(document, TOP_LEVEL_FIELDS, '');
  const { stores: rawStores = {}, bindings: rawBindings = {} } = document;
  const stores = Object.fromEntries(
    Object.entries(readObject(rawStores, 'stores')).map(([id, value]) => [id, parseStore(id, value)]),
  );
  const bindings = Object.fromEntries(
    Object.entries(readObject(rawBindings, 'bindings')).map(([key, value]) => parseBinding(key, value, stores)),
  );
  return { stores, bindings };
}

export const secretStoresConfig = registerAs(
  SECRET_STORES_CFG,
  (): ISecretStoresConfig => parseSecretStoresConfig(process.env, (path) => readFileSync(path, 'utf8')),
);
