import { GitHubAppClient } from './github-app-client';
import { FleetHttpClient } from './fleet-http-client';
import { RepoCheckException } from './repo-check.exception';
import { GitTokenBroker } from './git-token.broker';
import { MAX_INSTALLATION_PAGES, MAX_REPO_PAGES_PER_INSTALLATION } from './github-available-repos';

const installation = { id: 7, account: { login: 'acme', type: 'Organization' }, suspended_at: null };
const repo = { owner: { login: 'acme' }, name: 'app', private: true, default_branch: 'main' };
const appConfig = { githubAppId: '42', githubAppPrivateKeyFile: '/unused', githubAppSlug: 'koda' };
const repoPage = (repositories: unknown[] = [repo]) => ({ total_count: repositories.length, repositories });

function setup(config = appConfig) {
  const request = vi.fn();
  const client = new GitHubAppClient(config as never, { githubApiUrl: 'https://api.github.com' } as never,
    { request } as unknown as FleetHttpClient, { mint: vi.fn() } as unknown as GitTokenBroker);
  vi.spyOn(client, 'createAppJwt').mockReturnValue('app-jwt');
  request.mockImplementation(async (_method: string, url: string) => {
    if (url.includes('/app/installations/7/access_tokens')) return { status: 201, body: { token: 'repo-token' } };
    if (url.includes('/app/installations?')) return { status: 200, body: [installation] };
    return { status: 200, body: repoPage() };
  });
  return { client, request };
}

