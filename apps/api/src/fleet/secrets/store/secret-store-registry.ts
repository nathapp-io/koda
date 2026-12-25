import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import {
  SECRET_LEVELS,
  SECRET_STORES_CFG,
  type ISecretStoresConfig,
  type OpenBaoStoreDefinition,
  type SecretLevel,
} from '../../../config/secret-stores.config';
import { OpenBaoSecretValueStore } from './openbao-secret-value-store';
import type { SecretValueStore } from './secret-value-store';

export const SECRET_STORE_REGISTRY = Symbol('SECRET_STORE_REGISTRY');

export interface SecretStoreRegistry {
  /** Null when the level is not bound. */
  storeFor(level: SecretLevel): SecretValueStore | null;
  storeById(id: string): SecretValueStore | null;
  bindings(): ReadonlyArray<{ level: SecretLevel; storeId: string | null }>;
  stores(): ReadonlyArray<SecretValueStore>;
}

/** The lookups every registry shares. Defining a store binds nothing. */
export abstract class BoundSecretStoreRegistry implements SecretStoreRegistry {
  private readonly byId: ReadonlyMap<string, SecretValueStore>;

  protected constructor(
    stores: ReadonlyArray<SecretValueStore>,
    private readonly boundStoreIds: Readonly<Partial<Record<SecretLevel, string>>>,
  ) {
    this.byId = new Map(stores.map((store) => [store.id, store]));
  }

  storeFor(level: SecretLevel): SecretValueStore | null {
    const id = this.boundStoreIds[level];
    return id === undefined ? null : this.storeById(id);
  }

  storeById(id: string): SecretValueStore | null {
    return this.byId.get(id) ?? null;
  }

  bindings(): ReadonlyArray<{ level: SecretLevel; storeId: string | null }> {
    return SECRET_LEVELS.map((level) => ({ level, storeId: this.boundStoreIds[level] ?? null }));
  }

  stores(): ReadonlyArray<SecretValueStore> {
    return [...this.byId.values()];
  }
}

const RENEW_INTERVAL_MS = 6 * 60 * 60 * 1000;

interface Renewable {
  renewToken(): Promise<boolean>;
}

const isRenewable = (store: SecretValueStore): store is SecretValueStore & Renewable => 'renewToken' in store;

/** Read once, at start. The message does not echo the file or its path. */
function readCaCert(id: string, path: string): string {
  let pem: string;
  try {
    pem = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`secret stores: stores.${id}.caCertFile cannot be read`);
  }
  // An empty `ca` would silently drop the pin.
  if (!pem.trim()) throw new Error(`secret stores: stores.${id}.caCertFile is empty`);
  // Parses the first certificate of the file: a wrong file would otherwise fail only at the first call.
  try {
    new X509Certificate(pem);
  } catch {
    throw new Error(`secret stores: stores.${id}.caCertFile is not a certificate`);
  }
  return pem;
}

/** Read at every call, so a replaced token file is picked up. */
async function readTokenFile(path: string): Promise<string> {
  const token = (await readFile(path, 'utf8')).trim();
  if (!token) throw new Error('the secret store token file is empty');
  return token;
}

function buildStore(id: string, definition: OpenBaoStoreDefinition): SecretValueStore {
  const { address, mount, namespace, tokenFile, caCertFile } = definition;
  const caCert = caCertFile === undefined ? undefined : readCaCert(id, caCertFile);
  try {
    return new OpenBaoSecretValueStore({
      id,
      address,
      mount,
      namespace,
      readToken: () => readTokenFile(tokenFile),
      ...(caCert !== undefined && { caCert }),
    });
  } catch (error) {
    // The adapter's messages never echo what was configured.
    const reason = error instanceof Error ? error.message : 'cannot be built';
    throw new Error(`secret stores: stores.${id}: ${reason}`);
  }
}

/** The stores and bindings of the API's configuration. */
@Injectable()
export class ConfiguredSecretStoreRegistry
  extends BoundSecretStoreRegistry
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(ConfiguredSecretStoreRegistry.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(@Inject(SECRET_STORES_CFG) config: ISecretStoresConfig) {
    super(
      Object.entries(config.stores).map(([id, definition]) => buildStore(id, definition)),
      config.bindings,
    );
  }

  onModuleInit(): void {
    // Also at start: an API restarted more often than the interval would otherwise let the token expire.
    void this.renewAll();
    this.timer = setInterval(() => void this.renewAll(), RENEW_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Never throws. */
  async renewAll(): Promise<void> {
    await Promise.all(
      this.stores()
        .filter(isRenewable)
        .map(async (store) => {
          const renewed = await store.renewToken().catch(() => false);
          if (!renewed) this.logger.warn(`token renewal failed for secret store ${store.id}`);
        }),
    );
  }
}
