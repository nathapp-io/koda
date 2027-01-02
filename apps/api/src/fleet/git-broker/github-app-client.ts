import { forwardRef, Inject, Injectable, Logger } from '@nestjs/common';
import { createSign } from 'crypto';
import { readFileSync } from 'fs';
import { FLEET_CFG, IFleetConfig, hasGitHubAppCredentials, isGitHubAppConfigured } from '../../config/fleet.config';
import { IVcsConfig, VCS_CFG } from '../../config/vcs.config';
import type { FleetRepoRef } from '../jobs/domain/fleet-job.domain';
import { FleetHttpClient } from './fleet-http-client';
import { GitTokenBroker } from './git-token.broker';
import { GithubRateLimitedException, isGithubRateLimited } from './github-rate-limit';
import { RepoCheckException, RepoCheckReason } from './repo-check.exception';
import type { VcsPrStatus } from '../../vcs/types';
import type { ForgeChangedFile, ForgeFile, ForgeTreeEntry } from './forge-tree';
import { AVAILABLE_PAGE_SIZE, MAX_INSTALLATION_PAGES, MAX_REPO_PAGES_PER_INSTALLATION } from './github-available-repos';
import type { AvailableInstallation, AvailableRepoListing } from './github-available-repos';

export type PutFileResult = { kind: 'committed'; commitSha: string } | { kind: 'conflict' } | { kind: 'refused' };

export interface CanonicalRepo {
  owner: string;
  name: string;
  defaultBranch: string;
}

/** US-007: what a review-thread lookup answers — the PR and repository the thread belongs to, and its comment authors. */
export interface ReviewThreadInfo {
  repoOwner: string;
  repoName: string;
  prNumber: number;
  authors: readonly string[];
}

/** US-007: one bounded read of a review thread's PR, repository and first page of comment authors. */
const REVIEW_THREAD_QUERY = 'query($id: ID!) { node(id: $id) { ... on PullRequestReviewThread { pullRequest { number repository { name owner { login } } } comments(first: 100) { nodes { author { login } } } } } }';

export interface OpenPullRequest {
  number: number;
  headSha: string;
  draft: boolean;
  headRepoFullName: string | null;
  updatedAt: Date;
}

const b64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');
/** US-014 (#394): one comments page, the size nax's item-index comment lives within. */
const ISSUE_COMMENT_PAGE_SIZE = 100;
/** US-014 (#394): the preflight `w-index` read must not hold a user's ruling request for the fleet default. */
const ISSUE_COMMENTS_TIMEOUT_MS = 5_000;
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null ? (v as Obj) : {});

@Injectable()
export class GitHubAppClient {
  private readonly logger = new Logger(GitHubAppClient.name);
  private privateKey: string | undefined;

  constructor(
    @Inject(FLEET_CFG) private readonly fleetConfig: IFleetConfig,
    @Inject(VCS_CFG) private readonly vcsConfig: Pick<IVcsConfig, 'githubApiUrl'>,
    private readonly http: FleetHttpClient,
    @Inject(forwardRef(() => GitTokenBroker)) private readonly broker: GitTokenBroker,
  ) {}

  private get api(): string {
    return this.vcsConfig.githubApiUrl.replace(/\/+$/, '');
  }

  /**
   * US-007: the GraphQL endpoint on the same host as the REST base. GitHub.com answers on `/graphql`; a
   * GitHub Enterprise base ends in `/api/v3`, whose GraphQL counterpart is `/api/graphql`.
   */
  private get graphqlUrl(): string {
    const api = this.api;
    return api.endsWith('/api/v3') ? `${api.slice(0, -'/api/v3'.length)}/api/graphql` : `${api}/graphql`;
  }

