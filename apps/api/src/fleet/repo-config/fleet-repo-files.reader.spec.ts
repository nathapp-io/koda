import { RepoCheckException } from '../git-broker/repo-check.exception';
import type { FleetRepoRef } from '../jobs/domain/fleet-job.domain';
import { decodeNaxFile, forgeCall, toNaxEntries } from './fleet-repo-files.reader';
import { GithubFleetRepoFilesReader } from './github-fleet-repo-files.reader';
import { GitlabFleetRepoFilesReader } from './gitlab-fleet-repo-files.reader';
import { FleetRepoFilesRouter } from './fleet-repo-files.router';
import type { SpecFileList } from './spec-files';
import { ForgeErrorException, NaxFileUnreadableException, RepoUnreachableException } from './repo-config.exceptions';

const GH: FleetRepoRef = { id: 'repo-1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'trunk', githubInstallationId: BigInt(77) };
const GL: FleetRepoRef = { ...GH, id: 'repo-2', provider: 'gitlab', owner: 'grp/sub', githubInstallationId: null };

describe('toNaxEntries', () => {
  it('keeps allowlisted blobs only, sorted by group then path', () => {
    const out = toNaxEntries([
      { path: '.nax/status.json', type: 'blob', sha: 'x', size: 1 },
      { path: '.nax/profiles/fast.env', type: 'blob', sha: 'x', size: 1 },
      { path: '.nax/rules', type: 'tree', sha: 'x', size: null },
      { path: '.nax/config.json', type: 'blob', sha: 'c', size: 3 },
      { path: '.nax/rules/z.md', type: 'blob', sha: 'z', size: 4 },
      { path: '.nax/rules/a.md', type: 'blob', sha: 'a', size: 5 },
      { path: '.nax/context.md', type: 'blob', sha: 'k', size: null },
    ]);
    expect(out).toEqual([
      { path: '.nax/rules/a.md', size: 5, blobSha: 'a', group: 'rules' },
      { path: '.nax/rules/z.md', size: 4, blobSha: 'z', group: 'rules' },
      { path: '.nax/context.md', size: null, blobSha: 'k', group: 'context' },
      { path: '.nax/config.json', size: 3, blobSha: 'c', group: 'config' },
    ]);
  });
});

describe('decodeNaxFile', () => {
  it('decodes UTF-8 text', () => {
    expect(decodeNaxFile('.nax/context.md', { sha: 's', size: 3, content: Buffer.from('hé') })).toEqual({ path: '.nax/context.md', blobSha: 's', content: 'hé' });
  });
  it.each([
    ['too_large', { sha: 's', size: 262_145, content: Buffer.alloc(262_145, 97) }],
    ['not_text', { sha: 's', size: 2, content: Buffer.from([0xff, 0xfe]) }],
    ['not_text', { sha: 's', size: 3, content: Buffer.from('a\u0000b') }],
  ])('refuses %s', (reason, file) => {
    expect(() => decodeNaxFile('.nax/context.md', file)).toThrow(NaxFileUnreadableException);
    try { decodeNaxFile('.nax/context.md', file); } catch (e) { expect((e as NaxFileUnreadableException).reason).toBe(reason); }
  });
});

describe('forgeCall', () => {
  it.each(['vcs_connection_missing', 'vcs_connection_mismatch', 'vcs_encryption_key_missing', 'app_not_installed', 'github_app_not_configured', 'gitlab_token_invalid', 'repo_not_found'])(
    'maps %s to 409 repo_unreachable', async (reason) => {
      await expect(forgeCall(async () => { throw new RepoCheckException(reason as never); })).rejects.toBeInstanceOf(RepoUnreachableException);
    });
  it.each(['provider_error', 'provider_unreachable'])('maps %s to 502', async (reason) => {
    await expect(forgeCall(async () => { throw new RepoCheckException(reason as never); })).rejects.toBeInstanceOf(ForgeErrorException);
  });
  it('passes other errors through', async () => {
    const boom = new Error('boom');
    await expect(forgeCall(async () => { throw boom; })).rejects.toBe(boom);
  });
});

describe('GithubFleetRepoFilesReader', () => {
  const github = {
    mintInstallationToken: vi.fn(async () => ({ token: 'ghs_t', expiresAt: new Date() })),
    getBranchHead: vi.fn(async () => 'c0ffee1'),
    getTree: vi.fn(),
    getSubtree: vi.fn(async () => ({ truncated: false, entries: [{ path: 'context.md', type: 'blob', sha: 'k', size: 9 }, { path: 'features/x/prd.json', type: 'blob', sha: 'f', size: 1 }] })),
    getFile: vi.fn(async () => ({ sha: 'k', size: 2, content: Buffer.from('hi') })),
  };
  const reader = new GithubFleetRepoFilesReader(github as never);
  beforeEach(() => {
    vi.resetAllMocks();
    github.mintInstallationToken.mockResolvedValue({ token: 'ghs_t', expiresAt: new Date() });
    github.getBranchHead.mockResolvedValue('c0ffee1');
    github.getSubtree.mockResolvedValue({ truncated: false, entries: [{ path: 'context.md', type: 'blob', sha: 'k', size: 9 }, { path: 'features/x/prd.json', type: 'blob', sha: 'f', size: 1 }] });
    github.getFile.mockResolvedValue({ sha: 'k', size: 2, content: Buffer.from('hi') });
  });

  it('lists .nax from the default-branch head with one mint', async () => {
    await expect(reader.list(GH)).resolves.toEqual({ baseSha: 'c0ffee1', defaultBranch: 'trunk', files: [{ path: '.nax/context.md', size: 9, blobSha: 'k', group: 'context' }] });
    expect(github.mintInstallationToken).toHaveBeenCalledTimes(1);
    expect(github.mintInstallationToken).toHaveBeenCalledWith(BigInt(77), 'app');
    expect(github.getSubtree).toHaveBeenCalledExactlyOnceWith('ghs_t', 'acme', 'app', 'c0ffee1', '.nax', true);
    expect(github.getTree).not.toHaveBeenCalled();
  });

  it('returns no files when the repo has no .nax dir', async () => {
    github.getSubtree.mockResolvedValueOnce(null);
    await expect(reader.list(GH)).resolves.toEqual({ baseSha: 'c0ffee1', defaultBranch: 'trunk', files: [] });
  });

  it('refuses a truncated .nax tree (502) and a repo without an installation (409)', async () => {
    github.getSubtree.mockResolvedValueOnce({ truncated: true, entries: [] });
    await expect(reader.list(GH)).rejects.toBeInstanceOf(ForgeErrorException);
    github.mintInstallationToken.mockClear();
    github.getBranchHead.mockClear();
    github.getSubtree.mockClear();
    await expect(reader.list({ ...GH, githubInstallationId: null })).rejects.toBeInstanceOf(RepoUnreachableException);
    expect(github.mintInstallationToken).not.toHaveBeenCalled();
    expect(github.getBranchHead).not.toHaveBeenCalled();
    expect(github.getSubtree).not.toHaveBeenCalled();
  });

  it('AC-1: resolves the requested GitHub branch using the minted token and repo identity', async () => {
    await reader.listSpecs(GH, 'main');
    expect(github.getBranchHead).toHaveBeenCalledWith('ghs_t', 'acme', 'app', 'main');
  });

  it('AC-2: reads the recursive .nax subtree at the requested GitHub head', async () => {
    github.getBranchHead.mockResolvedValueOnce('spec-head');
    await reader.listSpecs(GH, 'main');
    expect(github.getSubtree).toHaveBeenCalledWith('ghs_t', 'acme', 'app', 'spec-head', '.nax', true);
  });

  it('AC-3: lists GitHub feature specs with their feature name and requested ref', async () => {
    github.getSubtree.mockResolvedValueOnce({ truncated: false, entries: [{ path: 'features/login/spec.md', type: 'blob', sha: 's', size: 12 }] });
    await expect(reader.listSpecs(GH, 'main')).resolves.toEqual({ ref: 'main', files: [{ path: '.nax/features/login/spec.md', feature: 'login' }], truncated: false });
  });

  it('AC-4: reports a truncated GitHub spec subtree without changing config listing refusal', async () => {
    github.getSubtree.mockResolvedValueOnce({ truncated: true, entries: [{ path: 'features/login/spec.md', type: 'blob', sha: 's', size: 12 }] });
    await expect(reader.listSpecs(GH, 'main')).resolves.toMatchObject({ truncated: true, files: [{ path: '.nax/features/login/spec.md', feature: 'login' }] });
    github.getSubtree.mockResolvedValueOnce({ truncated: true, entries: [] });
    await expect(reader.list(GH)).rejects.toBeInstanceOf(ForgeErrorException);
  });

  it('AC-5: answers with no files when the GitHub .nax subtree is absent', async () => {
    github.getSubtree.mockResolvedValueOnce(null);
    await expect(reader.listSpecs(GH, 'main')).resolves.toEqual({ ref: 'main', files: [], truncated: false });
  });

  it('AC-6: refuses GitHub spec listing without an installation', async () => {
    await expect(reader.listSpecs({ ...GH, githubInstallationId: null }, 'main')).rejects.toBeInstanceOf(RepoUnreachableException);
  });

  it('reads one file at a ref; a missing file is 404', async () => {
    await expect(reader.read(GH, '.nax/context.md', 'c0ffee1')).resolves.toEqual({ path: '.nax/context.md', blobSha: 'k', content: 'hi' });
    expect(github.getFile).toHaveBeenCalledWith('ghs_t', 'acme', 'app', '.nax/context.md', 'c0ffee1');
    github.getFile.mockResolvedValueOnce(null);
    await expect(reader.read(GH, '.nax/context.md', 'c0ffee1')).rejects.toMatchObject({ status: 404 });
  });

  it('leaves out files whose names fall outside the allowlist (spaces, non-ASCII) and lists the rest', async () => {
    github.getSubtree
      .mockResolvedValueOnce({ truncated: false, entries: [
        { path: 'rules/my rule.md', type: 'blob', sha: 's1', size: 1 },
        { path: 'rules/规则.md', type: 'blob', sha: 's2', size: 1 },
        { path: 'rules/ok.md', type: 'blob', sha: 's3', size: 1 },
      ] });
    await expect(reader.list(GH)).resolves.toEqual({ baseSha: 'c0ffee1', defaultBranch: 'trunk', files: [{ path: '.nax/rules/ok.md', size: 1, blobSha: 's3', group: 'rules' }] });
  });
});

describe('GitlabFleetRepoFilesReader', () => {
  const gitlab = {
    getBranchHead: vi.fn(async () => 'c1'),
    listTree: vi.fn(async () => [{ path: '.nax/rules/a.md', type: 'blob', sha: 'a', size: null }]),
    listTreeBounded: vi.fn(async () => ({ entries: [], truncated: false })),
    getFile: vi.fn(async () => ({ sha: 'a', size: 1, content: Buffer.from('x') })),
  };
  /** The access the credential store answers a GitLab call with. */
  const access = { token: 'glpat', target: { apiBase: 'https://gitlab.example.com/api/v4', projectId: 42 } };
  const credentials = {
    call: vi.fn(async (_repo: unknown, _kind: unknown, fn: (a: unknown) => Promise<unknown>) => fn(access)),
  };
  const reader = new GitlabFleetRepoFilesReader(gitlab as never, credentials as never);
  beforeEach(() => {
    vi.resetAllMocks();
    gitlab.getBranchHead.mockResolvedValue('c1');
    gitlab.listTree.mockResolvedValue([{ path: '.nax/rules/a.md', type: 'blob', sha: 'a', size: null }]);
    gitlab.listTreeBounded.mockResolvedValue({ entries: [], truncated: false });
    gitlab.getFile.mockResolvedValue({ sha: 'a', size: 1, content: Buffer.from('x') });
    credentials.call.mockImplementation(async (_repo, _kind, fn) => fn(access));
  });

  it('AC-14: lists the .nax entries through the read credential of the repo', async () => {
    await expect(reader.list(GL)).resolves.toEqual({ baseSha: 'c1', defaultBranch: 'trunk', files: [{ path: '.nax/rules/a.md', size: null, blobSha: 'a', group: 'rules' }] });
    expect(credentials.call).toHaveBeenCalledWith(expect.objectContaining({ id: 'repo-2' }), 'read', expect.any(Function));
    expect(gitlab.getBranchHead).toHaveBeenCalledWith(access, 'trunk');
    expect(gitlab.listTree).toHaveBeenCalledWith(access, '.nax', 'c1');
  });

  it('AC-7: obtains the GitLab reader access through the read credential callback', async () => {
    await reader.listSpecs(GL, 'main');
    expect(credentials.call).toHaveBeenCalledWith(expect.objectContaining({ id: 'repo-2' }), 'read', expect.any(Function));
  });

  it('AC-8: resolves the requested GitLab branch with the callback access', async () => {
    await reader.listSpecs(GL, 'main');
    expect(gitlab.getBranchHead).toHaveBeenCalledWith(access, 'main');
  });

  it('AC-9: lists .nax/specs with the resolved GitLab head and ten-page bound', async () => {
    gitlab.getBranchHead.mockResolvedValueOnce('spec-head');
    await reader.listSpecs(GL, 'main');
    expect(gitlab.listTreeBounded).toHaveBeenCalledWith(access, '.nax/specs', 'spec-head', 10);
  });

  it('AC-10: lists .nax/features with the resolved GitLab head and thirty-page bound', async () => {
    gitlab.getBranchHead.mockResolvedValueOnce('spec-head');
    await reader.listSpecs(GL, 'main');
    expect(gitlab.listTreeBounded).toHaveBeenCalledWith(access, '.nax/features', 'spec-head', 30);
  });

  it('AC-11: propagates truncation from the GitLab feature listing', async () => {
    gitlab.listTreeBounded
      .mockResolvedValueOnce({ entries: [], truncated: false })
      .mockResolvedValueOnce({ entries: [], truncated: true });
    await expect(reader.listSpecs(GL, 'main')).resolves.toMatchObject({ ref: 'main', truncated: true });
  });

  it('AC-12: selects GitLab feature specs before root specs', async () => {
    gitlab.listTreeBounded
      .mockResolvedValueOnce({ entries: [{ path: '.nax/specs/auth.md', type: 'blob', sha: 'a', size: null }], truncated: false })
      .mockResolvedValueOnce({ entries: [{ path: '.nax/features/login/spec.md', type: 'blob', sha: 'b', size: null }], truncated: false });
    await expect(reader.listSpecs(GL, 'main')).resolves.toEqual({ ref: 'main', truncated: false, files: [
      { path: '.nax/features/login/spec.md', feature: 'login' }, { path: '.nax/specs/auth.md', feature: null },
    ] });
  });

  it('AC-13: propagates truncation from the GitLab root-spec listing', async () => {
    gitlab.listTreeBounded
      .mockResolvedValueOnce({ entries: [], truncated: true })
      .mockResolvedValueOnce({ entries: [], truncated: false });
    await expect(reader.listSpecs(GL, 'main')).resolves.toMatchObject({ ref: 'main', truncated: true });
  });

  it('AC-14: routes GitLab spec listing through the GitLab reader', async () => {
    const gh = { list: vi.fn(), read: vi.fn(), listSpecs: vi.fn() };
    const gl = { list: vi.fn(), read: vi.fn(), listSpecs: vi.fn(async () => ({ ref: 'main', files: [], truncated: false } satisfies SpecFileList)) };
    const router = new FleetRepoFilesRouter(gh as never, gl as never);
    await expect(router.listSpecs(GL, 'main')).resolves.toEqual({ ref: 'main', files: [], truncated: false });
    expect(gl.listSpecs).toHaveBeenCalledWith(GL, 'main');
    expect(gh.listSpecs).not.toHaveBeenCalled();
  });

  it('AC-14: reads a file through the read credential of the repo', async () => {
    await expect(reader.read(GL, '.nax/rules/a.md', 'c1')).resolves.toEqual({ path: '.nax/rules/a.md', blobSha: 'a', content: 'x' });
    expect(credentials.call).toHaveBeenCalledWith(expect.objectContaining({ id: 'repo-2' }), 'read', expect.any(Function));
    expect(gitlab.getFile).toHaveBeenCalledWith(access, '.nax/rules/a.md', 'c1');
  });

  it('maps a missing credential to 409 repo_unreachable', async () => {
    credentials.call.mockRejectedValueOnce(new RepoCheckException('gitlab_credentials_missing'));
    await expect(reader.list(GL)).rejects.toBeInstanceOf(RepoUnreachableException);
  });
});

describe('FleetRepoFilesRouter', () => {
  it('routes by provider', async () => {
    const gh = { list: vi.fn(async () => 'gh'), read: vi.fn() };
    const gl = { list: vi.fn(async () => 'gl'), read: vi.fn() };
    const router = new FleetRepoFilesRouter(gh as never, gl as never);
    await expect(router.list(GH)).resolves.toBe('gh');
    await expect(router.list(GL)).resolves.toBe('gl');
  });
});
