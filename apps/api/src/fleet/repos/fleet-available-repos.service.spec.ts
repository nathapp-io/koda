import { generateKeyPairSync } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { IFleetConfig } from '../../config/fleet.config';
import type { AvailableInstallation, AvailableRepoListing } from '../git-broker/github-available-repos';
import { GitHubAppClient } from '../git-broker/github-app-client';
import type { FleetHttpClient } from '../git-broker/fleet-http-client';
import type { GitTokenBroker } from '../git-broker/git-token.broker';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import type { GithubComIdentity, IFleetRepoRepository } from './domain/fleet-repo.domain';
import { AVAILABLE_REPOS_CACHE_TTL_MS, AVAILABLE_REPOS_MIN_REFRESH_MS, FleetAvailableReposService } from './fleet-available-repos.service';

/** The fake clock every cache boundary is measured against. */
const T0 = new Date('2026-12-11T09:00:00.000Z');

const repo = (owner: string, name: string, over: Partial<{ private: boolean; defaultBranch: string }> = {}) => ({
  owner, name, private: over.private ?? false, defaultBranch: over.defaultBranch ?? 'main',
});

const installation = (installationId: bigint, account: string, repos: AvailableInstallation['repos']): AvailableInstallation => ({
  installationId, account, accountType: 'Organization', error: null, repos,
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

  it('AC-1, AC-2: concurrent empty-cache calls share a listing and fetchedAt', async () => {
    let resolveListing!: (value: AvailableRepoListing) => void;
    const pending = new Promise<AvailableRepoListing>((resolve) => { resolveListing = resolve; });
    const { service, listAvailableRepos } = setup();
    listAvailableRepos.mockReturnValue(pending);

    const first = service.list({ refresh: false });
    const second = service.list({ refresh: false });
    resolveListing(acmeListing());
    const [a, b] = await Promise.all([first, second]);

    expect(listAvailableRepos).toHaveBeenCalledTimes(1);
    expect(a.fetchedAt).toBe(b.fetchedAt);
  });

  it('AC-3: concurrent forced and ordinary calls share an empty-cache listing', async () => {
    let resolveListing!: (value: AvailableRepoListing) => void;
    const pending = new Promise<AvailableRepoListing>((resolve) => { resolveListing = resolve; });
    const { service, listAvailableRepos } = setup();
    listAvailableRepos.mockReturnValue(pending);

    const first = service.list({ refresh: true });
    const second = service.list({ refresh: false });
    resolveListing(acmeListing());
    await Promise.all([first, second]);
    expect(listAvailableRepos).toHaveBeenCalledTimes(1);
  });

  it('AC-4: forced refresh within the minimum interval uses cache', async () => {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const { service, listAvailableRepos } = setup();
    await service.list({ refresh: false });
    vi.setSystemTime(T0.getTime() + 5_000);
    await service.list({ refresh: true });
    expect(listAvailableRepos).toHaveBeenCalledTimes(1);
  });

  it('AC-5: forced refresh after the minimum interval still within TTL lists again', async () => {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const { service, listAvailableRepos } = setup();
    await service.list({ refresh: false });
    vi.setSystemTime(T0.getTime() + 11_000);
    await service.list({ refresh: true });
    expect(AVAILABLE_REPOS_MIN_REFRESH_MS).toBe(10_000);
    expect(listAvailableRepos).toHaveBeenCalledTimes(2);
  });

  it('refresh at exactly the minimum interval is eligible', async () => {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const { service, listAvailableRepos } = setup();
    await service.list({ refresh: false });
    vi.setSystemTime(T0.getTime() + AVAILABLE_REPOS_MIN_REFRESH_MS);
    await service.list({ refresh: true });
    expect(listAvailableRepos).toHaveBeenCalledTimes(2);
  });

  it('AC-6, AC-7: concurrent failures share the rejection and the next call retries', async () => {
    let rejectListing!: (reason: Error) => void;
    const pending = new Promise<AvailableRepoListing>((_, reject) => { rejectListing = reject; });
    const reason = new RepoCheckException('provider_error');
    const { service, listAvailableRepos } = setup();
    listAvailableRepos.mockReturnValueOnce(pending);
    const first = service.list({ refresh: false });
    const second = service.list({ refresh: true });
    rejectListing(reason);
    const outcomes = await Promise.allSettled([first, second]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
    expect(outcomes[0]).toMatchObject({ reason });
    expect(outcomes[1]).toMatchObject({ reason });
    await service.list({ refresh: false });
    expect(listAvailableRepos).toHaveBeenCalledTimes(2);
  });

  it('AC-8, AC-9: maps installation errors including missing error to null', async () => {
    const failed = { ...installation(8n, 'broken', []), error: 'app_not_installed' as const };
    const missing = { ...installation(9n, 'healthy', []) } as AvailableInstallation;
    delete (missing as Partial<AvailableInstallation>).error;
    const { service } = setup({ listing: listing([failed, missing]) });
    const result = await service.list({ refresh: false });
    expect(result.accounts.map(({ error }) => error)).toEqual(['app_not_installed', null]);
  });

  it('AC-10, AC-11: installUrl is null when the App slug is absent or empty', async () => {
    for (const slug of [undefined, '']) {
      const service = new FleetAvailableReposService(
        { listGithubComIdentities: vi.fn().mockResolvedValue([]) } as unknown as IFleetRepoRepository,
        { listAvailableRepos: vi.fn().mockResolvedValue(acmeListing()) } as unknown as GitHubAppClient,
        { githubAppSlug: slug } as Pick<IFleetConfig, 'githubAppSlug'>,
      );
      expect((await service.list({ refresh: false })).installUrl).toBeNull();
    }
  });

  it('AC-12: refresh failure preserves the prior cached listing', async () => {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const { service, listAvailableRepos } = setup();
    const first = await service.list({ refresh: false });
    listAvailableRepos.mockRejectedValueOnce(new RepoCheckException('provider_error'));
    vi.setSystemTime(T0.getTime() + 10_000);
    await expect(service.list({ refresh: true })).rejects.toBeInstanceOf(RepoCheckException);
    vi.setSystemTime(T0.getTime() + 11_000);
    expect((await service.list({ refresh: false })).fetchedAt).toBe(first.fetchedAt);
  });

  it('AC-13: a failed installation is retained with empty repos while healthy installs list', async () => {
    const broken = { ...installation(8n, 'broken', [repo('broken', 'partial')]), error: 'provider_error' as const, repos: [] };
    const { service } = setup({ listing: listing([broken, installation(9n, 'healthy', [repo('healthy', 'app')])]) });
    const result = await service.list({ refresh: false });
    expect(result.accounts[0]).toMatchObject({ error: 'provider_error', repos: [] });
    expect(result.accounts[1]).toMatchObject({ error: null, repos: [{ name: 'app' }] });
  });

  it('AC-12: a failed listing is not cached, so the next call lists again', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { service, listAvailableRepos } = setup();
    const reason = new RepoCheckException('provider_error');
    listAvailableRepos.mockRejectedValueOnce(reason);

    await expect(service.list({ refresh: false })).rejects.toBe(reason);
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

/**
 * US-010: the service over the real `GitHubAppClient`. The signing is real (a generated RSA key), the HTTP is
 * mocked, and the only thing missing from the configuration is the App slug — the listing must still answer, with
 * `installUrl: null`, instead of failing as an unconfigured App (the client's own credentials-only gate).
 */
describe('FleetAvailableReposService with the real GitHub App client (US-010)', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyDir = mkdtempSync(join(tmpdir(), 'koda-available-repos-'));
  const keyFile = join(keyDir, 'app.pem');
  writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }));
  afterAll(() => rmSync(keyDir, { recursive: true, force: true }));

  it('AC-10: lists with signed credentials and no App slug, answering installUrl null', async () => {
    const request = vi.fn(async (_method: string, url: string) => {
      if (url.includes('/app/installations?')) return { status: 200, body: [{ id: 7, account: { login: 'acme', type: 'Organization' }, suspended_at: null }] };
      if (url.includes('/access_tokens')) return { status: 201, body: { token: 'repo-token' } };
      return { status: 200, body: { total_count: 1, repositories: [{ owner: { login: 'acme' }, name: 'app', private: true, default_branch: 'main' }] } };
    });
    const client = new GitHubAppClient(
      { githubAppId: '42', githubAppPrivateKeyFile: keyFile, githubAppSlug: undefined } as never,
      { githubApiUrl: 'https://api.github.com' } as never,
      { request } as unknown as FleetHttpClient,
      { mint: vi.fn() } as unknown as GitTokenBroker,
    );
    const service = new FleetAvailableReposService(
      { listGithubComIdentities: vi.fn().mockResolvedValue([]) } as unknown as IFleetRepoRepository,
      client,
      { githubAppSlug: undefined } as Pick<IFleetConfig, 'githubAppSlug'>,
    );

    const result = await service.list({ refresh: false });

    expect(result.installUrl).toBeNull();
    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0]).toMatchObject({ account: 'acme', error: null, repos: [{ owner: 'acme', name: 'app' }] });
    // The JWT was signed (the installations call carried a bearer token), so the credentials-only gate really ran.
    expect(request).toHaveBeenCalledWith('GET', expect.stringContaining('/app/installations?'), expect.objectContaining({ authorization: expect.stringMatching(/^Bearer [^.]+\.[^.]+\.[^.]+$/) }));
    request.mockClear();
    // Only discovery/signing gained the credentials-only gate, not repository verification or scoped minting.
    await expect(client.mintInstallationToken(7n, 'app')).rejects.toMatchObject({ reason: 'github_app_not_configured' });
    await expect(client.verifyRepo('acme', 'app')).rejects.toMatchObject({ reason: 'github_app_not_configured' });
    expect(request).not.toHaveBeenCalled();
  });
});

