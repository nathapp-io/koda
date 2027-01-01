import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { runAsSystemWriter } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { EnvironmentVersionClient } from './environment-version.client';
import { GithubReleasesClient } from './github-releases.client';
import { latestStableTag } from './release-version';
import {
  RELEASE_WATCH_REPOSITORY,
  behindSinceOf,
  type IReleaseWatchRepository,
  type RepoReleaseRecord,
  type WatchedEnvironment,
  type WatchedReleaseRepo,
} from './release-watch.domain';

const REPO_PAGE = 50;
const MAX_PAGES = 20;
type PollerConfig = Pick<IFleetConfig, 'sweepEnabled' | 'releasePollSec'>;
/** Never log foreign messages or arbitrary error properties: they can contain installation tokens. */
const reasonOf = (error: unknown): string => error instanceof RepoCheckException ? error.reason : 'unexpected_error';
/** An error's name only: its message can repeat the address or the body an answer carried. */
const errorNameOf = (error: unknown): string => error instanceof Error ? error.name : 'unknown_error';

/**
 * What one repository's release read left behind: the snapshot was stored, GitHub could not be read
 * (the environments are still read, against the release koda last stored), or the watch ended or was
 * replaced while the forge was read — and then no environment's address is called at all.
 */
type StoreOutcome = 'stored' | 'failed' | 'inactive';

/**
 * Whether `current` is still the watch period this pass read: the same repository, installation and
 * default branch, enabled at the same moment. Null (`current === null`) is a repository that is no
 * longer watched at all.
 */
function sameWatchPeriod(repo: WatchedReleaseRepo, current: WatchedReleaseRepo | null): boolean {
  return current !== null
    && current.githubInstallationId === repo.githubInstallationId
    && current.defaultBranch === repo.defaultBranch
    && (current.enabledAt?.getTime() ?? null) === (repo.enabledAt?.getTime() ?? null);
}

@Injectable()
@SystemWriter('system.release.watch')
export class ReleaseWatchPoller implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReleaseWatchPoller.name);
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private afterId: string | null = null;

  constructor(
    @Inject(RELEASE_WATCH_REPOSITORY) private readonly repo: IReleaseWatchRepository,
    private readonly github: GitHubAppClient,
    private readonly releases: GithubReleasesClient,
    private readonly versions: EnvironmentVersionClient,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    @Inject(FLEET_CFG) private readonly config: PollerConfig,
  ) {}

  onModuleInit(): void {
    if (!this.config.sweepEnabled) return;
    this.timer = setInterval(() => {
      this.poll().catch((error: unknown) => this.logger.error(`Release watch pass failed: ${reasonOf(error)}`));
    }, this.config.releasePollSec * 1000);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async poll(now: Date = new Date()): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await runAsSystemWriter(this, () => bookkeeping('fleet.release-watch', () => this.watchRepos(now)));
    } finally {
      this.polling = false;
    }
  }

  private async watchRepos(now: Date): Promise<void> {
    let afterId = this.afterId;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const repos = await this.repo.listWatchedRepos({ afterId, take: REPO_PAGE });
      for (const repo of repos) {
        try {
          await this.watchRepo(repo, now);
        } catch (error) {
          // One failure leaves its snapshot untouched and does not prevent the next repository's read.
          this.logger.warn(`Release watch could not read ${repo.owner}/${repo.name}: ${reasonOf(error)}`);
        }
      }
      if (repos.length < REPO_PAGE) {
        this.afterId = null;
        return;
      }
      afterId = repos[repos.length - 1].id;
    }
    this.afterId = afterId;
    this.logger.warn(`Release watch reached its ${REPO_PAGE * MAX_PAGES}-repository limit; the rest wait for the next pass`);
  }

  /** One repository: its release first, then the environments, one after the other. */
  private async watchRepo(repo: WatchedReleaseRepo, now: Date): Promise<void> {
    // A watch that ended while GitHub was read leaves no release behind and no address is called:
    // the next repository is read instead.
    if (await this.storeRelease(repo, now) === 'inactive') return;
    const environments = await this.repo.listEnvironments(repo.id);
    for (const environment of environments) {
      // The switch can be turned off between two addresses too: each request rechecks the watch.
      if (!sameWatchPeriod(repo, await this.repo.readWatchedRepo(repo.id))) return;
      await this.watchEnvironment(repo, environment, now);
    }
  }

  /**
   * Reads the release of the repository on GitHub and stores it. A read that fails leaves the
   * stored snapshot as it is and still lets the environments be read: they are compared with the
   * release koda last stored. A watch that ended or was replaced while GitHub was read is told
   * apart from that failure, so no address is called for it.
   */
  private async storeRelease(repo: WatchedReleaseRepo, now: Date): Promise<StoreOutcome> {
    let record: RepoReleaseRecord;
    try {
      // All forge reads precede the transaction: an incomplete read cannot replace a stored snapshot.
      const { token } = await this.github.mintReadOnlyToken(repo.githubInstallationId, repo.name);
      const tag = latestStableTag(await this.releases.listTagNames(token, repo.owner, repo.name));
      const facts = tag === null ? null : await this.releases.compareWithTag(
        token, repo.owner, repo.name, tag, repo.defaultBranch,
      );
      record = {
        repoId: repo.id, tag, taggedAt: facts?.taggedAt ?? null,
        unreleasedCommits: facts?.commits ?? 0, oldestUnreleasedAt: facts?.oldestAt ?? null, checkedAt: now,
      };
    } catch (error) {
      this.logger.warn(`Release watch could not read ${repo.owner}/${repo.name}: ${reasonOf(error)}`);
      return 'failed';
    }
    let outcome: StoreOutcome = 'inactive';
    await this.txManager.run(async () => {
      const current = await this.repo.lockWatchedRepo(repo.id);
      if (!sameWatchPeriod(repo, current)) return;
      await this.repo.storeRelease(record);
      outcome = 'stored';
    });
    return outcome;
  }

  /**
   * Reads one environment's address and stores what it answered. The transaction locks the
   * repository's row and re-reads the switch, the release and the environment's address, so a
   * change made while the address was being read leaves the row as it is.
   */
  private async watchEnvironment(
    repo: WatchedReleaseRepo,
    environment: WatchedEnvironment,
    now: Date,
  ): Promise<void> {
    const read = await this.versions.read(environment.url, environment.versionField);
    if ('error' in read) {
      // The environment's id and the error word only: never the address or the body.
      this.logger.warn(`Release watch could not read environment ${environment.id}: ${read.error}`);
      return;
    }
    try {
      await this.txManager.run(async () => {
        const current = await this.repo.lockWatchedRepo(repo.id);
        if (!sameWatchPeriod(repo, current)) return;
        const stored = await this.repo.readEnvironment(environment.id);
        if (stored === null
          || stored.url !== environment.url
          || stored.versionField !== environment.versionField) return;
        const release = await this.repo.readRelease(repo.id);
        await this.repo.storeEnvironmentVersion(environment.id, {
          version: read.version,
          readAt: now,
          behindSince: behindSinceOf(read.version, release, stored.behindSince, now),
        });
      });
    } catch (error) {
      // The id and the error's name only: a foreign message can hold the address or the answer.
      this.logger.error(
        `Release watch could not store environment ${environment.id}: ${errorNameOf(error)}`,
      );
    }
  }
}
