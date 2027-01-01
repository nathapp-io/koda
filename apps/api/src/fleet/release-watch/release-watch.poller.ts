import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { runAsSystemWriter } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { GithubReleasesClient } from './github-releases.client';
import { latestStableTag } from './release-version';
import {
  RELEASE_WATCH_REPOSITORY,
  type IReleaseWatchRepository,
  type RepoReleaseRecord,
  type WatchedReleaseRepo,
} from './release-watch.domain';

const REPO_PAGE = 50;
const MAX_PAGES = 20;
type PollerConfig = Pick<IFleetConfig, 'sweepEnabled' | 'releasePollSec'>;
/** Never log foreign messages or arbitrary error properties: they can contain installation tokens. */
const reasonOf = (error: unknown): string => error instanceof RepoCheckException ? error.reason : 'unexpected_error';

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

  private async watchRepo(repo: WatchedReleaseRepo, now: Date): Promise<void> {
    // All forge reads precede the transaction: an incomplete read cannot replace a stored snapshot.
    const { token } = await this.github.mintReadOnlyToken(repo.githubInstallationId, repo.name);
    const tag = latestStableTag(await this.releases.listTagNames(token, repo.owner, repo.name));
    const facts = tag === null ? null : await this.releases.compareWithTag(
      token, repo.owner, repo.name, tag, repo.defaultBranch,
    );
    const record: RepoReleaseRecord = {
      repoId: repo.id, tag, taggedAt: facts?.taggedAt ?? null,
      unreleasedCommits: facts?.commits ?? 0, oldestUnreleasedAt: facts?.oldestAt ?? null, checkedAt: now,
    };
    await this.txManager.run(async () => {
      const current = await this.repo.lockWatchedRepo(repo.id);
      if (current === null
        || current.githubInstallationId !== repo.githubInstallationId
        || current.defaultBranch !== repo.defaultBranch
        || (current.enabledAt?.getTime() ?? null) !== (repo.enabledAt?.getTime() ?? null)) return;
      await this.repo.storeRelease(record);
    });
  }
}
