import { Injectable } from '@nestjs/common';
import type { FlowRepo } from '../repos/fleet-repos.service';
import { beforeDeadline } from './ci-forge';
import type { CiDestination, CiTarget } from './ci-target.domain';
import { GitHubCiSecretsClient } from './github-ci-secrets.client';

/** All the reads of one list together. */
export const CI_CHANGE_READ_BUDGET_MS = 3_000;
export const CI_CHANGE_READ_PARALLEL = 8;
/** How long one answer of the forge is kept, how long a failed read is, and the most copies it is kept for. */
export const CI_CHANGE_CACHE_MS = 60_000;
export const CI_CHANGE_FAILED_CACHE_MS = 10_000;
export const CI_CHANGE_CACHE_MAX = 1_000;

export interface SyncedCopy {
  target: CiTarget;
  repo: FlowRepo;
}

interface Answer {
  /** The write the forge was asked about. */
  stamp: string;
  until: number;
  changed: boolean | null;
}

const stampOf = ({ revision, syncedAt, forgeUpdatedAt }: CiTarget): string =>
  `${revision}:${syncedAt?.getTime()}:${forgeUpdatedAt?.getTime()}`;

/**
 * Whether GitHub changed or lost a copy after koda last wrote it. Best effort: a copy that could not be read,
 * or has nothing to compare with, has no entry. GitLab tells no time of change. An answer is kept in memory for a
 * minute, a failed read for 10 seconds, and neither past the next revision or write of the copy, so listing does
 * not mint a token each time.
 */
@Injectable()
export class CiForgeChangeReader {
  private readonly answers = new Map<string, Answer>();

  constructor(private readonly github: GitHubCiSecretsClient) {}

  async changedOutside(copies: readonly SyncedCopy[]): Promise<Map<string, boolean>> {
    const deadline = Date.now() + CI_CHANGE_READ_BUDGET_MS;
    const changed = new Map<string, boolean>();
    const waiting = copies.filter(({ target }) => {
      const answer = this.answers.get(target.id);
      if (!answer || answer.until <= Date.now() || answer.stamp !== stampOf(target)) return true;
      if (answer.changed !== null) changed.set(target.id, answer.changed);
      return false;
    });
    const worker = async (): Promise<void> => {
      for (let copy = waiting.shift(); copy && Date.now() < deadline; copy = waiting.shift()) {
        const answer = await this.read(copy, deadline);
        this.keep(copy.target, answer);
        if (answer !== null) changed.set(copy.target.id, answer);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CI_CHANGE_READ_PARALLEL, waiting.length) }, worker));
    return changed;
  }

  /** The oldest answer goes first: a map keeps the order of insertion. */
  private keep(target: CiTarget, changed: boolean | null): void {
    this.answers.delete(target.id);
    const [oldest] = this.answers.keys();
    if (this.answers.size >= CI_CHANGE_CACHE_MAX && oldest !== undefined) this.answers.delete(oldest);
    const keptFor = changed === null ? CI_CHANGE_FAILED_CACHE_MS : CI_CHANGE_CACHE_MS;
    this.answers.set(target.id, { stamp: stampOf(target), until: Date.now() + keptFor, changed });
  }

  private async read({ target, repo }: SyncedCopy, deadline: number): Promise<boolean | null> {
    const { kind, environment, name, forgeUpdatedAt } = target;
    if (kind === 'GITLAB_PROJECT' || !forgeUpdatedAt || repo.githubInstallationId === null) return null;
    const destination: CiDestination = {
      kind, installationId: repo.githubInstallationId, owner: repo.owner, repo: repo.name, environment, name,
    };
    try {
      const { exists, updatedAt } = await beforeDeadline(() => this.github.exists(destination, deadline), deadline);
      if (!exists) return true;
      return updatedAt ? updatedAt.getTime() > forgeUpdatedAt.getTime() : null;
    } catch {
      return null;
    }
  }
}
