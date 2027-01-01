import { FleetHttpClient } from '../git-broker/fleet-http-client';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { FakeForge, startFakeForge } from '../../../test/helpers/fake-forge';
import { GithubReleasesClient, TAG_PAGES_MAX } from './github-releases.client';

const config = { httpTimeoutMs: 2000 };

const tag = (index: number) => ({ name: `v0.${index}.0`, commit: { sha: `sha-${index}` } });

const commit = (date: string, sha = 'c1') => ({
  sha,
  commit: {
    author: { name: 'A', email: 'a@example.com', date: '2026-09-30T00:00:00Z' },
    committer: { name: 'C', email: 'c@example.com', date },
    message: 'change',
  },
});

const baseCommit = commit('2026-10-01T08:00:00Z', 'base-sha');

describe('GithubReleasesClient', () => {
  let forge: FakeForge;
  let client: GithubReleasesClient;

  beforeAll(async () => {
    forge = await startFakeForge();
    // Trailing slash: the client strips it off the configured base address, as GithubCiRunsClient does.
    client = new GithubReleasesClient(
      new FleetHttpClient(config as never),
      { githubApiUrl: `${forge.url}/` } as never,
    );
  });
  afterAll(() => forge.close());
  beforeEach(() => {
    forge.routes.clear();
    forge.requests.length = 0;
  });

  const queryOf = (index: number) => new URLSearchParams(forge.requests[index].query);

  it('AC-8: listTagNames requests /repos/acme/web/tags with per_page=100 and answers the names of both pages', async () => {
    const firstPage = Array.from({ length: 100 }, (_, i) => tag(i));
    const secondPage = [tag(200), tag(201)];
    forge.routes.set('GET /repos/acme/web/tags', (req) => {
      const page = new URLSearchParams(req.query).get('page');
      return { status: 200, body: page === '2' ? secondPage : firstPage };
    });

    const names = await client.listTagNames('tok-read', 'acme', 'web');

    expect(names).toHaveLength(102);
    expect(names[0]).toBe('v0.0.0');
    expect(names.at(-1)).toBe('v0.201.0');
    expect(forge.requests).toHaveLength(2);
    expect(forge.requests.every((r) => r.method === 'GET')).toBe(true);
    expect(forge.requests.every((r) => r.path === '/repos/acme/web/tags')).toBe(true);
    expect(forge.requests.every((r) => r.headers.authorization === 'Bearer tok-read')).toBe(true);
    expect(forge.requests.map((_, i) => queryOf(i).get('per_page'))).toEqual(['100', '100']);
    expect(forge.requests.map((_, i) => queryOf(i).get('page'))).toEqual(['1', '2']);
  });

  it('listTagNames answers the names of one short page in one request', async () => {
    forge.routes.set('GET /repos/acme/web/tags', () => ({ status: 200, body: [tag(1), tag(2)] }));

    await expect(client.listTagNames('tok-read', 'acme', 'web')).resolves.toEqual(['v0.1.0', 'v0.2.0']);
    expect(forge.requests).toHaveLength(1);
  });

  it('listTagNames answers an empty list for a repository without tags', async () => {
    forge.routes.set('GET /repos/acme/web/tags', () => ({ status: 200, body: [] }));

    await expect(client.listTagNames('tok-read', 'acme', 'web')).resolves.toEqual([]);
  });

  it('AC-9: listTagNames rejects with provider_error when the twentieth page has 100 tags', async () => {
    forge.routes.set('GET /repos/acme/web/tags', (req) => {
      const page = Number(new URLSearchParams(req.query).get('page'));
      return { status: 200, body: Array.from({ length: 100 }, (_, i) => tag(page * 1000 + i)) };
    });

    await expect(client.listTagNames('tok-read', 'acme', 'web'))
      .rejects.toMatchObject({ reason: 'provider_error' });
    expect(forge.requests).toHaveLength(TAG_PAGES_MAX);
    expect(queryOf(TAG_PAGES_MAX - 1).get('page')).toBe('20');
  });

  it('listTagNames rejects with provider_error when a page is not a list of named tags', async () => {
    for (const body of [{ tags: [] }, 'nope', [{ name: '' }], [{ commit: {} }], [null]]) {
      forge.routes.set('GET /repos/acme/web/tags', () => ({ status: 200, body }));

      await expect(client.listTagNames('tok-read', 'acme', 'web'))
        .rejects.toMatchObject({ reason: 'provider_error' });
    }
  });

  it('AC-10: compareWithTag requests the comparison of the tag with the branch and answers its facts', async () => {
    forge.routes.set('GET /repos/acme/web/compare/v0.7.0...main', () => ({
      status: 200,
      body: {
        status: 'ahead',
        ahead_by: 3,
        behind_by: 0,
        total_commits: 3,
        // per_page=1: GitHub answers the oldest of the commits, not all three.
        commits: [commit('2026-10-02T09:30:00Z')],
        base_commit: baseCommit,
      },
    }));

    const facts = await client.compareWithTag('tok-read', 'acme', 'web', 'v0.7.0', 'main');

    expect(facts).toEqual({
      commits: 3,
      oldestAt: new Date('2026-10-02T09:30:00Z'),
      taggedAt: new Date('2026-10-01T08:00:00Z'),
    });
    expect(forge.requests).toHaveLength(1);
    expect(forge.requests[0].method).toBe('GET');
    expect(forge.requests[0].path).toBe('/repos/acme/web/compare/v0.7.0...main');
    expect(forge.requests[0].headers.authorization).toBe('Bearer tok-read');
    expect(queryOf(0).get('per_page')).toBe('1');
  });

  it('AC-11: compareWithTag answers 0 commits and a null oldestAt when total_commits is 0', async () => {
    forge.routes.set('GET /repos/acme/web/compare/v0.7.0...main', () => ({
      status: 200,
      body: { status: 'identical', ahead_by: 0, total_commits: 0, commits: [], base_commit: baseCommit },
    }));

    await expect(client.compareWithTag('tok-read', 'acme', 'web', 'v0.7.0', 'main')).resolves.toEqual({
      commits: 0,
      oldestAt: null,
      taggedAt: new Date('2026-10-01T08:00:00Z'),
    });
  });

  it('encodes the tag and the branch in the comparison path', async () => {
    forge.routes.set('GET /repos/acme/web/compare/v0.7.0-rc.1...release%2F1.0', () => ({
      status: 200,
      body: { total_commits: 1, commits: [commit('2026-10-02T09:30:00Z')], base_commit: baseCommit },
    }));

    await expect(client.compareWithTag('tok-read', 'acme', 'web', 'v0.7.0-rc.1', 'release/1.0'))
      .resolves.toMatchObject({ commits: 1 });
    expect(forge.requests[0].path).toBe('/repos/acme/web/compare/v0.7.0-rc.1...release%2F1.0');
  });

  it('AC-12: listTagNames rejects with app_permissions_insufficient when GitHub answers 403', async () => {
    forge.routes.set('GET /repos/acme/web/tags', () => ({
      status: 403,
      body: { message: 'Resource not accessible by integration' },
    }));

    const failure = await client.listTagNames('sentinel-read-token', 'acme', 'web').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RepoCheckException);
    expect(failure).toMatchObject({ reason: 'app_permissions_insufficient' });
    expect(String((failure as Error).message)).not.toContain('sentinel-read-token');
  });

  it('AC-13: compareWithTag rejects with provider_error when GitHub answers 200 without total_commits', async () => {
    for (const body of [
      { commits: [], base_commit: baseCommit },
      { total_commits: '3', commits: [], base_commit: baseCommit },
      { total_commits: null, commits: [], base_commit: baseCommit },
    ]) {
      forge.routes.set('GET /repos/acme/web/compare/v0.7.0...main', () => ({ status: 200, body }));

      await expect(client.compareWithTag('tok-read', 'acme', 'web', 'v0.7.0', 'main'))
        .rejects.toMatchObject({ reason: 'provider_error' });
    }
  });

  it('compareWithTag rejects with provider_error when a count carries no readable commit dates', async () => {
    const unreadable = [
      // commits said to exist, but none to read the oldest from.
      { total_commits: 3, commits: [], base_commit: baseCommit },
      { total_commits: 3, base_commit: baseCommit },
      { total_commits: 3, commits: [commit('not a date')], base_commit: baseCommit },
      { total_commits: 3, commits: [{ sha: 'c1', commit: { committer: {} } }], base_commit: baseCommit },
      // no base commit, so no date for the tag.
      { total_commits: 3, commits: [commit('2026-10-02T09:30:00Z')] },
      { total_commits: 0, commits: [], base_commit: { sha: 'base', commit: { committer: { date: 'nope' } } } },
      { total_count: 0 },
    ];
    for (const body of unreadable) {
      forge.routes.set('GET /repos/acme/web/compare/v0.7.0...main', () => ({ status: 200, body }));

      await expect(client.compareWithTag('tok-read', 'acme', 'web', 'v0.7.0', 'main'))
        .rejects.toMatchObject({ reason: 'provider_error' });
    }
  });

  it('compareWithTag answers a null oldestAt when total_commits is 0 even without a commits list', async () => {
    forge.routes.set('GET /repos/acme/web/compare/v0.7.0...main', () => ({
      status: 200,
      body: { total_commits: 0, base_commit: baseCommit },
    }));

    await expect(client.compareWithTag('tok-read', 'acme', 'web', 'v0.7.0', 'main'))
      .resolves.toEqual({ commits: 0, oldestAt: null, taggedAt: new Date('2026-10-01T08:00:00Z') });
  });

  it('maps a 403 on the comparison to app_permissions_insufficient and no other status to provider_error', async () => {
    forge.routes.set('GET /repos/acme/web/compare/v0.7.0...main', () => ({
      status: 403,
      body: { message: 'Resource not accessible by integration' },
    }));
    const failure = await client.compareWithTag('sentinel-read-token', 'acme', 'web', 'v0.7.0', 'main')
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RepoCheckException);
    expect(failure).toMatchObject({ reason: 'app_permissions_insufficient' });
    expect(String((failure as Error).message)).not.toContain('sentinel-read-token');

    for (const status of [404, 422, 500, 200]) {
      forge.routes.set('GET /repos/acme/web/tags', () => ({ status, body: status === 200 ? 'nope' : { message: 'no' } }));
      await expect(client.listTagNames('tok-read', 'acme', 'web'))
        .rejects.toMatchObject({ reason: 'provider_error' });

      forge.routes.set('GET /repos/acme/web/compare/v0.7.0...main', () => ({
        status,
        body: { message: 'no', total_commits: -1, commits: [], base_commit: baseCommit },
      }));
      await expect(client.compareWithTag('tok-read', 'acme', 'web', 'v0.7.0', 'main'))
        .rejects.toMatchObject({ reason: 'provider_error' });
    }
  });

  it('refuses an owner or a repository name that is a dot path segment', async () => {
    for (const [owner, name] of [['.', 'web'], ['acme', '..']]) {
      await expect(client.listTagNames('tok-read', owner, name)).rejects.toMatchObject({ reason: 'provider_error' });
      await expect(client.compareWithTag('tok-read', owner, name, 'v0.7.0', 'main'))
        .rejects.toMatchObject({ reason: 'provider_error' });
    }
    expect(forge.requests).toHaveLength(0);
  });
});
