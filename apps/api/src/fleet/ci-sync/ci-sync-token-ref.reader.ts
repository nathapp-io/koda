import { Inject, Injectable } from '@nestjs/common';
import type { SecretValueRef } from '../secrets/secret.domain';
import { CI_TARGET_REPOSITORY, type CiCredential, type ICiTargetRepository } from './ci-target.domain';

export const syncTokenRefId = (repoId: string): string => `ci-token:${repoId}`;

/** Where a sync token's value lives. A token belongs to no secret: its id in log lines says what it is. */
export const syncTokenRef = ({ repoId, storeId, storeKey }: CiCredential): SecretValueRef =>
  ({ secretId: syncTokenRefId(repoId), storeId, storeKey });

/** What a repo delete and the store status need of the sync tokens, without the rest of CI sync. */
@Injectable()
export class CiSyncTokenRefReader {
  constructor(@Inject(CI_TARGET_REPOSITORY) private readonly repository: ICiTargetRepository) {}

  /** How many sync tokens a store other than `storeId` holds: it cannot be retired while one does. */
  countOutsideStore(storeId: string): Promise<number> {
    return this.repository.countCredentialsOutsideStore(storeId);
  }

  /**
   * Null when the repo has no sync token. Call it inside the deleting transaction, after the repo row is
   * locked: the credential row stays locked until it ends, so no save can move the value in between.
   */
  async lockTokenRefOfRepo(repoId: string): Promise<SecretValueRef | null> {
    const credential = await this.repository.lockCredential(repoId);
    return credential && syncTokenRef(credential);
  }
}
