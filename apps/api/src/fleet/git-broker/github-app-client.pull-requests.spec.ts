import { GitHubAppClient } from './github-app-client';
import type { FleetHttpClient } from './fleet-http-client';

function build(responses: Array<{ status: number; body: unknown }> = []) {
  const http = { request: vi.fn<FleetHttpClient['request']>(async () => responses.shift() ?? { status: 200, body: [] }) };
  const client = new GitHubAppClient({} as never, { githubApiUrl: 'https://forge.test' }, http as never, {} as never);
  return { client, http };
}

const pr = (overrides: Record<string, unknown> = {}) => ({
  number: 7, html_url: 'https://github.test/acme/repo/pull/7', head: { sha: 'head-sha', repo: { full_name: 'acme/repo' } }, ...overrides,
});

describe('GitHubAppClient pull request calls', () => {
  it('AC-1 requests open PRs with owner-qualified head and base', async () => {
    const { client, http } = build([{ status: 200, body: [pr()] }]);
    await client.findOpenPullRequest('t', 'acme', 'repo', { head: 'mission/demo', base: 'main' });
    expect(http.request.mock.calls[0]?.[1]).toBe('https://forge.test/repos/acme/repo/pulls?state=open&head=acme%3Amission%2Fdemo&base=main');
  });
  it('AC-2 returns PR identity and head SHA', async () => {
    const { client } = build([{ status: 200, body: [pr()] }]);
    await expect(client.findOpenPullRequest('t', 'acme', 'repo', { head: 'mission/demo', base: 'main' })).resolves.toEqual({ number: 7, url: 'https://github.test/acme/repo/pull/7', headSha: 'head-sha' });
  });
  it('AC-3 ignores a PR whose head repository differs', async () => {
    const { client } = build([{ status: 200, body: [pr({ head: { sha: 'head-sha', repo: { full_name: 'fork/repo' } } })] }]);
    await expect(client.findOpenPullRequest('t', 'acme', 'repo', { head: 'mission/demo', base: 'main' })).resolves.toBeNull();
  });
  it('AC-4 creates a non-draft PR with the supplied fields', async () => {
    const { client, http } = build([{ status: 201, body: pr() }]);
    await client.createPullRequest('t', 'acme', 'repo', { title: 'Title', body: 'Body', head: 'mission/demo', base: 'main' });
    expect(http.request).toHaveBeenCalledWith('POST', 'https://forge.test/repos/acme/repo/pulls', expect.anything(), { title: 'Title', body: 'Body', head: 'mission/demo', base: 'main', draft: false });
  });
  it('AC-5 refuses HTTP 422', async () => {
    const { client } = build([{ status: 422, body: {} }]);
    await expect(client.createPullRequest('t', 'a', 'r', { title: 'x', body: 'y', head: 'h', base: 'b' })).resolves.toEqual({ kind: 'refused' });
  });
  it('AC-6 maps HTTP 403 to insufficient app permissions', async () => {
    const { client } = build([{ status: 403, body: {} }]);
    await expect(client.createPullRequest('t', 'a', 'r', { title: 'x', body: 'y', head: 'h', base: 'b' })).rejects.toMatchObject({ reason: 'app_permissions_insufficient' });
  });
  it('AC-7 returns comparison merge base and ahead count', async () => {
    const { client } = build([{ status: 200, body: { merge_base_commit: { sha: 'base-sha' }, ahead_by: 3 } }]);
    await expect(client.compareCommits('t', 'a', 'r', 'base', 'head')).resolves.toEqual({ mergeBaseSha: 'base-sha', aheadBy: 3 });
  });
  it('AC-8 reads 100-file pages in order', async () => {
    const first = Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}`, status: 'modified' }));
    const { client } = build([{ status: 200, body: first }, { status: 200, body: [{ filename: 'last', status: 'added', patch: '+x' }] }]);
    const result = await client.listPullRequestFiles('t', 'a', 'r', 1);
    expect(result.files).toHaveLength(101); expect(result.files[0]?.path).toBe('f0'); expect(result.files[100]?.path).toBe('last'); expect(result.capped).toBe(false);
  });
  it('AC-9 returns capped true after 30 full pages', async () => {
    const { client } = build(Array.from({ length: 30 }, () => ({ status: 200, body: Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}`, status: 'modified' })) })));
    await expect(client.listPullRequestFiles('t', 'a', 'r', 1)).resolves.toMatchObject({ capped: true, files: { length: 3000 } });
  });
  it('AC-10 makes no 31st request', async () => {
    const { client, http } = build(Array.from({ length: 30 }, () => ({ status: 200, body: Array.from({ length: 100 }, () => ({ filename: 'f', status: 'modified' })) })));
    await client.listPullRequestFiles('t', 'a', 'r', 1); expect(http.request).toHaveBeenCalledTimes(30);
  });
  it('AC-11 uses null when patch is absent', async () => {
    const { client } = build([{ status: 200, body: [{ filename: 'f', status: 'modified' }] }]);
    await expect(client.listPullRequestFiles('t', 'a', 'r', 1)).resolves.toMatchObject({ files: [{ patch: null }] });
  });
  it('AC-12 retains the prior name for a rename', async () => {
    const { client } = build([{ status: 200, body: [{ filename: 'new', previous_filename: 'old', status: 'renamed' }] }]);
    await expect(client.listPullRequestFiles('t', 'a', 'r', 1)).resolves.toMatchObject({ files: [{ path: 'new', previousPath: 'old', status: 'renamed' }] });
  });
});
