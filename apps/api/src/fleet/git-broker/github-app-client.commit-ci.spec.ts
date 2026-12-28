import { GitHubAppClient } from './github-app-client';
import type { FleetHttpClient } from './fleet-http-client';
import { RepoCheckException } from './repo-check.exception';

function build(responses: Array<{ status: number; body: unknown }> = []) {
  const http = { request: vi.fn<FleetHttpClient['request']>(async () => responses.shift() ?? { status: 200, body: [] }) };
  return { client: new GitHubAppClient({} as never, { githubApiUrl: 'https://forge.test' }, http as never, {} as never), http };
}
const run = (name: string, status: string, conclusion: string | null = null) => ({ name, status, conclusion });
const suite = (status: string, conclusion: string | null, count: number) => ({ status, conclusion, latest_check_runs_count: count });
const status = (...statuses: Array<{ state: string; context: string }>) => ({ state: statuses.length ? 'failure' : 'pending', statuses });
const pages = (runs: unknown[] = [], suites: unknown[] = [], combined: unknown = status()) => [
  { status: 200, body: { check_runs: runs } }, { status: 200, body: { check_suites: suites } }, { status: 200, body: combined },
];
const read = (client: GitHubAppClient) => client.readCommitCi('token', 'acme', 'repo', 'sha');

describe('GitHubAppClient readCommitCi', () => {
  it('AC-1 returns red when a failed check and a running check coexist', async () => {
    const { client } = build(pages([run('lint', 'completed', 'failure'), run('build', 'in_progress')]));
    await expect(read(client)).resolves.toEqual({ state: 'red', failed: ['lint'] });
  });
  it('AC-2 includes the failed check name', async () => {
    const { client } = build(pages([run('unit tests', 'completed', 'timed_out')]));
    await expect(read(client)).resolves.toMatchObject({ failed: ['unit tests'] });
  });
  it('AC-3 returns red for a status error', async () => {
    const { client } = build(pages([], [], status({ state: 'error', context: 'deploy' })));
    await expect(read(client)).resolves.toEqual({ state: 'red', failed: ['deploy'] });
  });
  it('AC-4 returns red for a failed suite without runs', async () => {
    const { client } = build(pages([], [suite('completed', 'startup_failure', 0)]));
    await expect(read(client)).resolves.toEqual({ state: 'red', failed: ['check suite'] });
  });
  it('AC-5 returns pending for an incomplete suite with runs after successful checks', async () => {
    const { client } = build(pages([run('lint', 'completed', 'success')], [suite('in_progress', null, 1)]));
    await expect(read(client)).resolves.toEqual({ state: 'pending', failed: [] });
  });
  it('AC-6 returns pending for a pending commit status', async () => {
    const { client } = build(pages([], [], status({ state: 'pending', context: 'ci/build' })));
    await expect(read(client)).resolves.toEqual({ state: 'pending', failed: [] });
  });
  it('AC-7 treats success, neutral and skipped completed runs as green', async () => {
    const { client } = build(pages([run('a', 'completed', 'success'), run('b', 'completed', 'neutral'), run('c', 'completed', 'skipped')]));
    await expect(read(client)).resolves.toEqual({ state: 'green', failed: [] });
  });
  it('AC-8 ignores an open suite with no check runs when a run succeeded', async () => {
    const { client } = build(pages([run('lint', 'completed', 'success')], [suite('queued', null, 0)]));
    await expect(read(client)).resolves.toEqual({ state: 'green', failed: [] });
  });
  it('AC-9 returns none when combined pending status has no statuses or runs', async () => {
    const { client } = build(pages([], [], status()));
    await expect(read(client)).resolves.toEqual({ state: 'none', failed: [] });
  });
  it('AC-10 finds a failed check on the second page', async () => {
    const { client } = build([
      { status: 200, body: { check_runs: Array.from({ length: 100 }, (_, i) => run(`ok-${i}`, 'completed', 'success')) } },
      { status: 200, body: { check_runs: [run('second-page failure', 'completed', 'failure')] } },
      { status: 200, body: { check_suites: [] } }, { status: 200, body: status() },
    ]);
    await expect(read(client)).resolves.toEqual({ state: 'red', failed: ['second-page failure'] });
  });
  it('AC-11 rejects a full tenth check-runs page as provider_error', async () => {
    const { client } = build(Array.from({ length: 10 }, () => ({ status: 200, body: { check_runs: Array.from({ length: 100 }, () => run('ok', 'completed', 'success')) } })));
    await expect(read(client)).rejects.toMatchObject<Partial<RepoCheckException>>({ reason: 'provider_error' });
  });
});
