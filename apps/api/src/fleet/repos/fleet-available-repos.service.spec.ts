import type { IFleetConfig } from '../../config/fleet.config';
import type { AvailableInstallation, AvailableRepoListing } from '../git-broker/github-available-repos';
import type { GitHubAppClient } from '../git-broker/github-app-client';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import type { GithubComIdentity, IFleetRepoRepository } from './domain/fleet-repo.domain';
import { AVAILABLE_REPOS_CACHE_TTL_MS, FleetAvailableReposService } from './fleet-available-repos.service';

/** The fake clock every cache boundary is measured against. */
const T0 = new Date('2026-12-11T09:00:00.000Z');

const repo = (owner: string, name: string, over: Partial<{ private: boolean; defaultBranch: string }> = {}) => ({
  owner, name, private: over.private ?? false, defaultBranch: over.defaultBranch ?? 'main',
});

const installation = (installationId: bigint, account: string, repos: AvailableInstallation['repos']): AvailableInstallation => ({
  installationId, account, accountType: 'Organization', repos,
});

const listing = (
  installations: AvailableInstallation[],
  truncated = false,
): AvailableRepoListing => ({ installations, truncated });

/** A listing of one installation `acme` holding `acme/app`. */
const acmeListing = () => listing([installation(7n, 'acme', [repo('acme', 'app')])]);

const identity = (over: Partial<GithubComIdentity> = {}): GithubComIdentity => ({
  id: 'repo1',
  owner: 'acme',
  name: 'app',
  project: { slug: 'koda', name: 'Koda', deleted: false },
  ...over,
});

/**
 * The service with a stubbed forge client and a stubbed identity read. The service is built by hand:
 * it has no Nest lifecycle, so a testing module would only cost the suite an injector graph.
 */
function setup(init: { listing?: AvailableRepoListing; identities?: GithubComIdentity[] } = {}) {
  const listAvailableRepos = vi.fn().mockResolvedValue(init.listing ?? acmeListing());
  const listGithubComIdentities = vi.fn().mockResolvedValue(init.identities ?? []);
  const service = new FleetAvailableReposService(
    { listGithubComIdentities } as unknown as IFleetRepoRepository,
    { listAvailableRepos } as unknown as GitHubAppClient,
    { githubAppSlug: 'koda-fleet' } as Pick<IFleetConfig, 'githubAppSlug'>,
  );
  return { service, listAvailableRepos, listGithubComIdentities };
}

/** Every string anywhere in a value, so a leak can be asserted without knowing where it would be. */
function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(stringsIn);
  return [];
}