  private headers(bearer: string): Record<string, string> {
    return { authorization: `Bearer ${bearer}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
  }

  /** RS256 App JWT: iat 60s in the past for clock skew, 9 min lifetime (GitHub max is 10). */
  createAppJwt(now: Date = new Date()): string {
    // US-010: signing needs the App id and key file only; the slug builds an install URL and is not required here.
    if (!hasGitHubAppCredentials(this.fleetConfig)) throw new RepoCheckException('github_app_not_configured');
    try {
      this.privateKey ??= readFileSync(this.fleetConfig.githubAppPrivateKeyFile as string, 'utf8');
      const iat = Math.floor(now.getTime() / 1000) - 60;
      const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
      const payload = b64url(JSON.stringify({ iat, exp: iat + 600, iss: this.fleetConfig.githubAppId }));
      const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(this.privateKey);
      return `${header}.${payload}.${b64url(signature)}`;
    } catch (error) {
      if (error instanceof RepoCheckException) throw error;
      // A set-but-broken key path (ENOENT/EACCES) or unparseable PEM is a setup fault the
      // operator must see as a 422 with a fixed reason, not a raw 500 (spec §7.1).
      throw new RepoCheckException('github_app_key_unreadable');
    }
  }

  /** Repo-scoped installation token (spec §7.1): contents + pull_requests write, metadata read; checks + statuses + actions read so nax can see CI (#276; `gh pr checks` reads each check's workflow run). */
  async mintInstallationToken(installationId: bigint, repoName: string): Promise<{ token: string; expiresAt: Date }> {
    return this.mintScopedToken(installationId, repoName, { contents: 'write', pull_requests: 'write', metadata: 'read', checks: 'read', statuses: 'read', actions: 'read' });
  }

  /**
   * Fleet S5b 1c-b-D3: the read-only counterpart of `mintInstallationToken`, for a PROJECT session that only
   * clones and reads. Same endpoint and same error mapping; the grant is contents + metadata read only.
   */
  async mintReadOnlyToken(installationId: bigint, repoName: string): Promise<{ token: string; expiresAt: Date }> {
    return this.mintScopedToken(installationId, repoName, { contents: 'read', metadata: 'read' });
  }

  /**
   * Missions: a PHASE job's push token — contents write and metadata read, nothing else. It cannot open or edit a
   * pull request, but GitHub lists the merge call under contents write, so its holder can merge one that the default
   * branch's rules let through. The runner therefore asks for it only after the repository's code has ended.
   */
  async mintPushToken(installationId: bigint, repoName: string): Promise<{ token: string; expiresAt: Date }> {
    return this.mintScopedToken(installationId, repoName, { contents: 'write', metadata: 'read' });
  }

  /**
   * Missions: the merge token of a checkpoint — contents write, pull_requests write and metadata read, and nothing
   * else (no checks, statuses, actions or admin). GitHub lists `PUT /repos/{owner}/{repo}/pulls/{n}/merge` under
   * contents write. Only `MissionMergeService` mints it, and the token never leaves the API: it is not a credential
   * the runner can ask for.
   */
  async mintMergeToken(installationId: bigint, repoName: string): Promise<{ token: string; expiresAt: Date }> {
    return this.mintScopedToken(installationId, repoName, { contents: 'write', pull_requests: 'write', metadata: 'read' });
  }

  /**
   * US-001 of the CI rerun operator: reads the Actions runs, check runs and pull requests of one repository. Same
   * endpoint and error mapping as `mintMergeToken`; the grant is read-only.
   */
  async mintCiReadToken(installationId: bigint, repoName: string): Promise<{ token: string; expiresAt: Date }> {
    return this.mintScopedToken(installationId, repoName, { actions: 'read', checks: 'read', pull_requests: 'read', metadata: 'read' });
  }

  /**
   * US-001: the token that asks GitHub to rerun a run's failed jobs — actions write and metadata read, nothing else.
   * Only the CI rerun service mints it, and the token never leaves the API.
   */
  async mintCiRerunToken(installationId: bigint, repoName: string): Promise<{ token: string; expiresAt: Date }> {
    return this.mintScopedToken(installationId, repoName, { actions: 'write', metadata: 'read' });
  }

  /** A REVIEW token can read repository contents and checks while posting PR comments. */
  async mintReviewToken(installationId: bigint, repoName: string): Promise<{ token: string; expiresAt: Date }> {
    return this.mintScopedToken(installationId, repoName, {
      contents: 'read', pull_requests: 'write', metadata: 'read', checks: 'read', statuses: 'read', actions: 'read',
    });
  }

  /**
   * US-007: the read-only counterpart the review-thread lookup uses — contents, pull_requests and metadata
   * read, and nothing else, so a token minted for verification cannot write.
   */
  async mintThreadReadToken(installationId: bigint, repoName: string): Promise<{ token: string; expiresAt: Date }> {
    return this.mintScopedToken(installationId, repoName, { contents: 'read', pull_requests: 'read', metadata: 'read' });
  }

  /**
   * US-003 (repo issue import): the least-privilege read grant an issue import needs — issues, contents,
   * pull_requests and metadata read. A project importing from a repo-bound record holds nothing that could
   * push, so an import can never write to the repository it reads from.
   */
  async mintIssueReadToken(installationId: bigint, repoName: string): Promise<{ token: string; expiresAt: Date }> {
    return this.mintScopedToken(installationId, repoName, { issues: 'read', contents: 'read', pull_requests: 'read', metadata: 'read' });
  }

  /**
   * The grant that writes a repo's CI secrets: repository secrets or environment secrets, never both. Only CI
   * sync mints it. `timeoutMs` bounds the mint by the caller's own deadline.
   */
  async mintCiSecretToken(
    installationId: bigint,
    repoName: string,
    permission: 'secrets' | 'environments',
    options?: { timeoutMs?: number },
  ): Promise<{ token: string; expiresAt: Date }> {
    return this.mintScopedToken(installationId, repoName, { [permission]: 'write', metadata: 'read' }, options);
  }

  /**
   * US-007: the PR, repository and comment authors of one review thread, read through GitHub's GraphQL API.
   * Null when the id is not a review-thread node (or the node is gone), which the caller reads as "unverified".
   */
  async getReviewThread(token: string, threadId: string): Promise<ReviewThreadInfo | null> {
    const res = await this.http.request('POST', this.graphqlUrl, this.headers(token), {
      query: REVIEW_THREAD_QUERY, variables: { id: threadId },
    });
    if (res.status !== 200) throw new RepoCheckException('provider_error');

    const thread = obj(obj(obj(res.body).data).node);
    const pullRequest = obj(thread.pullRequest);
    if (typeof pullRequest.number !== 'number') return null;
    const repository = obj(pullRequest.repository);
    const repoName = repository.name;
    const repoOwner = obj(repository.owner).login;
    if (typeof repoName !== 'string' || typeof repoOwner !== 'string') throw new RepoCheckException('provider_error');

    const comments = obj(thread.comments).nodes;
    const authors = Array.isArray(comments)
      ? [...new Set(comments.flatMap((raw): string[] => {
        const login = obj(obj(raw).author).login;
        return typeof login === 'string' ? [login] : [];
      }))]
      : [];

    return { repoOwner, repoName, prNumber: pullRequest.number, authors };
  }

  /**
   * US-014 (#394): the first page of a pull request's issue comments, as bodies. One read, no pagination and
   * no author check — the caller only looks for the nax item-index marker. Bounded to 5 s because it runs
   * inside a user-facing preflight, not a background sweep.
   */
  async listIssueComments(token: string, owner: string, name: string, number: number): Promise<string[]> {
    const path = `${this.repoPath(owner, name)}/issues/${number}/comments?per_page=${ISSUE_COMMENT_PAGE_SIZE}`;
    const res = await this.http.request('GET', `${this.api}${path}`, this.headers(token), undefined, { timeoutMs: ISSUE_COMMENTS_TIMEOUT_MS });
    if (res.status !== 200 || !Array.isArray(res.body)) throw new RepoCheckException('provider_error');
    return res.body.flatMap((raw): string[] => {
      const body = obj(raw).body;
      return typeof body === 'string' ? [body] : [];
    });
  }

  /** Bodies of comments updated since the supplied instant, bounded to ten GitHub pages. */
  async issueCommentsSince(token: string, owner: string, name: string, number: number, since: Date): Promise<string[]> {
    const bodies: string[] = [];
    const path = `${this.repoPath(owner, name)}/issues/${number}/comments`;
    for (let page = 1; page <= 10; page += 1) {
      const query = new URLSearchParams({ per_page: String(ISSUE_COMMENT_PAGE_SIZE), page: String(page), since: since.toISOString() });
      const res = await this.http.request('GET', `${this.api}${path}?${query}`, this.headers(token));
      if (res.status !== 200 || !Array.isArray(res.body)) throw new RepoCheckException('provider_error');
      bodies.push(...res.body.flatMap((raw): string[] => {
        const body = obj(raw).body;
        return typeof body === 'string' ? [body] : [];
      }));
      if (res.body.length < ISSUE_COMMENT_PAGE_SIZE) return bodies;
    }
    this.logger.warn(`Issue comment page limit reached for ${owner}/${name}#${number}; additional comments are not visible`);
    return bodies;
  }

  /** Creates an issue comment; GitHub must confirm creation with 201. */
  async createIssueComment(token: string, owner: string, name: string, number: number, body: string): Promise<void> {
    const res = await this.http.request('POST', `${this.api}${this.repoPath(owner, name)}/issues/${number}/comments`, this.headers(token), { body });
    if (res.status !== 201) throw new RepoCheckException('provider_error');
  }

  /** Best-effort default branch protection probe. Any inability to confirm both endpoints fails closed. */
  async isBranchProtected(token: string, owner: string, name: string, branch: string): Promise<boolean> {
    const path = this.repoPath(owner, name);
    const encodedBranch = encodeURIComponent(branch);
    try {
      const rules = await this.http.request('GET', `${this.api}${path}/rules/branches/${encodedBranch}?per_page=100`, this.headers(token));
      const rulesMessage = obj(rules.body).message;
      const noRulesets = rules.status === 404 || (
        rules.status === 403 &&
        typeof rulesMessage === 'string' &&
        /upgrade to github pro|make this repository public/i.test(rulesMessage)
      );
      if (!noRulesets) {
        if (rules.status !== 200 || !Array.isArray(rules.body)) throw new RepoCheckException('provider_error');
        if (rules.body.some((raw) => {
          const type = obj(raw).type;
          return type === 'pull_request' || type === 'update';
        })) return true;
      }

      const protection = await this.http.request('GET', `${this.api}${path}/branches/${encodedBranch}`, this.headers(token));
      if (protection.status !== 200) throw new RepoCheckException('provider_error');
      const body = obj(protection.body);
      if (typeof body.protected !== 'boolean') throw new RepoCheckException('provider_error');
      return body.protected;
    } catch {
      throw new RepoCheckException('provider_error');
    }
  }

  /** Lists every repository visible to the configured App, serially and with hard page bounds. */
  async listAvailableRepos(): Promise<AvailableRepoListing> {
    // US-010: listing needs the signing credentials, not the slug: without a slug the listing still answers, and
    // the service maps `installUrl` to null instead of the whole listing failing as unconfigured.
    if (!hasGitHubAppCredentials(this.fleetConfig)) throw new RepoCheckException('github_app_not_configured');
    const appJwt = this.createAppJwt();
    const installations: Array<{ id: bigint; account: string; accountType: 'User' | 'Organization' }> = [];
    let truncated = false;

    for (let page = 1; page <= MAX_INSTALLATION_PAGES; page += 1) {
      const response = await this.http.request(
        'GET', `${this.api}/app/installations?per_page=${AVAILABLE_PAGE_SIZE}&page=${page}`, this.headers(appJwt),
      );
      if (response.status !== 200 || !Array.isArray(response.body)) throw new RepoCheckException('provider_error');
      for (const raw of response.body) {
        const item = obj(raw);
        const id = item.id;
        const account = obj(item.account);
        if ((typeof id !== 'number' && typeof id !== 'string') || !/^\d+$/.test(String(id))
          || typeof account.login !== 'string' || (account.type !== 'User' && account.type !== 'Organization')
          || (item.suspended_at !== null && item.suspended_at !== undefined && typeof item.suspended_at !== 'string')) {
          throw new RepoCheckException('provider_error');
        }
        if (item.suspended_at === null || item.suspended_at === undefined) {
          installations.push({ id: BigInt(id), account: account.login, accountType: account.type });
        }
      }
      if (response.body.length < AVAILABLE_PAGE_SIZE) break;
      if (page === MAX_INSTALLATION_PAGES) truncated = true;
    }

    const available: AvailableInstallation[] = [];
    for (const installation of installations) {
      let error: AvailableInstallation['error'] = null;
      let repos: AvailableInstallation['repos'] = [];
      let listingTokenMinted = false;
      try {
        const token = await this.mintListingToken(installation.id);
        listingTokenMinted = true;
        const listedRepos: AvailableInstallation['repos'] = [];
        let installationTruncated = false;
        for (let page = 1; page <= MAX_REPO_PAGES_PER_INSTALLATION; page += 1) {
          const response = await this.http.request(
            'GET', `${this.api}/installation/repositories?per_page=${AVAILABLE_PAGE_SIZE}&page=${page}`, this.headers(token),
          );
          const entries = obj(response.body).repositories;
          if (response.status !== 200 || !Array.isArray(entries)) throw new RepoCheckException('provider_error');
          for (const raw of entries) {
            const item = obj(raw);
            const owner = obj(item.owner).login;
            if (typeof owner !== 'string' || typeof item.name !== 'string' || typeof item.private !== 'boolean'
              || typeof item.default_branch !== 'string') throw new RepoCheckException('provider_error');
            listedRepos.push({ owner, name: item.name, private: item.private, defaultBranch: item.default_branch });
          }
          if (entries.length < AVAILABLE_PAGE_SIZE) break;
          if (page === MAX_REPO_PAGES_PER_INSTALLATION) installationTruncated = true;
        }
        repos = listedRepos;
        truncated ||= installationTruncated;
      } catch (cause) {
        // US-009: only the two listing-token refusals an operator can act on survive. Anything else — a transport
        // failure (FleetHttpClient throws `provider_unreachable`), a redirect, an unreadable body, a bad page or a
        // malformed entry — is this installation's `provider_error`.
        error = !listingTokenMinted && cause instanceof RepoCheckException
          && (cause.reason === 'app_not_installed' || cause.reason === 'app_permissions_insufficient')
          ? cause.reason
          : 'provider_error';
        repos = [];
      }
      available.push({ installationId: installation.id, account: installation.account, accountType: installation.accountType, repos, error });
    }
    return { installations: available, truncated };
  }

  private async mintListingToken(installationId: bigint): Promise<string> {
    const minted = await this.http.request(
      'POST', `${this.api}/app/installations/${installationId.toString()}/access_tokens`, this.headers(this.createAppJwt()),
      { permissions: { metadata: 'read' } },
    );
    if (minted.status === 404) throw new RepoCheckException('app_not_installed');
    if (isGithubRateLimited(minted)) throw new GithubRateLimitedException();
    if (minted.status === 403 || minted.status === 422) throw new RepoCheckException('app_permissions_insufficient');
    if (minted.status !== 201) throw new RepoCheckException('provider_error');
    const token = obj(minted.body).token;
    if (typeof token !== 'string' || token.length === 0) throw new RepoCheckException('provider_error');
    return token;
  }

  private async mintScopedToken(
    installationId: bigint,
    repoName: string,
    permissions: Record<string, 'read' | 'write'>,
    options?: { timeoutMs?: number },
  ): Promise<{ token: string; expiresAt: Date }> {
    // Only discovery permits a missing install slug; keep scoped operations' configuration contract unchanged.
    if (!isGitHubAppConfigured(this.fleetConfig)) throw new RepoCheckException('github_app_not_configured');
    const minted = await this.http.request('POST', `${this.api}/app/installations/${installationId.toString()}/access_tokens`, this.headers(this.createAppJwt()), {
      repositories: [repoName],
      permissions,
    }, ...(options ? [options] as const : []));
    if (minted.status === 404) throw new RepoCheckException('app_not_installed');
    // A limit passes on its own; read as a missing permission it would stop work that only has to wait.
    if (isGithubRateLimited(minted)) throw new GithubRateLimitedException();
    if (minted.status === 422 || minted.status === 403) throw new RepoCheckException('app_permissions_insufficient');
    if (minted.status !== 201) throw new RepoCheckException('provider_error');
    const { token, expires_at: expiresAt } = obj(minted.body);
    if (typeof token !== 'string' || typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) throw new RepoCheckException('provider_error');
    return { token, expiresAt: new Date(expiresAt) };
  }

  /**
   * Spec §7.1 attribution: one issue comment on the PR. When `opts.jobId/leaseEpoch/repo`
   * are all provided, prefer the in-memory `GitTokenBroker` cache (the same token the
   * runner is using for the job); this saves one App mint per attributed job. The
   * verification path calls without `opts` and gets a fresh mint.
   */
  async commentOnPullRequest(
    installationId: bigint,
    owner: string,
    name: string,
    number: number,
    body: string,
    opts?: { jobId?: string; leaseEpoch?: number; repo?: FleetRepoRef },
  ): Promise<boolean> {
    let token: string;
    if (opts?.jobId && opts.leaseEpoch !== undefined && opts.repo) {
      const result = await this.broker.mint({ jobId: opts.jobId, leaseEpoch: opts.leaseEpoch, repo: opts.repo }, new Date());
      if (result.ok === false) throw new RepoCheckException(result.error.reason as RepoCheckReason);
      token = result.token.token;
    } else {
      const minted = await this.mintInstallationToken(installationId, name);
      token = minted.token;
    }
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}/comments`;
    const res = await this.http.request('POST', `${this.api}${path}`, this.headers(token), { body });
    return res.status === 201;
  }

  async findOpenPullRequest(
    token: string,
    owner: string,
    name: string,
    input: { head: string; base: string },
  ): Promise<{ number: number; url: string; headSha: string } | null> {
    const query = new URLSearchParams({ state: 'open', head: `${owner}:${input.head}`, base: input.base });
    const res = await this.http.request('GET', `${this.api}${this.repoPath(owner, name)}/pulls?${query.toString()}`, this.headers(token));
    if (res.status === 403) throw new RepoCheckException('app_permissions_insufficient');
    if (res.status === 404) throw new RepoCheckException('repo_not_found');
    if (res.status !== 200 || !Array.isArray(res.body)) throw new RepoCheckException('provider_error');
    for (const raw of res.body) {
      const item = obj(raw);
      const head = obj(item.head);
      if (obj(head.repo).full_name !== `${owner}/${name}`) continue;
      if (typeof item.number !== 'number' || typeof item.html_url !== 'string' || typeof head.sha !== 'string') {
        throw new RepoCheckException('provider_error');
      }
      return { number: item.number, url: item.html_url, headSha: head.sha };
    }
    return null;
  }

  async createPullRequest(
    token: string,
    owner: string,
    name: string,
    input: { title: string; body: string; head: string; base: string },
  ): Promise<{ kind: 'created'; number: number; url: string; headSha: string } | { kind: 'refused' }> {
    const res = await this.http.request('POST', `${this.api}${this.repoPath(owner, name)}/pulls`, this.headers(token), { ...input, draft: false });
    if (res.status === 422) return { kind: 'refused' };
    if (res.status === 403) throw new RepoCheckException('app_permissions_insufficient');
    if (res.status === 404) throw new RepoCheckException('repo_not_found');
    if (res.status !== 201) throw new RepoCheckException('provider_error');
    const item = obj(res.body);
    const headSha = obj(item.head).sha;
    if (typeof item.number !== 'number' || typeof item.html_url !== 'string' || typeof headSha !== 'string') {
      throw new RepoCheckException('provider_error');
    }
    return { kind: 'created', number: item.number, url: item.html_url, headSha };
  }

  async mergePullRequest(
    token: string,
    owner: string,
    name: string,
    number: number,
    input: { sha: string; title: string },
  ): Promise<{ kind: 'merged'; sha: string } | { kind: 'refused'; message: string | null } | { kind: 'head_moved' }> {
    const res = await this.http.request(
      'PUT',
      `${this.api}${this.repoPath(owner, name)}/pulls/${number}/merge`,
      this.headers(token),
      { sha: input.sha, merge_method: 'merge', commit_title: input.title },
    );
    if (res.status === 405 || res.status === 422) {
      const message = obj(res.body).message;
      return { kind: 'refused', message: typeof message === 'string' ? message : null };
    }
    if (res.status === 409) return { kind: 'head_moved' };
    if (res.status === 403) throw new RepoCheckException('app_permissions_insufficient');
    if (res.status === 404) throw new RepoCheckException('repo_not_found');
    if (res.status !== 200) throw new RepoCheckException('provider_error');
    const body = obj(res.body);
    if (body.merged !== true || typeof body.sha !== 'string') throw new RepoCheckException('provider_error');
    return { kind: 'merged', sha: body.sha };
  }

  async compareCommits(token: string, owner: string, name: string, base: string, head: string): Promise<{ mergeBaseSha: string; aheadBy: number }> {
    const url = `${this.api}${this.repoPath(owner, name)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
    const res = await this.http.request('GET', url, this.headers(token));
    if (res.status === 403) throw new RepoCheckException('app_permissions_insufficient');
    if (res.status === 404) throw new RepoCheckException('repo_not_found');
    if (res.status !== 200) throw new RepoCheckException('provider_error');
    const body = obj(res.body);
    const mergeBaseSha = obj(body.merge_base_commit).sha;
    if (typeof mergeBaseSha !== 'string' || typeof body.ahead_by !== 'number') throw new RepoCheckException('provider_error');
    return { mergeBaseSha, aheadBy: body.ahead_by };
  }

  async listPullRequestFiles(token: string, owner: string, name: string, number: number): Promise<{ files: ForgeChangedFile[]; capped: boolean }> {
    const files: ForgeChangedFile[] = [];
    for (let page = 1; page <= 30; page++) {
      const query = new URLSearchParams({ per_page: '100', page: String(page) });
      const res = await this.http.request('GET', `${this.api}${this.repoPath(owner, name)}/pulls/${number}/files?${query}`, this.headers(token));
      if (res.status === 403) throw new RepoCheckException('app_permissions_insufficient');
      if (res.status === 404) throw new RepoCheckException('repo_not_found');
      if (res.status !== 200 || !Array.isArray(res.body)) throw new RepoCheckException('provider_error');
      for (const raw of res.body) {
        const item = obj(raw);
        if (typeof item.filename !== 'string' || typeof item.status !== 'string') throw new RepoCheckException('provider_error');
        const statuses = ['added', 'modified', 'removed', 'renamed'] as const;
        const status = statuses.includes(item.status as (typeof statuses)[number]) ? item.status as ForgeChangedFile['status'] : 'other';
        files.push({
          path: item.filename,
          previousPath: typeof item.previous_filename === 'string' ? item.previous_filename : null,
          status,
          patch: typeof item.patch === 'string' ? item.patch : null,
        });
      }
      if (res.body.length < 100) return { files, capped: false };
    }
    return { files, capped: true };
  }

  /** Reads checks, suites and commit statuses with bounded pagination. */
  async readCommitCi(token: string, owner: string, name: string, sha: string): Promise<{ state: 'none' | 'pending' | 'green' | 'red'; failed: string[] }> {
    const path = `${this.api}${this.repoPath(owner, name)}/commits/${encodeURIComponent(sha)}`;
    const readPages = async (endpoint: 'check-runs' | 'check-suites' | 'status', key: 'check_runs' | 'check_suites' | 'statuses'): Promise<Obj[]> => {
      const entries: Obj[] = [];
      for (let page = 1; page <= 10; page += 1) {
        const url = `${path}/${endpoint}?per_page=100&page=${page}`;
        const res = await this.http.request('GET', url, this.headers(token));
        if (res.status === 403) throw new RepoCheckException('app_permissions_insufficient');
        if (res.status === 404) throw new RepoCheckException('repo_not_found');
        const rawEntries = endpoint === 'status' ? obj(res.body).statuses : obj(res.body)[key];
        if (res.status !== 200 || !Array.isArray(rawEntries)) throw new RepoCheckException('provider_error');
        const current = rawEntries.map(obj);
        entries.push(...current);
        if (current.length < 100) break;
        if (page === 10) throw new RepoCheckException('provider_error');
      }
      return entries;
    };

    const checkRuns = await readPages('check-runs', 'check_runs');
    const checkSuites = await readPages('check-suites', 'check_suites');
    const statuses = await readPages('status', 'statuses');

    const failed: string[] = [];
    for (const run of checkRuns) {
      if (run.status === 'completed' && !['success', 'neutral', 'skipped'].includes(String(run.conclusion))) {
        failed.push(typeof run.name === 'string' ? run.name : 'check run');
      }
    }
    for (const item of statuses) {
      if (item.state === 'failure' || item.state === 'error') failed.push(typeof item.context === 'string' ? item.context : 'commit status');
    }
    for (const item of checkSuites) {
      if (item.status === 'completed' && (item.conclusion === 'failure' || item.conclusion === 'startup_failure')) failed.push('check suite');
    }
    if (failed.length) return { state: 'red', failed: [...new Set(failed)] };

    const pending = checkRuns.some((run) => run.status !== 'completed')
      || statuses.some((item) => item.state === 'pending')
      || checkSuites.some((item) => item.status !== 'completed' && typeof item.latest_check_runs_count === 'number' && item.latest_check_runs_count > 0);
    if (pending) return { state: 'pending', failed: [] };
    if (checkRuns.length || statuses.length) return { state: 'green', failed: [] };
    return { state: 'none', failed: [] };
  }

  /**
   * Fleet C9 §3.4: one PR's state, read with a repo-scoped installation token the caller minted
   * (one mint per repo per refresh pass, plan P1). Null when the PR does not exist.
   */
  async getPullRequest(token: string, owner: string, name: string, number: number): Promise<VcsPrStatus | null> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}`;
    const res = await this.http.request('GET', `${this.api}${path}`, this.headers(token));
    if (res.status === 404) return null;
    if (isGithubRateLimited(res)) throw new GithubRateLimitedException();
    if (res.status !== 200) throw new RepoCheckException('provider_error');
    const b = obj(res.body);
    if (typeof b.state !== 'string' || typeof b.html_url !== 'string') throw new RepoCheckException('provider_error');
    const mergedBy = obj(b.merged_by).login;
    return {
      number,
      state: b.state,
      draft: b.draft === true,
      merged: b.merged === true,
      mergedAt: typeof b.merged_at === 'string' ? new Date(b.merged_at) : null,
      ...(typeof obj(b.head).sha === 'string' ? { headSha: obj(b.head).sha as string } : {}),
      mergedBy: typeof mergedBy === 'string' ? mergedBy : null,
      mergeSha: typeof b.merge_commit_sha === 'string' ? b.merge_commit_sha : null,
      url: b.html_url,
      title: typeof b.title === 'string' ? b.title : '',
      ...(typeof obj(b.user).login === 'string' ? { author: obj(b.user).login as string } : {}),
    };
  }

  async listOpenPullRequests(token: string, owner: string, name: string): Promise<OpenPullRequest[]> {
    const repo = `${owner}/${name}`;
    const path = `${this.repoPath(owner, name)}/pulls?state=open&per_page=100`;
    const response = await this.http.request('GET', `${this.api}${path}`, this.headers(token));
    if (isGithubRateLimited(response)) throw new GithubRateLimitedException();
    if (response.status !== 200 || !Array.isArray(response.body)) throw new RepoCheckException('provider_error');

    const pullRequests = response.body.map((raw): OpenPullRequest => {
      const item = obj(raw);
      const head = obj(item.head);
      if (typeof item.number !== 'number' || typeof head.sha !== 'string' || typeof item.draft !== 'boolean' || typeof item.updated_at !== 'string') {
        throw new RepoCheckException('provider_error');
      }
      const headRepo = obj(head.repo).full_name;
      return {
        number: item.number,
        headSha: head.sha,
        draft: item.draft,
        headRepoFullName: typeof headRepo === 'string' ? headRepo : null,
        updatedAt: new Date(item.updated_at),
      };
    });

    if (pullRequests.length === 100) this.logger.warn(`Open pull-request page limit reached for ${repo}; additional pull requests are not visible`);
    return pullRequests;
  }

  async getRepoRole(token: string, owner: string, name: string, login: string): Promise<'admin' | 'maintain' | 'write' | 'triage' | 'read' | 'none'> {
    const path = `${this.repoPath(owner, name)}/collaborators/${encodeURIComponent(login)}/permission`;
    const res = await this.http.request('GET', `${this.api}${path}`, this.headers(token));
    if (res.status === 404) return 'none';
    if (res.status !== 200) throw new RepoCheckException('provider_error');

    const body = obj(res.body);
    const roles = ['admin', 'maintain', 'write', 'triage', 'read', 'none'] as const;
    if (typeof body.role_name === 'string' && roles.includes(body.role_name as (typeof roles)[number])) {
      return body.role_name as (typeof roles)[number];
    }
    if (body.permission === 'admin' || body.permission === 'write' || body.permission === 'read') return body.permission;
    return 'none';
  }

  private repoPath(owner: string, name: string): string {
    return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  }

  /** Create a Git ref, distinguishing an existing branch from a rejected ref. */
  async createBranch(
    token: string,
    owner: string,
    name: string,
    branch: string,
    sha: string,
  ): Promise<{ kind: 'created' } | { kind: 'exists'; sha: string } | { kind: 'refused' }> {
    const res = await this.http.request('POST', `${this.api}${this.repoPath(owner, name)}/git/refs`, this.headers(token), {
      ref: `refs/heads/${branch}`,
      sha,
    });
    if (res.status === 201) return { kind: 'created' };
    if (res.status === 422) {
      try {
        const head = await this.getBranchHead(token, owner, name, branch);
        return { kind: 'exists', sha: head };
      } catch (error) {
        if (error instanceof RepoCheckException && error.reason === 'repo_not_found') return { kind: 'refused' };
        throw error;
      }
    }
    if (res.status === 403) throw new RepoCheckException('app_permissions_insufficient');
    if (res.status === 404) throw new RepoCheckException('repo_not_found');
    throw new RepoCheckException('provider_error');
  }

  /** Fleet S3 §4.1: the commit a branch points at. */
  async getBranchHead(token: string, owner: string, name: string, branch: string): Promise<string> {
    const ref = branch.split('/').map(encodeURIComponent).join('/');
    const res = await this.http.request('GET', `${this.api}${this.repoPath(owner, name)}/git/ref/heads/${ref}`, this.headers(token));
    if (res.status === 404) throw new RepoCheckException('repo_not_found');
    if (res.status !== 200) throw new RepoCheckException('provider_error');
    const sha = obj(obj(res.body).object).sha;
    if (typeof sha !== 'string') throw new RepoCheckException('provider_error');
    return sha;
  }

  /**
   * Missions US-003: the head of a branch, or null when the forge has no such ref. Unlike `getBranchHead` a
   * repository that does not exist also answers null here; the calls beside it report that.
   */
  async findBranchHead(token: string, owner: string, name: string, branch: string): Promise<string | null> {
    try {
      return await this.getBranchHead(token, owner, name, branch);
    } catch (error) {
      if (error instanceof RepoCheckException && error.reason === 'repo_not_found') return null;
      throw error;
    }
  }

  /**
   * Prove that head is one direct-child, single-file commit after base. The compare endpoint's first
   * page lists up to 300 changed files; requiring exactly one fails closed even for a truncated diff.
   * Callers also verify the complete file bytes; commit messages/headings alone are not evidence.
   * `change` is the status of the file the commit must carry: an outside edit modifies an existing file, while
   * koda's own commit of a plan file adds one that the base does not have (missions US-003).
   */
  async isSingleFileCommit(
    token: string, owner: string, name: string, base: string, head: string, path: string,
    change: 'modified' | 'added' = 'modified',
  ): Promise<boolean> {
    const url = `${this.api}${this.repoPath(owner, name)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
    const res = await this.http.request('GET', url, this.headers(token));
    if (res.status === 404) throw new RepoCheckException('repo_not_found');
    if (res.status === 403) throw new RepoCheckException('app_permissions_insufficient');
    if (res.status !== 200) throw new RepoCheckException('provider_error');
    const body = obj(res.body);
    const commits = body.commits;
    const files = body.files;
    if (body.status !== 'ahead' || body.total_commits !== 1 || obj(body.merge_base_commit).sha !== base
      || !Array.isArray(commits) || commits.length !== 1 || obj(commits[0]).sha !== head
      || !Array.isArray(files) || files.length !== 1) return false;
    const parents = obj(commits[0]).parents;
    return Array.isArray(parents) && parents.length === 1 && obj(parents[0]).sha === base
      && obj(files[0]).filename === path && obj(files[0]).status === change;
  }

