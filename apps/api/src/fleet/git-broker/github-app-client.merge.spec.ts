import { GitHubAppClient } from './github-app-client';
import type { FleetHttpClient } from './fleet-http-client';

function build(responses: Array<{ status: number; body: unknown }> = []) {
  const http = { request: vi.fn<FleetHttpClient['request']>(async () => responses.shift() ?? { status: 200, body: {} }) };
  const client = new GitHubAppClient({} as never, { githubApiUrl: 'https://forge.test' }, http as never, {} as never);
  return { client, http };
}

describe('GitHubAppClient.mergePullRequest', () => {
  const input = { sha: 'reviewed-head-sha', title: 'Merge mission' };

  it('AC-1 sends a PUT for the requested pull request', async () => {
    const { client, http } = build([{ status: 200, body: { merged: true, sha: 'merge-sha' } }]);
    await client.mergePullRequest('token', 'acme', 'app', 7, input);
    expect(http.request.mock.calls[0]?.slice(0, 2)).toEqual(['PUT', 'https://forge.test/repos/acme/app/pulls/7/merge']);
  });

  it('AC-2 sends the expected merge body', async () => {
    const { client, http } = build([{ status: 200, body: { merged: true, sha: 'merge-sha' } }]);
    await client.mergePullRequest('token', 'acme', 'app', 7, input);
    expect(http.request.mock.calls[0]?.[3]).toEqual({ sha: 'reviewed-head-sha', merge_method: 'merge', commit_title: 'Merge mission' });
  });

  it('AC-3 returns the merge commit SHA for a successful merge', async () => {
    const { client } = build([{ status: 200, body: { merged: true, sha: 'merge-sha' } }]);
    await expect(client.mergePullRequest('token', 'acme', 'app', 7, input)).resolves.toEqual({ kind: 'merged', sha: 'merge-sha' });
  });

  it('AC-4 returns the forge message for HTTP 405', async () => {
    const { client } = build([{ status: 405, body: { message: 'Merge blocked' } }]);
    await expect(client.mergePullRequest('token', 'acme', 'app', 7, input)).resolves.toEqual({ kind: 'refused', message: 'Merge blocked' });
  });

  it('AC-5 returns a null message when HTTP 422 has no text message', async () => {
    const { client } = build([{ status: 422, body: { message: 42 } }]);
    await expect(client.mergePullRequest('token', 'acme', 'app', 7, input)).resolves.toEqual({ kind: 'refused', message: null });
  });

  it('AC-6 reports a moved head for HTTP 409', async () => {
    const { client } = build([{ status: 409, body: {} }]);
    await expect(client.mergePullRequest('token', 'acme', 'app', 7, input)).resolves.toEqual({ kind: 'head_moved' });
  });

  it.each([
    { ac: 'AC-7', status: 403, reason: 'app_permissions_insufficient' },
    { ac: 'AC-8', status: 404, reason: 'repo_not_found' },
    { ac: 'AC-9', status: 500, reason: 'provider_error' },
  ] as const)('$ac maps HTTP $status to $reason', async ({ status, reason }) => {
    const { client } = build([{ status, body: {} }]);
    await expect(client.mergePullRequest('token', 'acme', 'app', 7, input)).rejects.toMatchObject({ reason });
  });

  it('AC-10 rejects HTTP 200 without merged true', async () => {
    const { client } = build([{ status: 200, body: { merged: false, sha: 'merge-sha' } }]);
    await expect(client.mergePullRequest('token', 'acme', 'app', 7, input)).rejects.toMatchObject({ reason: 'provider_error' });
  });
});
