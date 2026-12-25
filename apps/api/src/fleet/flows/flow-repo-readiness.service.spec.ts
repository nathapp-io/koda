import { RepoCheckException } from '../git-broker/repo-check.exception';
import { FlowRepoReadiness } from './flow-repo-readiness.service';

const GITHUB = {
  id: 'r1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main',
  host: 'https://github.com', githubInstallationId: 77n as bigint | null, fixAllowUnprotected: false,
};
const GITLAB = { ...GITHUB, id: 'r2', provider: 'gitlab', name: 'lib', defaultBranch: 'trunk', host: 'https://gitlab.com', githubInstallationId: null };

function setup(rows: Array<typeof GITHUB> = [GITHUB]) {
  const repos = { findFlowRepo: vi.fn(async (id: string) => rows.find((row) => row.id === id) ?? null) };
  const github = {
    mintReadOnlyToken: vi.fn().mockResolvedValue({ token: 'read-secret', expiresAt: new Date() }),
    isBranchProtected: vi.fn().mockResolvedValue(true),
  };
  const credentials = { call: vi.fn(async (_repo: unknown, _kind: string, fn: (access: unknown) => Promise<unknown>) => fn({ token: 'write-secret' })) };
  const gitlab = { getBranchPushState: vi.fn().mockResolvedValue({ protected: true, canPush: false }) };
  const readiness = new FlowRepoReadiness(repos as never, github as never, credentials as never, gitlab as never);
  const warn = vi.spyOn(readiness['logger'], 'warn').mockImplementation(() => undefined);
  return { readiness, repos, github, credentials, gitlab, warn };
}

const refusedWith = (repos: string) => ({ status: 409, response: { code: 409, args: { repos }, prefix: 'fleet.flows.branchUnprotected' } });

describe('FlowRepoReadiness', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is ready when the GitHub default branch is protected, asking with a read-only token', async () => {
    const { readiness, github } = setup();
    await expect(readiness.assertReady('p1', ['r1'])).resolves.toBeUndefined();
    expect(github.mintReadOnlyToken).toHaveBeenCalledWith(77n, 'app');
    expect(github.isBranchProtected).toHaveBeenCalledWith('read-secret', 'acme', 'app', 'main');
  });

  it('refuses an unprotected GitHub default branch, naming the repository and the branch', async () => {
    const { readiness, github } = setup();
    github.isBranchProtected.mockResolvedValue(false);
    await expect(readiness.assertReady('p1', ['r1'])).rejects.toMatchObject(refusedWith('acme/app (main)'));
  });

  it.each([
    ['protected, no push', { protected: true, canPush: false }, true],
    ['protected, but the credential can push', { protected: true, canPush: true }, false],
    ['unprotected', { protected: false, canPush: false }, false],
  ])('GitLab: %s', async (_name, state, ready) => {
    const { readiness, gitlab, credentials, github } = setup([GITLAB]);
    gitlab.getBranchPushState.mockResolvedValue(state);
    const check = readiness.assertReady('p1', ['r2']);
    if (ready) await expect(check).resolves.toBeUndefined();
    else await expect(check).rejects.toMatchObject(refusedWith('acme/lib (trunk)'));
    expect(credentials.call).toHaveBeenCalledWith(expect.objectContaining({ id: 'r2', host: 'https://gitlab.com' }), 'write', expect.any(Function));
    expect(gitlab.getBranchPushState).toHaveBeenCalledWith({ token: 'write-secret' }, 'trunk');
    expect(github.mintReadOnlyToken).not.toHaveBeenCalled();
  });

  it('is ready without asking the forge when fixes on an unprotected branch are allowed', async () => {
    const { readiness, github, credentials } = setup([{ ...GITHUB, fixAllowUnprotected: true }, { ...GITLAB, fixAllowUnprotected: true }]);
    await expect(readiness.assertReady('p1', ['r1', 'r2'])).resolves.toBeUndefined();
    expect(github.mintReadOnlyToken).not.toHaveBeenCalled();
    expect(credentials.call).not.toHaveBeenCalled();
  });

  it('names only the repositories that fail, in the order asked', async () => {
    const other = { ...GITHUB, id: 'r3', name: 'web' };
    const { readiness, github, gitlab } = setup([GITHUB, GITLAB, other]);
    github.isBranchProtected.mockImplementation(async (_token: string, _owner: string, name: string) => name !== 'web');
    gitlab.getBranchPushState.mockResolvedValue({ protected: false, canPush: true });
    await expect(readiness.assertReady('p1', ['r3', 'r1', 'r2'])).rejects.toMatchObject(refusedWith('acme/web (main), acme/lib (trunk)'));
  });

  it.each([
    ['the forge refuses', new RepoCheckException('provider_unreachable'), 'provider_unreachable'],
    ['anything else breaks', new TypeError('secret-in-message'), 'TypeError'],
  ])('is ready with a warning when %s, and never logs the message', async (_name, error, logged) => {
    const { readiness, github, warn } = setup();
    github.mintReadOnlyToken.mockRejectedValue(error);
    await expect(readiness.assertReady('p1', ['r1'])).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain(logged);
    expect(warn.mock.calls[0][0]).not.toContain('secret-in-message');
  });

  it('still refuses the failing repository when another one cannot be checked', async () => {
    const { readiness, github, credentials } = setup([GITHUB, GITLAB]);
    github.isBranchProtected.mockResolvedValue(false);
    credentials.call.mockRejectedValue(new RepoCheckException('gitlab_token_invalid'));
    await expect(readiness.assertReady('p1', ['r1', 'r2'])).rejects.toMatchObject(refusedWith('acme/app (main)'));
  });

  it('leaves a missing, foreign or unconnected repository to the start\'s own refusals', async () => {
    const { readiness, github } = setup([{ ...GITHUB, projectId: 'other' }, { ...GITHUB, id: 'r4', githubInstallationId: null }]);
    await expect(readiness.assertReady('p1', ['r1', 'r4', 'gone'])).resolves.toBeUndefined();
    expect(github.mintReadOnlyToken).not.toHaveBeenCalled();
  });

  it('is ready with a warning when the repository row cannot be read', async () => {
    const { readiness, repos, warn } = setup();
    repos.findFlowRepo.mockRejectedValue(new Error('db'));
    await expect(readiness.assertReady('p1', ['r1'])).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });
});
