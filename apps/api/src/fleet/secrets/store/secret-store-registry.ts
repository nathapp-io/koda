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

/** How long a store's health answer is reused. */
export const SECRET_STORE_HEALTH_TTL_MS = 30_000;

/** A bound store's last health. Health only: nothing read from the store, nothing about where it is. */
export interface SecretStoreHealthSnapshot {
  storeId: string;
  reachable: boolean;
  locked: boolean;
  checkedAt: Date;
  /**
   * When the store was first seen locked, or unreachable, without interruption; null while healthy, and when
   * the start is unknown because it was never seen healthy.
   */
  since: Date | null;
}

export interface SecretStoreRegistry {
  /** Null when the level is not bound. */
  storeFor(level: SecretLevel): SecretValueStore | null;
  storeById(id: string): SecretValueStore | null;
  bindings(): ReadonlyArray<{ level: SecretLevel; storeId: string | null }>;
  stores(): ReadonlyArray<SecretValueStore>;
  /** Bound stores only, each checked at most once per `SECRET_STORE_HEALTH_TTL_MS`. Never rejects for a store. */
  healthSnapshot(now: Date): Promise<ReadonlyArray<SecretStoreHealthSnapshot>>;
}

type StoreState = 'healthy' | 'locked' | 'unreachable';

/** The state a health answer is reported as: locked says more than unreachable. */
const storeState = ({ reachable, locked }: { reachable: boolean; locked: boolean }): StoreState =>
  locked ? 'locked' : reachable ? 'healthy' : 'unreachable';

/** A state's start: known only when the state it replaced had a known start, or was healthy. */
function stateSince(state: StoreState, previous: SecretStoreHealthSnapshot | undefined, now: Date): Date | null {
  if (state === 'healthy' || previous === undefined) return null;
  if (storeState(previous) === state) return previous.since;
  return storeState(previous) === 'healthy' || previous.since !== null ? now : null;
}

/** The lookups every registry shares. Defining a store binds nothing. */
export abstract class BoundSecretStoreRegistry implements SecretStoreRegistry {
  private readonly byId: ReadonlyMap<string, SecretValueStore>;
  private readonly lastHealth = new Map<string, SecretStoreHealthSnapshot>();
  private readonly pendingHealth = new Map<string, Promise<SecretStoreHealthSnapshot>>();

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

  healthSnapshot(now: Date): Promise<ReadonlyArray<SecretStoreHealthSnapshot>> {
    const bound = new Set(Object.values(this.boundStoreIds));
    return Promise.all(this.stores().filter((store) => bound.has(store.id)).map((store) => this.healthFor(store, now)));
  }

  private healthFor(store: SecretValueStore, now: Date): Promise<SecretStoreHealthSnapshot> {
    const last = this.lastHealth.get(store.id);
    if (last && now.getTime() - last.checkedAt.getTime() <= SECRET_STORE_HEALTH_TTL_MS) return Promise.resolve(last);
    const pending = this.pendingHealth.get(store.id);
    if (pending) return pending;
    const check = this.checkHealth(store, now).finally(() => this.pendingHealth.delete(store.id));
    this.pendingHealth.set(store.id, check);
    return check;
  }

  private async checkHealth(store: SecretValueStore, now: Date): Promise<SecretStoreHealthSnapshot> {
    // `health()` never throws by contract; a store that breaks it is counted as not reachable.
    const { reachable, locked } = await Promise.resolve()
      .then(() => store.health())
      .catch(() => ({ reachable: false, locked: false }));
    const since = stateSince(storeState({ reachable, locked }), this.lastHealth.get(store.id), now);
    const next = { storeId: store.id, reachable, locked, checkedAt: now, since };
    this.lastHealth.set(store.id, next);
    return next;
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