describe('FleetAvailableReposService (US-002)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('AC-4: orders accounts by account and repos by name, case-insensitively', async () => {
    const { service } = setup({
      listing: listing([
        installation(9n, 'beta', [repo('beta', 'tools')]),
        installation(8n, 'Alpha', [repo('Alpha', 'Beta'), repo('Alpha', 'alpha')]),
      ]),
    });

    const result = await service.list({ refresh: false });

    expect(result.accounts.map((a) => a.account)).toEqual(['Alpha', 'beta']);
    // 'alpha' sorts before 'Beta' only when the comparison ignores case ('Beta' < 'alpha' by code point).
    expect(result.accounts[0].repos.map((r) => r.name)).toEqual(['alpha', 'Beta']);
  });

  it('AC-5: marks a listed repo with the registered row its identity matches, ignoring case', async () => {
    const { service } = setup({
      listing: listing([installation(7n, 'acme', [repo('acme', 'app'), repo('acme', 'pulse')])]),
      identities: [identity({ owner: 'ACME', name: 'App', project: { slug: 'koda', name: 'Koda', deleted: false } })],
    });

    const result = await service.list({ refresh: false });

    expect(result.accounts[0].repos).toEqual([
      {
        owner: 'acme', name: 'app', private: false, defaultBranch: 'main',
        registered: { repoId: 'repo1', projectSlug: 'koda', projectName: 'Koda', projectDeleted: false },
      },
      { owner: 'acme', name: 'pulse', private: false, defaultBranch: 'main', registered: null },
    ]);
  });

  it('AC-7: two calls 59 seconds apart reuse one forge listing and answer the same fetchedAt', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { service, listAvailableRepos } = setup();

    const first = await service.list({ refresh: false });
    vi.setSystemTime(new Date(T0.getTime() + 59_000));
    const second = await service.list({ refresh: false });

    expect(listAvailableRepos).toHaveBeenCalledTimes(1);
    expect(first.fetchedAt).toBe(T0.toISOString());
    expect(second.fetchedAt).toBe(first.fetchedAt);
  });

  it('AC-8: a registration that lands between two cached calls is marked without another forge listing', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { service, listAvailableRepos, listGithubComIdentities } = setup();

    const first = await service.list({ refresh: false });
    expect(first.accounts[0].repos[0].registered).toBeNull();

    listGithubComIdentities.mockResolvedValue([identity()]);
    vi.setSystemTime(new Date(T0.getTime() + 30_000));
    const second = await service.list({ refresh: false });

    expect(second.accounts[0].repos[0].registered).toEqual({
      repoId: 'repo1', projectSlug: 'koda', projectName: 'Koda', projectDeleted: false,
    });
    expect(listAvailableRepos).toHaveBeenCalledTimes(1);
  });

  it('AC-9: a call exactly 60 seconds after the cached listing lists the forge again', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { service, listAvailableRepos } = setup();

    await service.list({ refresh: false });
    vi.setSystemTime(new Date(T0.getTime() + AVAILABLE_REPOS_CACHE_TTL_MS));
    await service.list({ refresh: false });

    expect(AVAILABLE_REPOS_CACHE_TTL_MS).toBe(60_000);
    expect(listAvailableRepos).toHaveBeenCalledTimes(2);
  });

  it('AC-10: refresh=true lists the forge again inside the TTL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { service, listAvailableRepos } = setup();

    await service.list({ refresh: false });
    vi.setSystemTime(new Date(T0.getTime() + 1_000));
    await service.list({ refresh: true });

    expect(listAvailableRepos).toHaveBeenCalledTimes(2);
  });

  it('AC-12: a failed listing is not cached, so the next call lists again', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { service, listAvailableRepos } = setup();
    listAvailableRepos.mockRejectedValueOnce(new RepoCheckException('provider_error'));

    await expect(service.list({ refresh: false })).rejects.toBeInstanceOf(RepoCheckException);
    vi.setSystemTime(new Date(T0.getTime() + 1_000));
    const after = await service.list({ refresh: false });

    expect(listAvailableRepos).toHaveBeenCalledTimes(2);
    expect(after.fetchedAt).toBe(new Date(T0.getTime() + 1_000).toISOString());
    expect(after.accounts).toHaveLength(1);
  });

  it('AC-12 (ruling): a failed refresh rejects but keeps the previous entry and its fetchedAt', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { service, listAvailableRepos } = setup();
    const first = await service.list({ refresh: false });

    listAvailableRepos.mockRejectedValueOnce(new RepoCheckException('provider_unreachable'));
    vi.setSystemTime(new Date(T0.getTime() + 10_000));
    await expect(service.list({ refresh: true })).rejects.toBeInstanceOf(RepoCheckException);

    vi.setSystemTime(new Date(T0.getTime() + 11_000));
    const reused = await service.list({ refresh: false });

    expect(listAvailableRepos).toHaveBeenCalledTimes(2);
    expect(reused.fetchedAt).toBe(first.fetchedAt);
    expect(reused.accounts).toEqual(first.accounts);
  });

  it('AC-13: the minted listing token never reaches the answer', async () => {
    // The stub hands back the listing the way a client would: the token stays inside it, and the
    // listing object carries it beside the fields the answer projects.
    const withToken = (values: AvailableInstallation[], token: string): AvailableRepoListing => ({
      ...listing(values),
      token,
      installations: values.map((installation) => ({
        ...installation,
        token,
        repos: installation.repos.map((entry) => ({ ...entry, token })),
      })),
    }) as unknown as AvailableRepoListing;
    const { service } = setup({ listing: withToken([installation(7n, 'acme', [repo('acme', 'app')])], 'ghs_secret') });

    const result = await service.list({ refresh: false });

    expect(stringsIn(result)).not.toContain('ghs_secret');
    expect(JSON.stringify(result)).not.toContain('ghs_secret');
  });
});
