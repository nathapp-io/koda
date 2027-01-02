import { Inject, Injectable } from '@nestjs/common';
import { IVcsConfig, VCS_CFG } from '../../config/vcs.config';
import { FleetHttpClient } from '../git-broker/fleet-http-client';
import { GithubRateLimitedException, isGithubRateLimited } from '../git-broker/github-rate-limit';
import { RepoCheckException } from '../git-broker/repo-check.exception';

/** What the comparison of a release tag with a branch says about the work that is not released yet. */
export interface UnreleasedFacts {
  /** The number of commits on the branch the tag does not reach, as GitHub counts them. */
  commits: number;
  /** The committer date of the oldest of them, or null when there is none. */
  oldestAt: Date | null;
  /** The committer date of the commit the tag points at. */
  taggedAt: Date;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null ? (v as Obj) : {});

const PER_PAGE = 100;
/** `listTagNames` reads at most this many pages; a twentieth full page means the highest version may be missing. */
export const TAG_PAGES_MAX = 20;

/** One path segment taken from data; a dot segment survives encoding and would rewrite the path. */
function segment(value: string): string {
  if (value === '.' || value === '..') throw new RepoCheckException('provider_error');
  return encodeURIComponent(value);
}

/** A committer date of a comparison entry; anything else is a shape this client cannot read. */
function committerDate(value: unknown): Date {
  const raw = obj(obj(obj(value).commit).committer).date;
  if (typeof raw !== 'string' || Number.isNaN(Date.parse(raw))) throw new RepoCheckException('provider_error');
  return new Date(raw);
}

/** The names of one page of tags, or a shape this client cannot read. */
function tagNamesOf(items: unknown): string[] {
  if (!Array.isArray(items)) throw new RepoCheckException('provider_error');
  return items.map((item) => {
    const name = obj(item).name;
    if (typeof name !== 'string' || name.length === 0) throw new RepoCheckException('provider_error');
    return name;
  });
}

/**
 * Reads what the release watch needs from GitHub: the tag names of a repository, and how far a branch has moved
 * since a tag. Every failure is a `RepoCheckException` holding a fixed reason, so no message carries the token.
 */
@Injectable()
export class GithubReleasesClient {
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

  /**
   * The tag names of a repository, page by page. A twentieth full page rejects: the list is not complete, and the
   * highest version may be the one that is missing.
   */
  async listTagNames(token: string, owner: string, name: string): Promise<string[]> {
    const url = `${this.repoUrl(owner, name)}/tags`;
    const names: string[] = [];
    for (let page = 1; page <= TAG_PAGES_MAX; page += 1) {
      const query = new URLSearchParams({ per_page: String(PER_PAGE), page: String(page) });
      const res = await this.http.request('GET', `${url}?${query.toString()}`, this.headers(token));
      this.assertRead(res);
      const pageNames = tagNamesOf(res.body);
      names.push(...pageNames);
      if (pageNames.length < PER_PAGE) return names;
    }
    throw new RepoCheckException('provider_error');
  }

  /**
   * Compares a tag with a branch, one commit per page: GitHub answers the total, the oldest of the commits the
   * branch is ahead by, and the commit the tag points at.
   */
  async compareWithTag(
    token: string,
    owner: string,
    name: string,
    tag: string,
    branch: string,
  ): Promise<UnreleasedFacts> {
    const range = `${encodeURIComponent(tag)}...${encodeURIComponent(branch)}`;
    const query = new URLSearchParams({ per_page: '1' });
    const res = await this.http.request(
      'GET', `${this.repoUrl(owner, name)}/compare/${range}?${query.toString()}`, this.headers(token),
    );
    this.assertRead(res);
    const body = obj(res.body);
    const count = body.total_commits;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
      throw new RepoCheckException('provider_error');
    }
    const taggedAt = committerDate(body.base_commit);
    if (count === 0) return { commits: 0, oldestAt: null, taggedAt };
    const list = body.commits;
    if (!Array.isArray(list) || list.length === 0) throw new RepoCheckException('provider_error');
    return { commits: count, oldestAt: committerDate(list[0]), taggedAt };
  }
}
