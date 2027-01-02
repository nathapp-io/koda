import { Inject, Injectable } from '@nestjs/common';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { GithubRateLimitedException } from '../git-broker/github-rate-limit';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import {
  CI_RUN_REPOSITORY,
  canClaimCiRerun,
  isRerunUnread,
  rerunOutcomeOf,
  runBelongsToPullRequest,
  type CiRerunOutcome,
  type CiRerunRow,
  type ICiRunRepository,
} from './ci-run.domain';
import { GithubCiRunsClient } from './github-ci-runs.client';

/** How long a repository must stay unread while koda runs: longer than the poller takes to read every repository. */
const UNREAD_CONFIRM_MS = 60 * 60_000;

/** Everything a rerun needs once GitHub confirmed it: the action's subject, the evidence, and the token. */
export interface PreparedCiRerun {
  /** The stored row's id; it is the action's `subjectId`. */
  id: string;
  projectId: string;
  /** `<workflow> on #<pr number>`. */
  subjectName: string;
  owner: string;
  name: string;
  /** The run's id on GitHub. */
  runId: string;
  prNumber: number;
  /** `owner/name` of the repository. */
  repo: string;
  url: string;
  /** The names of the jobs that hit their time limit. */
  jobs: string[];
  /** The rerun token, or null when the GitHub App may not rerun a run of this repository. */
  token: string | null;
}

/** What became of a request to rerun: taken, refused for good, or put off by GitHub's rate limit. */
export type CiRerunSendResult = 'sent' | 'refused' | 'rate_limited';

/**
 * operator-ci-rerun US-007: the rerun of a timed-out CI run, in three steps its caller takes in order.
 * `prepare` reads GitHub and mints the token, `claim` stamps the row inside the caller's transaction and
 * `send` asks GitHub to rerun. The token lives in the prepared value only: it is never logged and never
 * stored, so every failure here carries a fixed reason from `RepoCheckException` and nothing else.
 */
@Injectable()
export class CiRerunService {
  /** When koda first saw that the repository of a pending rerun was not read for a day. */
  private readonly unreadSince = new Map<string, number>();

  constructor(
    @Inject(CI_RUN_REPOSITORY) private readonly repo: ICiRunRepository,
    private readonly github: GitHubAppClient,
    private readonly ciRuns: GithubCiRunsClient,
  ) {}

  /**
   * US-007: what a rerun of this row would send, or null when there is nothing to rerun. Runs outside a
   * transaction and reads GitHub only for a row that can still be claimed, so a claimed or blocked row costs
   * no call at all. A person who merged the pull request, pushed to it, or reran the run was faster: null.
   */
  async prepare(id: string): Promise<PreparedCiRerun | null> {
    const row = await this.repo.findRerunRow(id);
    if (row === null || !canClaimCiRerun(row)) return null;
    const installationId = row.githubInstallationId;
    // The switch is only turned on for a repository with a GitHub App installation (US-002), so a row with
    // the switch on has one; without it there is nothing to mint.
    if (installationId === null) return null;

    if (!await this.stillRerunnable(row, installationId)) return null;

    return {
      id: row.id,
      projectId: row.projectId,
      subjectName: `${row.workflow} on #${row.prNumber}`,
      owner: row.owner,
      name: row.name,
      runId: row.runId,
      prNumber: row.prNumber,
      repo: `${row.owner}/${row.name}`,
      url: row.url,
      jobs: [...row.timedOutJobs],
      token: await this.mintRerunToken(row, installationId),
    };
  }

  /**
   * US-007: stamps `rerunRequestedAt` and answers true, for a caller that holds the transaction. The row is
   * locked first — its repository row before its own — so two claimers of the same run are answered one
   * after the other and the second sees the stamp of the first, and a switch write is serialised with the
   * claim rather than landing under it. The claim decides on the rows the lock returns: a row that cannot be
   * claimed any more (the switch was turned off, or turned on again after the run ended) is left as it is.
   * The stamp stays for as long as the row does, so a run is never rerun twice, also after the action log
   * was purged. Only `release` takes it back, for a request GitHub certainly did not take.
   */
  async claim(id: string, now: Date): Promise<boolean> {
    const row = await this.repo.lockRerunRow(id);
    if (row === null || !canClaimCiRerun(row)) return false;
    await this.repo.markRerunRequested(id, now);
    return true;
  }

