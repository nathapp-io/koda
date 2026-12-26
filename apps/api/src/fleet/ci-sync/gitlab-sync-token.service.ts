import { randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { isForeignKeyViolation } from '../../common/utils/prisma-errors';
import { GitLabRepoCredentials, type GitLabAccess } from '../git-broker/gitlab-repo-credentials';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { FleetReposService } from '../repos/fleet-repos.service';
import { SecretValueCleaner } from '../secrets/secret-value-cleaner';
import type { SecretValueRef } from '../secrets/secret.domain';
import { SECRET_STORE_REGISTRY, type SecretStoreRegistry } from '../secrets/store/secret-store-registry';
import { describeStoreError } from '../secrets/store/secret-value-store';
import { StoredValueWriter, type CommitOptions, type ValueLog } from '../secrets/stored-value.writer';
import { CiSyncError } from './ci-forge';
import { syncTokenRef, syncTokenRefId } from './ci-sync-token-ref.reader';
import { CI_TARGET_REPOSITORY, type ICiTargetRepository } from './ci-target.domain';
import { GitLabCiVariablesClient } from './gitlab-ci-variables.client';

/** What all the requests of one token check may take together. */
const CHECK_DEADLINE_MS = 15_000;

export interface GitLabSyncTokenStatus {
  username: string;
  expiresAt: Date | null;
  invalid: boolean;
  savedAt: Date;
}

/** The token and the store key it was read under, which names it in `markInvalid`. */
export interface ResolvedSyncToken {
  token: string;
  storeKey: string;
}

/**
 * The token koda writes a repo's GitLab CI variables with. Its value is in the standard store and the row
 * holds where, under the same value rules as a secret (`StoredValueWriter`).
 */
@Injectable()
export class GitLabSyncTokenService {
  private readonly logger = new Logger(GitLabSyncTokenService.name);
  private readonly valueLog: ValueLog = { logger: this.logger, label: 'sync token value' };

  constructor(
    @Inject(CI_TARGET_REPOSITORY) private readonly repository: ICiTargetRepository,
    private readonly repos: FleetReposService,
    private readonly gitlabCredentials: GitLabRepoCredentials,
    private readonly forge: GitLabCiVariablesClient,
    @Inject(SECRET_STORE_REGISTRY) private readonly registry: SecretStoreRegistry,
    private readonly cleaner: SecretValueCleaner,
    private readonly values: StoredValueWriter,
  ) {}

  /**
   * Stores the token only once GitLab let it list the project's variables. Replaces any earlier one.
   * `alongside` runs in the transaction that commits the row.
   */
  async save(actorId: string, repoId: string, token: string, alongside?: () => Promise<void>): Promise<void> {
    const target = await this.targetOf(repoId);
    const store = this.values.boundStore('STANDARD');
    const { username, expiresAt } = await this.forge.checkAccess({ ...target, token }, Date.now() + CHECK_DEADLINE_MS);
    const storeKey = `standard/ci-sync/${repoId}/${randomBytes(8).toString('hex')}`;
    const next: SecretValueRef = { secretId: syncTokenRefId(repoId), storeId: store.id, storeKey };
    await this.values.put(store, next, token, this.valueLog);

    const work = async (): Promise<SecretValueRef | null> => {
      await this.repository.serializeCredentialWrites(repoId);
      const locked = await this.repository.lockCredential(repoId);
      await this.repository.upsertCredential({
        repoId, storeId: next.storeId, storeKey, username, expiresAt, invalidAt: null,
        savedAt: new Date(), updatedById: actorId,
      });
      await alongside?.();
      return locked && syncTokenRef(locked);
    };
    const previous = await this.commit(work, { written: next, atRisk: (ref) => (ref ? [next, ref] : [next]) });
    if (previous) await this.cleaner.discard([previous]);
  }

  /** `alongside` runs in the transaction that removes the row, and only when there was one. */
  async remove(repoId: string, alongside?: () => Promise<void>): Promise<void> {
    const work = async (): Promise<SecretValueRef | null> => {
      const locked = await this.repository.lockCredential(repoId);
      if (!locked) return null;
      await this.repository.removeCredential(repoId);
      await alongside?.();
      return syncTokenRef(locked);
    };
    const removed = await this.commit(work, { atRisk: (ref) => (ref ? [ref] : []) });
    if (removed) await this.cleaner.discard([removed]);
  }

  /** Metadata only; null when the repo has no sync token. */
  async status(repoId: string): Promise<GitLabSyncTokenStatus | null> {
    const row = await this.repository.findCredential(repoId);
    if (!row) return null;
    const { username, expiresAt, invalidAt, savedAt } = row;
    return { username, expiresAt, invalid: invalidAt !== null, savedAt };
  }

  /** The token itself, for the reconciler only: no route answers it. */
  async resolve(repoId: string): Promise<ResolvedSyncToken> {
    const row = await this.repository.findCredential(repoId);
    if (!row) throw new CiSyncError('token_missing');
    const token = await this.readValue(syncTokenRef(row));
    if (token) return { token, storeKey: row.storeKey };
    // A save may have committed and discarded the value since the row was read.
    const current = await this.repository.findCredential(repoId);
    const replaced = current && current.storeKey !== row.storeKey ? current : null;
    const next = replaced && (await this.readValue(syncTokenRef(replaced)));
    if (!replaced || !next) throw new CiSyncError('token_missing');
    return { token: next, storeKey: replaced.storeKey };
  }

  /** Marks the token `resolve` answered under `storeKey`; one saved since is left unmarked. */
  async markInvalid(repoId: string, storeKey: string): Promise<void> {
    await this.repository.markCredentialInvalid(repoId, storeKey, new Date());
  }

  /** Refuses a repo that is unknown, not on GitLab, or has no GitLab connection to name its project. */
  private async targetOf(repoId: string): Promise<GitLabAccess['target']> {
    const repo = await this.repos.findFlowRepo(repoId);
    if (!repo) throw new NotFoundAppException({}, 'fleet.repos');
    if (repo.provider !== 'gitlab') throw new RepoCheckException('gitlab_credentials_missing');
    return this.gitlabCredentials.targetOf(repo);
  }

  private async readValue(ref: SecretValueRef): Promise<string | null> {
    const store = this.registry.storeById(ref.storeId);
    if (!store) {
      this.logger.warn(`sync token store is not configured: secretId=${ref.secretId} storeId=${ref.storeId}`);
      throw new CiSyncError('store_unavailable');
    }
    try {
      return await store.get(ref.storeKey);
    } catch (error) {
      this.logger.warn(
        `sync token read failed with ${describeStoreError(error)}: secretId=${ref.secretId} storeId=${ref.storeId}`,
      );
      throw new CiSyncError('store_unavailable');
    }
  }

  /** One transaction under the value rules. */
  private commit<T>(work: () => Promise<T>, values: Pick<CommitOptions<T>, 'written' | 'atRisk'>): Promise<T> {
    return this.values.commit(work, {
      ...values,
      log: this.valueLog,
      // The repo was deleted while its first token was being saved.
      translate: (error) => (isForeignKeyViolation(error, 'repoId') ? new NotFoundAppException({}, 'fleet.repos') : error),
    });
  }
}
