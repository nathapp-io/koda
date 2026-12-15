import { Inject, Injectable } from '@nestjs/common';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import { GitHubAppClient } from '../git-broker/github-app-client';
import type { AvailableRepoListing } from '../git-broker/github-available-repos';
import { FLEET_REPO_REPOSITORY, IFleetRepoRepository } from './domain/fleet-repo.domain';
import type { GithubComIdentity } from './domain/fleet-repo.domain';
import {
  AvailableInstallationDto,
  AvailableRepoDto,
  AvailableReposDto,
  RegisteredRepoDto,
} from './dto/available-repos.dto';

/**
 * US-002: how long one successful forge listing is reused. It is short on purpose — the listing is
 * the answer to "what can I add right now", and GitHub rate limits the two calls per installation it
 * costs — while a `registered` mark is always read from the database, so a repo registered inside the
 * window is marked at once.
 */
export const AVAILABLE_REPOS_CACHE_TTL_MS = 60_000;
export const AVAILABLE_REPOS_MIN_REFRESH_MS = 10_000;

/** The one cache entry the service holds: the listing it read and when it read it. */
interface CachedListing {
  listing: AvailableRepoListing;
  fetchedAt: number;
}

/** `owner/name`, lower-cased: the key a listed repo and a registered row meet on. */
function identityKey(owner: string, name: string): string {
  return `${owner.toLowerCase()}/${name.toLowerCase()}`;
}

/** Case-insensitive comparison without a locale, so `Alpha` sorts before `beta` on every host. */
function compareCaseInsensitive(left: string, right: string): number {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * The marked answer: the installations by account, each one's repos by name, and one `registered`
 * mark per repo read from the identity rows of the request (never from the cached listing).
 */
function toDto(
  entry: CachedListing,
  identities: readonly GithubComIdentity[],
  githubAppSlug: string | undefined,
): AvailableReposDto {
  const registered = new Map<string, RegisteredRepoDto>();
  // The read answers rows oldest first, and the oldest row owns an identity that two rows share (the
  // unique key is case-sensitive, so `acme/app` and `ACME/App` can both exist), so the first wins.
  for (const identity of identities) {
    const key = identityKey(identity.owner, identity.name);
    if (registered.has(key)) continue;
    registered.set(key, Object.assign(new RegisteredRepoDto(), {
      repoId: identity.id,
      projectSlug: identity.project.slug,
      projectName: identity.project.name,
      projectDeleted: identity.project.deleted,
    }));
  }

  const accounts = [...entry.listing.installations]
    .sort((a, b) => compareCaseInsensitive(a.account, b.account))
    .map((installation) => Object.assign(new AvailableInstallationDto(), {
      installationId: installation.installationId.toString(),
      account: installation.account,
      accountType: installation.accountType,
      error: installation.error ?? null,
      repos: [...installation.repos]
        .sort((a, b) => compareCaseInsensitive(a.name, b.name))
        .map((listed) => Object.assign(new AvailableRepoDto(), {
          owner: listed.owner,
          name: listed.name,
          private: listed.private,
          defaultBranch: listed.defaultBranch,
          registered: registered.get(identityKey(listed.owner, listed.name)) ?? null,
        })),
    }));

  return Object.assign(new AvailableReposDto(), {
    provider: 'github',
    // GitHub Enterprise is out of scope for this feature: the App installs on github.com only.
    installUrl: githubAppSlug ? `https://github.com/apps/${githubAppSlug}/installations/new` : null,
    truncated: entry.listing.truncated,
    fetchedAt: new Date(entry.fetchedAt).toISOString(),
    accounts,
  });
}

/**
 * US-002: the globally authorized listing of the repos the instance's GitHub App can reach, marked
 * with the rows that already hold each identity.
 *
 * The whole forge listing — installations, one mint per installation and every repository page — is
 * what the cache holds, and only a listing that finished is stored: a failed one, `refresh=true`
 * included, leaves the previous entry in place and still rejects the request.
 *
 * The clock is `Date.now()` rather than an injected one, so a unit test controls the cache boundaries
 * with the runner's fake timers.
 */
@Injectable()
export class FleetAvailableReposService {
  private cache: CachedListing | null = null;
  private inFlight: Promise<CachedListing> | null = null;

  constructor(
    @Inject(FLEET_REPO_REPOSITORY) private readonly repos: IFleetRepoRepository,
    private readonly github: GitHubAppClient,
    @Inject(FLEET_CFG) private readonly fleetConfig: Pick<IFleetConfig, 'githubAppSlug'>,
  ) {}

  async list(opts: { refresh: boolean }): Promise<AvailableReposDto> {
    const entry = await this.listing(opts);
    // The marking is per request: a repo registered since the cached listing must be marked now.
    const identities = await this.repos.listGithubComIdentities();
    return toDto(entry, identities, this.fleetConfig.githubAppSlug);
  }

  /**
   * The cached listing while it is fresh, else one shared forge listing. Rejections store nothing.
   *
   * Review L5: the age runs from when the listing finished, so a slow listing still lives its whole TTL. A listing
   * in which an installation failed transiently (`provider_error`) is partial: it is reused only for the minimum refresh interval, and a forced
   * refresh retries it at once (one forge listing at a time still bounds the calls).
   */
  private listing(opts: { refresh: boolean }): Promise<CachedListing> {
    const cached = this.cache;
    if (this.inFlight !== null) return this.inFlight;
    if (cached !== null) {
      const age = Date.now() - cached.fetchedAt;
      // Only a transient failure makes a listing partial: app_not_installed and app_permissions_insufficient last until
      // someone changes the App, and retrying them would only spend forge calls.
      const partial = cached.listing.installations.some((installation) => installation.error === 'provider_error');
      const ttl = partial ? AVAILABLE_REPOS_MIN_REFRESH_MS : AVAILABLE_REPOS_CACHE_TTL_MS;
      if (!opts.refresh && age < ttl) return Promise.resolve(cached);
      if (opts.refresh && !partial && age < AVAILABLE_REPOS_MIN_REFRESH_MS) return Promise.resolve(cached);
    }

    const pending = this.github.listAvailableRepos().then((listing) => {
      const entry = { listing, fetchedAt: Date.now() };
      this.cache = entry;
      return entry;
    });
    this.inFlight = pending;
    void pending.finally(() => {
      if (this.inFlight === pending) this.inFlight = null;
    }).catch(() => undefined);
    return pending;
  }
}
