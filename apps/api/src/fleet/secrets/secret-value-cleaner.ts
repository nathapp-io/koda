import { Inject, Injectable, Logger } from '@nestjs/common';
import { REPO_VALUE_REFS_MAX, SECRET_REPOSITORY, type ISecretRepository, type SecretValueRef } from './secret.domain';
import { SECRET_STORE_REGISTRY, type SecretStoreRegistry } from './store/secret-store-registry';
import { describeStoreError, SecretStoreUnavailableError, type SecretStoreFailure } from './store/secret-value-store';

export type { SecretValueRef } from './secret.domain';

const describeRef = ({ secretId, storeId, storeKey }: SecretValueRef): string =>
  `secretId=${secretId} storeId=${storeId} storeKey=${storeKey}`;

/** Removes values no row points at any more. A value left behind is logged, never an error. */
@Injectable()
export class SecretValueCleaner {
  private readonly logger = new Logger(SecretValueCleaner.name);

  constructor(
    @Inject(SECRET_STORE_REGISTRY) private readonly registry: SecretStoreRegistry,
    @Inject(SECRET_REPOSITORY) private readonly repository: ISecretRepository,
  ) {}

  /**
   * Best effort, never throws: one warning per value left behind. A store found unreachable or locked is not
   * called again for the rest of the refs, so each of them does not wait out its own deadline. Call it
   * outside any transaction.
   */
  async discard(refs: readonly SecretValueRef[]): Promise<void> {
    const down = new Map<string, SecretStoreFailure>();
    for (const ref of refs) {
      const known = down.get(ref.storeId);
      if (known) {
        this.logger.warn(`secret value left behind, its store is ${known}: ${describeRef(ref)}`);
        continue;
      }
      const failure = await this.discardOne(ref);
      if (failure) down.set(ref.storeId, failure);
    }
  }

  /**
   * The values of a repo's REPO-scoped secrets; read BEFORE the repo row is deleted. Call it inside the
   * deleting transaction, after the repo row is locked: the secret rows stay locked until it ends, so no
   * rotation can move a value between this read and the delete.
   */
  async valueRefsOfRepo(repoId: string): Promise<SecretValueRef[]> {
    const refs = await this.repository.listValueRefsOfRepoForUpdate(repoId);
    if (refs.length >= REPO_VALUE_REFS_MAX) {
      this.logger.warn(
        `secret values of repo repoId=${repoId} reached the cap of ${REPO_VALUE_REFS_MAX}; any beyond it are left behind`,
      );
    }
    return refs;
  }

  /** Answers the failure when the store cannot serve any call now, otherwise null. */
  private async discardOne(ref: SecretValueRef): Promise<SecretStoreFailure | null> {
    try {
      const store = this.registry.storeById(ref.storeId);
      if (!store) {
        this.logger.warn(`secret value left behind, its store is not configured: ${describeRef(ref)}`);
        return null;
      }
      await store.delete(ref.storeKey);
      return null;
    } catch (error) {
      this.logger.warn(`secret value left behind, delete failed with ${describeStoreError(error)}: ${describeRef(ref)}`);
      const down = error instanceof SecretStoreUnavailableError && error.failure !== 'denied';
      return down ? error.failure : null;
    }
  }
}
