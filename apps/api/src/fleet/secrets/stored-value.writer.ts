import { HttpStatus, Inject, Injectable, type Logger } from '@nestjs/common';
import { AppException } from '@nathapp/nestjs-common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import type { SecretLevel } from '../../config/secret-stores.config';
import { SecretValueCleaner } from './secret-value-cleaner';
import type { SecretValueRef } from './secret.domain';
import { SECRET_STORE_REGISTRY, type SecretStoreRegistry } from './store/secret-store-registry';
import { describeStoreError, type SecretValueStore } from './store/secret-value-store';

/** Where the warnings about one kind of stored value are written, and what they call it. */
export interface ValueLog {
  logger: Logger;
  label: string;
}

export interface CommitOptions<T> {
  log: ValueLog;
  /** The value already written for this work; removed when the work itself fails. */
  written?: SecretValueRef;
  /** The values that may be unreferenced when the outcome of the commit is unknown. */
  atRisk?: (result: T) => SecretValueRef[];
  /** The error to throw for what the transaction threw. */
  translate?: (error: unknown) => unknown;
}

/**
 * The rules for a value a row points at: it is written to the store before the row, never inside a
 * transaction, so a row never points at a value that was not stored; and when a value may be removed again.
 */
@Injectable()
export class StoredValueWriter {
  constructor(
    @Inject(SECRET_STORE_REGISTRY) private readonly registry: SecretStoreRegistry,
    private readonly cleaner: SecretValueCleaner,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  /** The store bound to a level; 503 when none is. */
  boundStore(level: SecretLevel): SecretValueStore {
    const store = this.registry.storeFor(level);
    if (!store) throw this.unavailable('fleet.secrets.levelUnbound');
    return store;
  }

  /** Writes a value, or removes what may have been written and answers 503. */
  async put(store: SecretValueStore, ref: SecretValueRef, value: string, { logger, label }: ValueLog): Promise<void> {
    try {
      await store.put(ref.storeKey, value);
    } catch (error) {
      logger.warn(
        `${label} write failed with ${describeStoreError(error)}: secretId=${ref.secretId} storeId=${ref.storeId}`,
      );
      // A write that failed here (a timeout) may still have been applied by the store.
      await this.cleaner.discard([ref]);
      throw this.unavailable('fleet.secrets.storeUnavailable');
    }
  }

  /** The value a row points at, or null when the store holds none; 503 when it cannot be asked. */
  async read(ref: SecretValueRef, { logger, label }: ValueLog): Promise<string | null> {
    const store = this.registry.storeById(ref.storeId);
    if (!store) throw this.unavailable('fleet.secrets.storeUnavailable');
    try {
      return await store.get(ref.storeKey);
    } catch (error) {
      logger.warn(
        `${label} read failed with ${describeStoreError(error)}: secretId=${ref.secretId} storeId=${ref.storeId}`,
      );
      throw this.unavailable('fleet.secrets.storeUnavailable');
    }
  }

  /**
   * One transaction. When the work itself threw, nothing can have committed and the value written for it is
   * removed. When the work finished and the transaction still failed, the outcome of COMMIT is unknown (a
   * connection dropped while the database was finishing it), so no value is removed: the ones that may now
   * be unreferenced are logged.
   */
  async commit<T>(work: () => Promise<T>, options: CommitOptions<T>): Promise<T> {
    const { log, written, atRisk, translate } = options;
    const outcome: { finished?: { result: T } } = {};
    try {
      return await this.txManager.run(async () => {
        const result = await work();
        outcome.finished = { result };
        return result;
      });
    } catch (error) {
      if (outcome.finished) this.warnUnknownOutcome(log, atRisk?.(outcome.finished.result) ?? []);
      else if (written) await this.cleaner.discard([written]);
      throw translate ? translate(error) : error;
    }
  }

  private warnUnknownOutcome({ logger, label }: ValueLog, refs: readonly SecretValueRef[]): void {
    if (refs.length === 0) return;
    const where = refs
      .map(({ secretId, storeId, storeKey }) => `secretId=${secretId} storeId=${storeId} storeKey=${storeKey}`)
      .join(', ');
    logger.warn(`${label} may be unreferenced, the outcome of a commit is unknown: ${where}`);
  }

  /** The 503 of a value the store cannot take or give. */
  unavailable(key: string): AppException {
    return new AppException(HttpStatus.SERVICE_UNAVAILABLE, {}, key, HttpStatus.SERVICE_UNAVAILABLE);
  }
}