describe('GitHubAppClient.listAvailableRepos', () => {
  it('AC-1: requests the first installation page with the App JWT', async () => {
    const { client, request } = setup();
    await client.listAvailableRepos();
    expect(request.mock.calls[0]).toMatchObject(['GET', 'https://api.github.com/app/installations?per_page=100&page=1', { authorization: 'Bearer app-jwt' }]);
  });
  it('AC-2: mints one broad metadata-read token without a repositories restriction', async () => {
    const { client, request } = setup();
    await client.listAvailableRepos();
    expect(request).toHaveBeenCalledWith('POST', 'https://api.github.com/app/installations/7/access_tokens', expect.objectContaining({ authorization: 'Bearer app-jwt' }), { permissions: { metadata: 'read' } });
  });
  it('AC-3: requests repository page one with the minted token', async () => {
    const { client, request } = setup();
    await client.listAvailableRepos();
    expect(request).toHaveBeenCalledWith('GET', 'https://api.github.com/installation/repositories?per_page=100&page=1', { authorization: 'Bearer repo-token', accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' });
  });
  it('AC-4: maps installation and repository fields', async () => {
    const { client } = setup();
    await expect(client.listAvailableRepos()).resolves.toEqual({ truncated: false, installations: [{ installationId: 7n, account: 'acme', accountType: 'Organization', repos: [{ owner: 'acme', name: 'app', private: true, defaultBranch: 'main' }], error: null }] });
  });
  it('AC-2: keeps healthy installations when another installation token mint fails', async () => {
    const healthy = { id: 8, account: { login: 'good', type: 'User' }, suspended_at: null };
    const { client, request } = setup();
    request.mockImplementation(async (_method: string, url: string) => {
      if (url.includes('/app/installations?')) return { status: 200, body: [installation, healthy] };
      if (url.includes('/app/installations/7/access_tokens')) return { status: 404, body: {} };
      if (url.includes('/app/installations/8/access_tokens')) return { status: 201, body: { token: 'repo-token' } };
      return { status: 200, body: repoPage() };
    });
    await expect(client.listAvailableRepos()).resolves.toMatchObject({ installations: [
      { account: 'acme', repos: [], error: 'app_not_installed' },
      { account: 'good', repos: [{ owner: 'acme', name: 'app', private: true, defaultBranch: 'main' }], error: null },
    ] });
  });
  it('AC-5: discards first-page repos when the second page fails', async () => {
    const { client, request } = setup();
    const first = Array.from({ length: 100 }, (_, i) => ({ ...repo, name: `repo-${i}` }));
    request.mockImplementation(async (_method: string, url: string) => url.includes('/app/installations/7/access_tokens')
      ? { status: 201, body: { token: 'repo-token' } }
      : url.includes('/app/installations?') ? { status: 200, body: [installation] }
        : url.endsWith('page=1') ? { status: 200, body: repoPage(first) } : { status: 500, body: {} });
    await expect(client.listAvailableRepos()).resolves.toMatchObject({ installations: [{ repos: [], error: 'provider_error' }] });
  });
  it('AC-7: maps repository-page transport exceptions to provider_error', async () => {
    // The real transport (FleetHttpClient) throws RepoCheckException('provider_unreachable') on a failed fetch, a
    // redirect or an unreadable body, so that is the shape this installation sees; a plain Error is the same case.
    for (const thrown of [new RepoCheckException('provider_unreachable'), new RepoCheckException('app_not_installed'), new RepoCheckException('app_permissions_insufficient'), new Error('network failed')]) {
      const { client, request } = setup();
      request.mockImplementation(async (_method: string, url: string) => {
        if (url.includes('/app/installations?')) return { status: 200, body: [installation] };
        if (url.includes('/access_tokens')) return { status: 201, body: { token: 'repo-token' } };
        throw thrown;
      });
      await expect(client.listAvailableRepos()).resolves.toMatchObject({ installations: [{ repos: [], error: 'provider_error' }] });
    }
  });
  it('AC-7: maps a listing-token transport exception to provider_error', async () => {
    for (const thrown of [new RepoCheckException('provider_unreachable'), new Error('network failed')]) {
      const { client, request } = setup();
      request.mockImplementation(async (_method: string, url: string) => {
        if (url.includes('/app/installations?')) return { status: 200, body: [installation] };
        if (url.includes('/access_tokens')) throw thrown;
        return { status: 200, body: repoPage() };
      });
      await expect(client.listAvailableRepos()).resolves.toMatchObject({ installations: [{ repos: [], error: 'provider_error' }] });
    }
  });
  it('AC-5: continues after exactly 100 repos and combines both pages', async () => {
    const { client, request } = setup();
    const first = Array.from({ length: 100 }, (_, i) => ({ ...repo, name: `repo-${i}` }));
    request.mockImplementation(async (_method: string, url: string) => url.includes('/app/installations/7/access_tokens')
      ? { status: 201, body: { token: 'repo-token' } }
      : url.includes('/app/installations?') ? { status: 200, body: [installation] }
        : { status: 200, body: repoPage(url.endsWith('page=1') ? first : [repo]) });
    const result = await client.listAvailableRepos();
    expect(request).toHaveBeenCalledWith('GET', expect.stringContaining('page=2'), expect.anything());
    expect(result.installations[0]?.repos).toHaveLength(101);
  });
  it('AC-6: rejects malformed successful list envelopes', async () => {
    const installationCase = setup();
    installationCase.request.mockResolvedValue({ status: 200, body: {} });
    await expect(installationCase.client.listAvailableRepos()).rejects.toMatchObject({ reason: 'provider_error' });
    for (const body of [{}, { repositories: null }]) {
      const { client, request } = setup();
      request.mockImplementation(async (_method: string, url: string) => url.includes('/app/installations/7/access_tokens')
        ? { status: 201, body: { token: 'repo-token' } } : url.includes('/app/installations?')
          ? { status: 200, body: [installation] } : { status: 200, body });
      await expect(client.listAvailableRepos()).resolves.toMatchObject({
        installations: [{ repos: [], error: 'provider_error' }],
      });
    }
  });
  it('AC-7: omits suspended installations without minting a token', async () => {
    const { client, request } = setup();
    request.mockResolvedValue({ status: 200, body: [{ ...installation, suspended_at: '2025-01-01' }] });
    await expect(client.listAvailableRepos()).resolves.toEqual({ installations: [], truncated: false });
    expect(request).not.toHaveBeenCalledWith('POST', expect.anything(), expect.anything(), expect.anything());
  });
  it('AC-8: stops at the repository page bound and reports truncation', async () => {
    const { client, request } = setup();
    request.mockImplementation(async (_method: string, url: string) => url.includes('/app/installations/7/access_tokens')
      ? { status: 201, body: { token: 'repo-token' } }
      : url.includes('/app/installations?') ? { status: 200, body: [installation] } : { status: 200, body: repoPage(Array(100).fill(repo)) });
    const result = await client.listAvailableRepos();
    const pages = request.mock.calls.filter((call) => call[0] === 'GET' && String(call[1]).includes('/installation/repositories'));
    expect(pages).toHaveLength(MAX_REPO_PAGES_PER_INSTALLATION);
    expect(String(pages.at(-1)?.[1])).toContain(`page=${MAX_REPO_PAGES_PER_INSTALLATION}`);
    expect(result.truncated).toBe(true);
  });
  it('AC-9: stops at the installation page bound and reports truncation', async () => {
    const { client, request } = setup();
    request.mockImplementation(async (_method: string, url: string) => url.includes('/app/installations?')
      ? { status: 200, body: Array(100).fill(installation) }
      : url.includes('/app/installations/') ? { status: 201, body: { token: 'repo-token' } } : { status: 200, body: { repositories: [] } });
    const result = await client.listAvailableRepos();
    expect(request.mock.calls.filter((call) => String(call[1]).includes('/app/installations?'))).toHaveLength(MAX_INSTALLATION_PAGES);
    expect(result.truncated).toBe(true);
  });
  it('AC-10: rejects non-200 installation pages', async () => {
    const { client, request } = setup();
    request.mockResolvedValue({ status: 500, body: [] });
    await expect(client.listAvailableRepos()).rejects.toMatchObject({ reason: 'provider_error' });
  });
  it('AC-11: maps listing-token 404 to app_not_installed', async () => {
    const { client, request } = setup();
    request.mockImplementation(async (_method: string, url: string) => url.includes('/app/installations?') ? { status: 200, body: [installation] } : { status: 404, body: {} });
    await expect(client.listAvailableRepos()).resolves.toMatchObject({ installations: [{ repos: [], error: 'app_not_installed' }] });
  });
  it('AC-12: maps non-200 repository pages to provider_error', async () => {
    const { client, request } = setup();
    request.mockImplementation(async (_method: string, url: string) => url.includes('/app/installations/7/access_tokens') ? { status: 201, body: { token: 'repo-token' } } : url.includes('/app/installations?') ? { status: 200, body: [installation] } : { status: 403, body: {} });
    await expect(client.listAvailableRepos()).resolves.toMatchObject({ installations: [{ repos: [], error: 'provider_error' }] });
  });
  it('AC-13: maps each malformed repository entry to provider_error with a missing or wrongly typed required field', async () => {
    for (const invalid of [{ owner: {}, name: 'app', private: true, default_branch: 'main' }, { owner: { login: 'acme' }, name: 1, private: true, default_branch: 'main' }, { owner: { login: 'acme' }, name: 'app', private: true, default_branch: 1 }, { owner: { login: 'acme' }, name: 'app', private: 1, default_branch: 'main' }]) {
      const { client, request } = setup();
      request.mockImplementation(async (_method: string, url: string) => url.includes('/app/installations/7/access_tokens') ? { status: 201, body: { token: 'repo-token' } } : url.includes('/app/installations?') ? { status: 200, body: [installation] } : { status: 200, body: repoPage([invalid]) });
      await expect(client.listAvailableRepos()).resolves.toMatchObject({
        installations: [{ repos: [], error: 'provider_error' }],
      });
    }
  });
  it('AC-14: rejects before HTTP when the App signing credentials are missing', async () => {
    for (const config of [{ ...appConfig, githubAppId: undefined }, { ...appConfig, githubAppPrivateKeyFile: undefined }]) {
      const { client, request } = setup(config);
      await expect(client.listAvailableRepos()).rejects.toMatchObject({ reason: 'github_app_not_configured' });
      expect(request).not.toHaveBeenCalled();
    }
  });
  it('AC-14: lists when the signing credentials are set but the App slug is absent', async () => {
    // US-010: the slug only builds an install URL; the listing itself must still answer so the DTO can carry
    // `installUrl: null` instead of the whole discovery failing as unconfigured.
    const { client } = setup({ ...appConfig, githubAppSlug: undefined });
    await expect(client.listAvailableRepos()).resolves.toMatchObject({
      installations: [{ account: 'acme', error: null, repos: [{ owner: 'acme', name: 'app' }] }],
    });
  });
  it.each([[403, 'app_permissions_insufficient'], [422, 'app_permissions_insufficient'], [500, 'provider_error']] as const)('AC-15: maps listing-token mint status %s', async (status, reason) => {
    const { client, request } = setup();
    request.mockImplementation(async (_method: string, url: string) => url.includes('/app/installations?') ? { status: 200, body: [installation] } : { status, body: {} });
    await expect(client.listAvailableRepos()).resolves.toMatchObject({ installations: [{ repos: [], error: reason }] });
  });
});