  /**
   * Gives the claim of `claimedAt` back, for a caller that holds the transaction: GitHub answered the request
   * with a rate limit, so nothing was rerun and a later run may ask again.
   */
  release(id: string, claimedAt: Date): Promise<void> {
    return this.repo.releaseRerunRequest(id, claimedAt);
  }

  /**
   * US-007: asks GitHub to rerun the run's failed jobs, once, and nothing else. A prepared value without a
   * token is refused without a call. A push between `prepare` and `send` is accepted: the caller claimed the
   * row, and GitHub itself refuses a rerun of a run that has moved on. `rate_limited` is a request GitHub did
   * not take and may take later.
   */
  async send(prepared: PreparedCiRerun): Promise<CiRerunSendResult> {
    if (prepared.token === null) return 'refused';
    try {
      const asked = await this.ciRuns.rerunFailedJobs(prepared.token, prepared.owner, prepared.name, prepared.runId);
      return asked ? 'sent' : 'refused';
    } catch (error) {
      if (error instanceof GithubRateLimitedException) return 'rate_limited';
      throw error;
    }
  }

  /**
   * US-009: how the rerun of this row ended, answered from what the poller stored — never from a call to
   * GitHub, so a repository koda cannot read decides nothing. Null leaves the action pending for a later run.
   * A repository that was not read for a day, and is still not read an hour later, ends the wait as `superseded`.
   * The hour lets the poller read first when koda itself was down for that day.
   */
  async outcome(id: string, startedAt: Date, now: Date): Promise<CiRerunOutcome | null> {
    const row = await this.repo.findOutcomeRow(id);
    const decided = rerunOutcomeOf(row, startedAt);
    if (decided !== null || !isRerunUnread(row, startedAt, now)) {
      this.unreadSince.delete(id);
      return decided;
    }
    const since = this.unreadSince.get(id) ?? now.getTime();
    this.unreadSince.set(id, since);
    if (now.getTime() - since < UNREAD_CONFIRM_MS) return null;
    this.unreadSince.delete(id);
    return 'superseded';
  }

  /**
   * Whether GitHub still answers the run as one koda may rerun: open pull request, same head, first attempt,
   * and the run is this pull request's run of this repository. The association is read again here, because
   * a commit can carry the runs of a fork's pull request or of another pull request too: sending a rerun for
   * one of those would rerun CI nobody asked koda to touch.
   */
  private async stillRerunnable(row: CiRerunRow, installationId: bigint): Promise<boolean> {
    const { token } = await this.github.mintCiReadToken(installationId, row.name);
    const pullRequest = await this.github.getPullRequest(token, row.owner, row.name, row.prNumber);
    if (pullRequest === null || pullRequest.state !== 'open' || pullRequest.headSha !== row.headSha) return false;
    const run = await this.ciRuns.getRun(token, row.owner, row.name, row.runId);
    if (run === null || run.status !== 'completed' || run.attempt > 1) return false;
    return runBelongsToPullRequest(run, `${row.owner}/${row.name}`, row.prNumber);
  }

  /**
   * The token that asks GitHub to rerun, or null when the App does not hold the permission for it. Every
   * other rejection is the caller's to handle: an outage must not read as a repository koda may not rerun.
   */
  private async mintRerunToken(row: CiRerunRow, installationId: bigint): Promise<string | null> {
    try {
      const { token } = await this.github.mintCiRerunToken(installationId, row.name);
      return token;
    } catch (error) {
      if (error instanceof RepoCheckException && error.reason === 'app_permissions_insufficient') return null;
      throw error;
    }
  }
}