  /**
   * True when `base...head` is a linear run of commits that only modify the given paths and whose
   * messages all carry `marker`: the flow's own earlier commits of one calls pass, never an outside edit.
   */
  async isOwnCallsRun(
    token: string, owner: string, name: string, base: string, head: string,
    own: { paths: readonly string[]; marker: string },
  ): Promise<boolean> {
    const url = `${this.api}${this.repoPath(owner, name)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
    const res = await this.http.request('GET', url, this.headers(token));
    if (res.status === 404) throw new RepoCheckException('repo_not_found');
    if (res.status === 403) throw new RepoCheckException('app_permissions_insufficient');
    if (res.status !== 200) throw new RepoCheckException('provider_error');
    const body = obj(res.body);
    const commits = body.commits;
    const files = body.files;
    if (body.status !== 'ahead' || obj(body.merge_base_commit).sha !== base
      || !Array.isArray(commits) || commits.length === 0 || body.total_commits !== commits.length
      || obj(commits.at(-1)).sha !== head || !Array.isArray(files) || files.length === 0) return false;
    let parent = base;
    for (const raw of commits) {
      const commit = obj(raw);
      const parents = commit.parents;
      if (!Array.isArray(parents) || parents.length !== 1 || obj(parents[0]).sha !== parent
        || typeof obj(commit.commit).message !== 'string'
        || !(obj(commit.commit).message as string).includes(own.marker)) return false;
      parent = String(commit.sha);
    }
    return files.every((file) => own.paths.includes(String(obj(file).filename)) && obj(file).status === 'modified');
  }

  private parseTree(body: unknown): { entries: ForgeTreeEntry[]; truncated: boolean } {
    const tree = obj(body).tree;
    if (!Array.isArray(tree)) throw new RepoCheckException('provider_error');
    const entries = tree.flatMap((raw): ForgeTreeEntry[] => {
      const e = obj(raw);
      if ((e.type !== 'blob' && e.type !== 'tree') || typeof e.path !== 'string' || typeof e.sha !== 'string') return [];
      return [{ path: e.path, type: e.type, sha: e.sha, size: typeof e.size === 'number' ? e.size : null }];
    });
    return { entries, truncated: obj(body).truncated === true };
  }

  /** Fleet S3 §4.1: a tree by commit or tree SHA. Entries other than blob/tree (submodules) are dropped. */
  async getTree(token: string, owner: string, name: string, treeish: string, recursive: boolean): Promise<{ entries: ForgeTreeEntry[]; truncated: boolean }> {
    const query = recursive ? '?recursive=1' : '';
    const res = await this.http.request('GET', `${this.api}${this.repoPath(owner, name)}/git/trees/${encodeURIComponent(treeish)}${query}`, this.headers(token));
    if (res.status !== 200) throw new RepoCheckException('provider_error');
    return this.parseTree(res.body);
  }

  /** The tree at `<commitSha>:<dirPath>` (one request). Null when the forge answers 404 or 422. */
  async getSubtree(
    token: string, owner: string, name: string, commitSha: string, dirPath: string, recursive: boolean,
  ): Promise<{ entries: ForgeTreeEntry[]; truncated: boolean } | null> {
    const query = recursive ? '?recursive=1' : '';
    const treeish = encodeURIComponent(`${commitSha}:${dirPath}`);
    const res = await this.http.request('GET', `${this.api}${this.repoPath(owner, name)}/git/trees/${treeish}${query}`, this.headers(token));
    if (res.status === 404 || res.status === 422) return null;
    if (res.status !== 200) throw new RepoCheckException('provider_error');
    return this.parseTree(res.body);
  }

  /**
   * US-004: replace one file through GitHub's contents API, creating a commit on the requested branch. Without
   * `blobSha` the request carries no `sha`, which creates the file (missions US-003).
   */
  async putFile(
    token: string,
    owner: string,
    name: string,
    path: string,
    input: { branch: string; content: Buffer; blobSha?: string; message: string },
  ): Promise<PutFileResult> {
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    const res = await this.http.request('PUT', `${this.api}${this.repoPath(owner, name)}/contents/${encoded}`, this.headers(token), {
      message: input.message,
      branch: input.branch,
      ...(input.blobSha === undefined ? {} : { sha: input.blobSha }),
      content: input.content.toString('base64'),
    });
    if (res.status === 409) return { kind: 'conflict' };
    if (res.status === 422) return { kind: 'refused' };
    if (res.status === 404) throw new RepoCheckException('repo_not_found');
    if (res.status === 403) throw new RepoCheckException('app_permissions_insufficient');
    if (res.status !== 200 && res.status !== 201) throw new RepoCheckException('provider_error');
    const commitSha = obj(obj(res.body).commit).sha;
    if (typeof commitSha !== 'string') throw new RepoCheckException('provider_error');
    return { kind: 'committed', commitSha };
  }

  /** Fleet S3 §4.1: one file at a ref (contents API, base64). Null when absent or not a file. */
  async getFile(token: string, owner: string, name: string, path: string, ref: string): Promise<ForgeFile | null> {
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    const res = await this.http.request('GET', `${this.api}${this.repoPath(owner, name)}/contents/${encoded}?ref=${encodeURIComponent(ref)}`, this.headers(token));
    if (res.status === 404) return null;
    if (res.status !== 200) throw new RepoCheckException('provider_error');
    const b = obj(res.body);
    if (b.type !== 'file') return null;
    if (typeof b.sha !== 'string' || typeof b.size !== 'number' || b.encoding !== 'base64' || typeof b.content !== 'string') {
      throw new RepoCheckException('provider_error');
    }
    return { sha: b.sha, size: b.size, content: Buffer.from(b.content, 'base64') };
  }

  async verifyRepo(owner: string, name: string, persistedInstallationId?: bigint): Promise<CanonicalRepo & { installationId: bigint }> {
    if (!isGitHubAppConfigured(this.fleetConfig)) throw new RepoCheckException('github_app_not_configured');
    const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    let installationId = persistedInstallationId;
    if (installationId === undefined) {
      const installation = await this.http.request('GET', `${this.api}${repoPath}/installation`, this.headers(this.createAppJwt()));
      if (installation.status === 404) throw new RepoCheckException('app_not_installed');
      if (installation.status !== 200) throw new RepoCheckException('provider_error');
      const discoveredId = obj(installation.body).id;
      if (typeof discoveredId !== 'number') throw new RepoCheckException('provider_error');
      installationId = BigInt(discoveredId);
    }

    const { token } = await this.mintInstallationToken(installationId, name);

    const repo = await this.http.request('GET', `${this.api}${repoPath}`, this.headers(token));
    if (repo.status === 404) throw new RepoCheckException('repo_not_found');
    if (repo.status !== 200) throw new RepoCheckException('provider_error');
    const body = obj(repo.body);
    const login = obj(body.owner).login;
    if (typeof login !== 'string' || typeof body.name !== 'string' || typeof body.default_branch !== 'string') {
      throw new RepoCheckException('provider_error');
    }
    return { owner: login, name: body.name, defaultBranch: body.default_branch, installationId };
  }
}
