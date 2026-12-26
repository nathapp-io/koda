import { Inject, Injectable } from '@nestjs/common';
import type { Secret } from '../secrets/secret.domain';
import {
  CI_TARGET_REPOSITORY,
  ciTargetState,
  NO_CI_TARGETS,
  type CiTargetCounts,
  type ICiTargetRepository,
} from './ci-target.domain';
import { CiTargetQueue } from './ci-target.queue';

/**
 * What a change to a secret does to its CI targets. Every method is called inside the caller's transaction,
 * with the secret row already locked; target rows are locked after it, in id order. A target being removed
 * no longer holds the secret to anything, and is left to finish.
 */
@Injectable()
export class SecretTargetsService {
  constructor(
    @Inject(CI_TARGET_REPOSITORY) private readonly repository: ICiTargetRepository,
    private readonly queue: CiTargetQueue,
  ) {}

  async hasTargets(secretId: string): Promise<boolean> {
    return (await this.repository.countLiveBySecret(secretId)) > 0;
  }

  /** Whether a target's repo would fall outside this scope. GLOBAL covers every repo. */
  async hasTargetsOutside(
    secretId: string,
    { scope, projectId, repoId }: Pick<Secret, 'scope' | 'projectId' | 'repoId'>,
  ): Promise<boolean> {
    if (scope === 'REPO' && repoId !== null) {
      return (await this.repository.countLiveBySecret(secretId, { repoId })) > 0;
    }
    if (scope === 'PROJECT' && projectId !== null) {
      return (await this.repository.countLiveBySecret(secretId, { projectId })) > 0;
    }
    return false;
  }

  /**
   * Every copy is to be written again: the value or the disabled state changed, or a person asked for it.
   * Answers how many targets were queued.
   */
  async touch(secretId: string): Promise<number> {
    return this.queue.enqueue(await this.repository.reviseLiveBySecret(secretId, {}));
  }

  /** The copies are to be removed from the forges; the rows go once they are. */
  async markForRemoval(secretId: string): Promise<void> {
    await this.queue.enqueue(await this.repository.reviseLiveBySecret(secretId, { removing: true }));
  }

  /** Forgets the targets and leaves the copies where they are; answers how many there were. */
  drop(secretId: string): Promise<number> {
    return this.repository.removeLiveBySecret(secretId);
  }

  /** How many targets of each secret are in each state, with one read for all of them. */
  async counts(
    secrets: ReadonlyArray<Pick<Secret, 'id' | 'version' | 'disabledAt'>>,
  ): Promise<Map<string, CiTargetCounts>> {
    if (secrets.length === 0) return new Map();
    const groups = await this.repository.groupStatesBySecrets(secrets.map((secret) => secret.id));
    return new Map(secrets.map((secret) => [
      secret.id,
      groups.filter((group) => group.secretId === secret.id).reduce<CiTargetCounts>((counts, group) => {
        const state = ciTargetState(group, secret);
        return { ...counts, [state]: counts[state] + group.count };
      }, NO_CI_TARGETS),
    ]));
  }
}
