import { Inject, Injectable } from '@nestjs/common';
import { IVcsConfig, VCS_CFG } from '../../config/vcs.config';
import { FleetHttpClient } from '../git-broker/fleet-http-client';
import { GithubRateLimitedException, isGithubRateLimited } from '../git-broker/github-rate-limit';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import type { CiRunAssociation } from './ci-run.domain';

/**
 * What one GitHub Actions run of a pull request says about itself, with the association GitHub records on
 * it: the repository of its head commit and the pull requests it belongs to.
 */
export interface CiRunFacts extends CiRunAssociation {
  runId: string;
  workflow: string;
  headSha: string;
  attempt: number;
  status: string;
  conclusion: string | null;
  url: string;
  updatedAt: Date;
}

/** What one job of a run says about itself. */
export interface CiJobFacts {
  id: string;
  name: string;
  conclusion: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
}

/**
 * GitHub answered a read with a 200 koda cannot use: a field it does not know, or more jobs than it reads. It is a
 * `provider_error` like any other to its callers; the class tells it from an outage, which passes and is the same
 * for every run.
 */
export class UnreadableAnswerException extends RepoCheckException {
  constructor() {
    super('provider_error');
  }
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null ? (v as Obj) : {});

const PER_PAGE = 100;
/** `listJobs` reads at most this many pages; a tenth full page means the job list is not complete. */
const MAX_JOB_PAGES = 10;

function text(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new UnreadableAnswerException();
  return value;
}

function nullableText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return text(value);
}

function nullableDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw new UnreadableAnswerException();
  return new Date(value);
}

function identifier(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.length > 0) return value;
  throw new UnreadableAnswerException();
}

/** One path segment taken from data; a dot segment survives encoding and would rewrite the path. */
function segment(value: string): string {
  if (value === '.' || value === '..') throw new RepoCheckException('provider_error');
  return encodeURIComponent(value);
}

/**
 * The head repository of a run, or null when GitHub does not name one: a run of a fork carries the fork
 * here, and reading it is what keeps a fork's run from being taken for one of this repository's.
 */
function headRepoFullNameOf(item: Obj): string | null {
  const fullName = obj(item.head_repository).full_name;
  return typeof fullName === 'string' && fullName.length > 0 ? fullName : null;
}

/**
 * The pull requests a run belongs to. GitHub answers an array of pull requests; anything that is not one
 * is not an association koda can use, so only the numbers of the well-formed entries are kept.
 */
function pullRequestNumbersOf(item: Obj): number[] {
  if (!Array.isArray(item.pull_requests)) return [];
  return item.pull_requests
    .map((raw) => obj(raw).number)
    .filter((number): number is number => typeof number === 'number' && Number.isFinite(number));
}

function toRunFacts(raw: unknown): CiRunFacts {
  const item = obj(raw);
  // GitHub may answer a run without a name; the path of its workflow file names it as well.
  const workflow = item.name ?? item.path;
  const headSha = item.head_sha;
  const attempt = item.run_attempt;
  const status = item.status;
  const url = item.html_url;
  const updatedAt = item.updated_at;
  if (typeof workflow !== 'string' || typeof headSha !== 'string' || typeof attempt !== 'number'
    || typeof status !== 'string' || typeof url !== 'string'
    || !(typeof updatedAt === 'string' && !Number.isNaN(Date.parse(updatedAt)))) {
    throw new UnreadableAnswerException();
  }
  return {
    runId: identifier(item.id),
    workflow,
    headSha,
    attempt,
    status,
    conclusion: nullableText(item.conclusion),
    url,
    updatedAt: new Date(updatedAt),
    headRepoFullName: headRepoFullNameOf(item),
    prNumbers: pullRequestNumbersOf(item),
  };
}

function toJobFacts(raw: unknown): CiJobFacts {
  const item = obj(raw);
  return {
    id: identifier(item.id),
    name: text(item.name),
    conclusion: nullableText(item.conclusion),
    startedAt: nullableDate(item.started_at),
    completedAt: nullableDate(item.completed_at),
  };
}

/**
 * US-001 of the CI rerun operator: reads the Actions runs, jobs and check-run annotations of one repository, and
 * asks GitHub to rerun a run's failed jobs. Every failure is a `RepoCheckException` holding a fixed reason, so no
 * message carries the token.
 */
