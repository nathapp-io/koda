import { Inject, Injectable, Logger } from '@nestjs/common';
import { REPO_VALUE_REFS_MAX, SECRET_REPOSITORY, type ISecretRepository, type SecretValueRef } from './secret.domain';
import { SECRET_STORE_REGISTRY, type SecretStoreRegistry } from './store/secret-store-registry';

export type { SecretValueRef } from './secret.domain';

/** Removes values no row points at any more. A value left behind is logged, never an error. */
@Injectable()
export class SecretValueCleaner {
  private readonly logger = new Logger(SecretValueCleaner.name);

  constructor(
    @Inject(SECRET_STORE_REGISTRY) private readonly registry: SecretStoreRegistry,
    @Inject(SECRET_REPOSITORY) private readonly repository: ISecretRepository,
  ) {}

  /** Best effort, never throws: one warning per failure. Call it outside any transaction. */
  async discard(refs: readonly SecretValueRef[]): Promise<void> {
    for (const ref of refs) await this.discardOne(ref);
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

  private async discardOne({ secretId, storeId, storeKey }: SecretValueRef): Promise<void> {
    const where = `secretId=${secretId} storeId=${storeId} storeKey=${storeKey}`;
    try {
      const store = this.registry.storeById(storeId);
      if (!store) {
        this.logger.warn(`secret value left behind, its store is not configured: ${where}`);
        return;
      }
      await store.delete(storeKey);
    } catch (error) {
      // The name only: a store's own message is not trusted to be free of the value.
      const name = error instanceof Error ? error.name : 'unknown';
      this.logger.warn(`secret value left behind, delete failed with ${name}: ${where}`);
    }
  }
}