describe('FleetAvailableReposService cache age (review L5)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  /** A listing where installation 8 could not be read. */
  const partialListing = () => listing([
    installation(7n, 'acme', [repo('acme', 'app')]),
    { ...installation(8n, 'beta', []), error: 'provider_error' },
  ]);

  it('stamps fetchedAt when the forge listing finished, not when it started', async () => {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const { service, listAvailableRepos } = setup();
    listAvailableRepos.mockImplementation(async () => {
      vi.setSystemTime(T0.getTime() + 3_000);
      return acmeListing();
    });

    const answer = await service.list({ refresh: false });

    expect(answer.fetchedAt).toBe(new Date(T0.getTime() + 3_000).toISOString());
  });

  it('reuses a listing with a failed installation only for the minimum refresh interval', async () => {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const { service, listAvailableRepos } = setup({ listing: partialListing() });

    await service.list({ refresh: false });
    vi.setSystemTime(T0.getTime() + AVAILABLE_REPOS_MIN_REFRESH_MS - 1);
    await service.list({ refresh: false });
    expect(listAvailableRepos).toHaveBeenCalledTimes(1);

    vi.setSystemTime(T0.getTime() + AVAILABLE_REPOS_MIN_REFRESH_MS);
    await service.list({ refresh: false });
    expect(listAvailableRepos).toHaveBeenCalledTimes(2);
  });

  it('lets a forced refresh retry a listing with a failed installation at once', async () => {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    const { service, listAvailableRepos } = setup({ listing: partialListing() });

    await service.list({ refresh: false });
    vi.setSystemTime(T0.getTime() + 1_000);
    await service.list({ refresh: true });

    expect(listAvailableRepos).toHaveBeenCalledTimes(2);
  });

  it.each(['app_not_installed', 'app_permissions_insufficient'] as const)(
    'review F1: a lasting %s error is not a partial listing, so it keeps the full TTL and refresh floor',
    async (error) => {
      vi.useFakeTimers(); vi.setSystemTime(T0);
      const { service, listAvailableRepos } = setup({ listing: listing([
        installation(7n, 'acme', [repo('acme', 'app')]),
        { ...installation(8n, 'beta', []), error },
      ]) });

      await service.list({ refresh: false });
      vi.setSystemTime(T0.getTime() + AVAILABLE_REPOS_MIN_REFRESH_MS + 1_000);
      await service.list({ refresh: false });
      vi.setSystemTime(T0.getTime() + AVAILABLE_REPOS_MIN_REFRESH_MS + 2_000);
      await service.list({ refresh: false });
      expect(listAvailableRepos).toHaveBeenCalledTimes(1);
    },
  );
});