@Injectable()
export class GithubCiRunsClient {
  constructor(
    private readonly http: FleetHttpClient,
    @Inject(VCS_CFG) private readonly vcsConfig: Pick<IVcsConfig, 'githubApiUrl'>,
  ) {}

  private get api(): string {
    return this.vcsConfig.githubApiUrl.replace(/\/+$/, '');
  }

  private headers(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
  }

  private repoUrl(owner: string, name: string): string {
    return `${this.api}/repos/${segment(owner)}/${segment(name)}`;
  }

  /**
   * A read is a 200 or a refusal: a rate limit passes, another 403 means the App cannot see this, and
   * anything else is the provider's fault.
   */
  private assertRead(res: { status: number; body: unknown }): void {
    if (isGithubRateLimited(res)) throw new GithubRateLimitedException();
    if (res.status === 403) throw new RepoCheckException('app_permissions_insufficient');
    if (res.status !== 200) throw new RepoCheckException('provider_error');
  }

  /** One page of the pull-request runs of a commit. */
  async listPullRequestRuns(token: string, owner: string, name: string, headSha: string): Promise<CiRunFacts[]> {
    const query = new URLSearchParams({ head_sha: headSha, event: 'pull_request', per_page: String(PER_PAGE) });
    const res = await this.http.request('GET', `${this.repoUrl(owner, name)}/actions/runs?${query.toString()}`, this.headers(token));
    this.assertRead(res);
    const runs = obj(res.body).workflow_runs;
    if (!Array.isArray(runs)) throw new UnreadableAnswerException();
    return runs.map(toRunFacts);
  }

  /** One run, or null when GitHub no longer knows it. */
  async getRun(token: string, owner: string, name: string, runId: string): Promise<CiRunFacts | null> {
    const res = await this.http.request('GET', `${this.repoUrl(owner, name)}/actions/runs/${segment(runId)}`, this.headers(token));
    if (res.status === 404) return null;
    this.assertRead(res);
    return toRunFacts(res.body);
  }

  /** The latest jobs of a run, page by page; a tenth full page is more than the client reads. */
  async listJobs(token: string, owner: string, name: string, runId: string): Promise<CiJobFacts[]> {
    const url = `${this.repoUrl(owner, name)}/actions/runs/${segment(runId)}/jobs`;
    const jobs: CiJobFacts[] = [];
    for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
      const query = new URLSearchParams({ filter: 'latest', per_page: String(PER_PAGE), page: String(page) });
      const res = await this.http.request('GET', `${url}?${query.toString()}`, this.headers(token));
      this.assertRead(res);
      const items = obj(res.body).jobs;
      if (!Array.isArray(items)) throw new UnreadableAnswerException();
      jobs.push(...items.map(toJobFacts));
      if (items.length < PER_PAGE) return jobs;
    }
    throw new UnreadableAnswerException();
  }

  /** The messages of the first page of a job's check-run annotations, in the order GitHub gives them. */
  async listJobNotes(token: string, owner: string, name: string, jobId: string): Promise<string[]> {
    const query = new URLSearchParams({ per_page: String(PER_PAGE) });
    const res = await this.http.request('GET', `${this.repoUrl(owner, name)}/check-runs/${segment(jobId)}/annotations?${query.toString()}`, this.headers(token));
    this.assertRead(res);
    if (!Array.isArray(res.body)) throw new UnreadableAnswerException();
    return res.body.map((raw) => {
      const message = obj(raw).message;
      if (typeof message !== 'string') throw new UnreadableAnswerException();
      return message;
    });
  }

  /**
   * Asks GitHub to rerun the failed jobs of a run. True only for a 201: any other JSON answer says GitHub did not
   * start it. A request without an answer, a redirect or an unreadable body rejects in `FleetHttpClient`, and so
   * does a non-201 answer with no body — GitHub may have taken the request and said nothing back. A rate limit
   * rejects with `GithubRateLimitedException`: GitHub did not take it, and may take it later.
   */
  async rerunFailedJobs(token: string, owner: string, name: string, runId: string): Promise<boolean> {
    const res = await this.http.request(
      'POST', `${this.repoUrl(owner, name)}/actions/runs/${segment(runId)}/rerun-failed-jobs`, this.headers(token),
    );
    if (res.status === 201) return true;
    if (isGithubRateLimited(res)) throw new GithubRateLimitedException();
    // A 201 may legitimately carry no body; any other status without one is no answer at all.
    if (res.body === undefined) throw new RepoCheckException('provider_unreachable');
    return false;
  }
}
