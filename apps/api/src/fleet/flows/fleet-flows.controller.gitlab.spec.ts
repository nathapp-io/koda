import { AppException } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { FleetFlowsController } from './fleet-flows.controller';
import { RepoCheckException, type RepoCheckReason } from '../git-broker/repo-check.exception';
import { FleetReposService } from '../repos/fleet-repos.service';
import { mockAuditRecorder, mockTransactionManager } from '../../common/test-helpers/global-stubs.module';

const sha = 'a'.repeat(40);
const body = {
  remoteUrl: 'https://gitlab.com/grp/app', branch: 'feat/flow-x', specSha: sha,
  features: [{ feature: 'flow-x', specPath: 'docs/one.md' }, { feature: 'flow-y', specPath: 'docs/two.md' }],
  roles: { reviewer: 'acp:claude', supervisor: 'native:fast' }, costCapUsd: 25,
};

function setup(options: { installationId?: bigint | null; repo?: boolean; repos?: unknown } = {}) {
  const repo = { id: 'repo-1', projectId: 'project-1', owner: 'grp', name: 'app', host: 'https://gitlab.com',
    provider: 'gitlab', githubInstallationId: options.installationId ?? null, defaultBranch: 'main' };
  const repos = (options.repos ?? { findGitLabByRemoteUrl: vi.fn().mockResolvedValue(options.repo === false ? null : repo), findByIdentity: vi.fn() }) as {
    findGitLabByRemoteUrl: ReturnType<typeof vi.fn>;
    findByIdentity: ReturnType<typeof vi.fn>;
  };
  const projects = { findAllForPrincipal: vi.fn().mockResolvedValue([{ id: 'project-1', slug: 'web' }]) };
  const permissions = { can: vi.fn().mockResolvedValue({ allowed: true }) };
  const credentials = { call: vi.fn(async (_repo: unknown, _kind: string, fn: (access: { token: string }) => Promise<unknown>) => fn({ token: 'read-secret' })) };
  const gitlab = { getBranchHead: vi.fn().mockResolvedValue(sha), getFile: vi.fn().mockResolvedValue({ content: Buffer.from('spec') }),
    listOpenMergeRequests: vi.fn().mockResolvedValue([]) };
  const github = { mintReadOnlyToken: vi.fn(), mintThreadReadToken: vi.fn(), getBranchHead: vi.fn(), getFile: vi.fn() };
  const gate = { run: vi.fn().mockResolvedValue({ status: 'pending', request: { id: 'create-ask' } }) };
  const readiness = { assertReady: vi.fn().mockResolvedValue(undefined) };
  const controller = new FleetFlowsController(repos as never, projects as never, permissions as never, github as never,
    gate as never, {} as never, credentials as never, gitlab as never, readiness as never);
  const principal = { actorType: 'agent', id: 'agent-1' } as const;
  return { repo, repos, projects, permissions, credentials, gitlab, github, gate, readiness, principal,
    send: (input: unknown = body) => controller.create(input, principal as never) };
}

async function refusal(promise: Promise<unknown>, status: number, prefix: string, args: Record<string, unknown> = {}) {
  const error: unknown = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AppException);
  // The app exceptions carry their own code: a permission refusal answers 40003 and a validation
  // refusal the request-parameter code, whatever the HTTP status is.
  const code = status === 403 ? 40003 : status === 400 ? -2 : status;
  expect(error).toMatchObject({ status, response: { code, args, prefix } });
}

describe('FleetFlowsController GitLab preflight', () => {
  it('AC-1/2/3: reads head and each spec through per-call credentials before gate, without GitHub lookup or methods', async () => {
    const { send, repo, repos, credentials, gitlab, github, gate } = setup();
    await expect(send()).rejects.toMatchObject({ request: { id: 'create-ask' } });
    expect(repos.findGitLabByRemoteUrl).toHaveBeenCalledWith(body.remoteUrl);
    expect(repos.findByIdentity).not.toHaveBeenCalled();
    expect(credentials.call).toHaveBeenCalledTimes(3);
    expect(gitlab.getBranchHead).toHaveBeenCalledWith({ token: 'read-secret' }, body.branch);
    expect(gitlab.getFile.mock.calls).toEqual(body.features.map(({ specPath }) => [{ token: 'read-secret' }, specPath, sha]));
    expect(gitlab.getFile.mock.invocationCallOrder.every((order) => order < gate.run.mock.invocationCallOrder[0])).toBe(true);
    expect(gate.run).toHaveBeenCalledWith(expect.objectContaining({ input: expect.objectContaining({ projectId: 'project-1', repoId: repo.id, body: expect.objectContaining({ remoteUrl: body.remoteUrl }) }) }));
    expect(github.mintReadOnlyToken).not.toHaveBeenCalled();
    expect(github.getBranchHead).not.toHaveBeenCalled();
    expect(github.getFile).not.toHaveBeenCalled();
    expect(credentials.call).toHaveBeenNthCalledWith(1, repo, 'read', expect.any(Function));
  });

  it('AC-4: provider selects GitLab even when the row has an installation id', async () => {
    const { send, github, credentials } = setup({ installationId: 9n });
    await expect(send()).rejects.toMatchObject({ request: { id: 'create-ask' } });
    expect(credentials.call).toHaveBeenCalled();
    expect(github.mintReadOnlyToken).not.toHaveBeenCalled();
  });

  it('AC-5: an unresolved GitLab remote is not found', async () => {
    const { send } = setup({ repo: false });
    await refusal(send(), 404, 'fleet.flows.repoNotFound');
  });

  it('AC-6: inaccessible project is hidden before a GitLab call', async () => {
    const { send, projects, credentials } = setup();
    projects.findAllForPrincipal.mockResolvedValue([]);
    await refusal(send(), 404, 'fleet.flows.repoNotFound');
    expect(credentials.call).not.toHaveBeenCalled();
  });

  it('AC-7: missing project create permission refuses before a GitLab call', async () => {
    const { send, permissions, credentials } = setup();
    permissions.can.mockResolvedValue({ allowed: false });
    await refusal(send(), 403, 'permissions');
    expect(credentials.call).not.toHaveBeenCalled();
  });

  it('AC-8: rejects a spec sha that is not branch head before gate', async () => {
    const { send, gitlab, gate } = setup();
    gitlab.getBranchHead.mockResolvedValue('b'.repeat(40));
    await refusal(send(), 409, 'fleet.flows.specShaNotHead');
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('AC-9: reports the missing spec path', async () => {
    const { send, gitlab, gate } = setup();
    gitlab.getFile.mockResolvedValueOnce({ content: Buffer.from('ok') }).mockResolvedValueOnce(null);
    await refusal(send(), 422, 'fleet.flows.specMissing', { path: 'docs/two.md' });
    expect(gate.run).not.toHaveBeenCalled();
  });

  it.each<RepoCheckReason>(['gitlab_credentials_missing', 'gitlab_token_invalid', 'app_permissions_insufficient'])('AC-10: maps %s to GitLab not connected', async (reason) => {
    const { send, credentials, gate } = setup();
    credentials.call.mockRejectedValue(new RepoCheckException(reason));
    await refusal(send(), 409, 'fleet.flows.gitlabNotConnected');
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('AC-11: maps a missing branch to branch not found', async () => {
    const { send, gitlab, gate } = setup();
    gitlab.getBranchHead.mockRejectedValue(new RepoCheckException('repo_not_found'));
    await refusal(send(), 409, 'fleet.flows.branchNotFound');
    expect(gate.run).not.toHaveBeenCalled();
  });

  it.each<RepoCheckReason>(['provider_error', 'provider_unreachable', 'vcs_encryption_key_missing'])('AC-12: maps %s to forge unavailable', async (reason) => {
    const { send, gitlab, gate } = setup();
    gitlab.getBranchHead.mockRejectedValue(new RepoCheckException(reason));
    await refusal(send(), 503, 'fleet.flows.forgeUnavailable');
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('AC-13: rethrows unrelated RepoCheckException unchanged', async () => {
    const { send, credentials } = setup();
    const error = new RepoCheckException('gitlab_host_blocked');
    credentials.call.mockRejectedValue(error);
    await expect(send()).rejects.toBe(error);
  });
});

describe('FleetFlowsController GitLab handoff preflight', () => {
  const feature = 'handoff-x';
  const prdPath = `.nax/features/${feature}/prd.json`;
  /** The chat run's record: its newest run is publishable at the head it hands over. */
  const record = [{ runId: 'run-1', file: 'result.json', mtimeMs: 1,
    content: JSON.stringify({ schemaVersion: 1, featureWorkflow: { step: 'done', outcome: 'pushed', head: sha } }) }];
  const handoffBody = (branch: string) => ({
    remoteUrl: 'https://gitlab.com/grp/app', branch,
    roles: { reviewer: 'acp:claude', supervisor: 'native:fast' }, costCapUsd: 25,
    handoff: { feature, headSha: sha, record },
  });
  /** The PRD at the head: the branch it names and the stories it still holds. */
  const prd = (branch: string, userStories: unknown[] = []) =>
    Buffer.from(JSON.stringify({ branchName: branch, userStories }));

  it('AC-1: reads the head, the PRD and the merge requests with one read credential, then opens the gate', async () => {
    const { send, credentials, gitlab, github, gate } = setup();
    gitlab.getFile.mockResolvedValue({ content: prd('feat/handoff-x') });
    await expect(send(handoffBody('feat/handoff-x'))).rejects.toMatchObject({ request: { id: 'create-ask' } });
    expect(credentials.call).toHaveBeenCalledTimes(1);
    expect(credentials.call).toHaveBeenCalledWith(expect.objectContaining({ id: 'repo-1' }), 'read', expect.any(Function));
    expect(gitlab.getBranchHead).toHaveBeenCalledWith({ token: 'read-secret' }, 'feat/handoff-x');
    expect(gitlab.getFile).toHaveBeenCalledWith({ token: 'read-secret' }, prdPath, sha);
    expect(gitlab.listOpenMergeRequests).toHaveBeenCalledWith({ token: 'read-secret' }, 'grp/app');
    expect(gate.run).toHaveBeenCalledWith(expect.objectContaining({ variant: 'rest:fleet-nax-handoff-flow.create' }));
    expect(github.mintThreadReadToken).not.toHaveBeenCalled();
  });

  it('refuses a hand-over to a repository that is not ready, without opening the gate', async () => {
    const { send, gitlab, gate, readiness } = setup();
    gitlab.getFile.mockResolvedValue({ content: prd('feat/handoff-x') });
    readiness.assertReady.mockRejectedValue(new ConflictAppException({ repos: 'grp/app (main)' }, 'fleet.flows.branchUnprotected'));
    await refusal(send(handoffBody('feat/handoff-x')), 409, 'fleet.flows.branchUnprotected', { repos: 'grp/app (main)' });
    expect(readiness.assertReady).toHaveBeenCalledWith('project-1', ['repo-1']);
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('AC-2: refuses a handoff on the default branch with 400 before any read', async () => {
    const { send, credentials, gate } = setup();
    await refusal(send(handoffBody('main')), 400, 'fleet.flowInput', { reason: 'branch' });
    expect(credentials.call).not.toHaveBeenCalled();
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('AC-3: refuses a handoff whose branch head moved with 409', async () => {
    const { send, gitlab, gate } = setup();
    gitlab.getBranchHead.mockResolvedValue('b'.repeat(40));
    await refusal(send(handoffBody('feat/handoff-x')), 409, 'fleet.flows.handoffHeadMoved');
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('AC-4: refuses a handoff without a PRD at the head with 422', async () => {
    const { send, gitlab, gate } = setup();
    gitlab.getFile.mockResolvedValue(null);
    await refusal(send(handoffBody('feat/handoff-x')), 422, 'fleet.flows.prdMissing', { path: prdPath });
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('AC-5: refuses a handoff whose PRD names another branch with 422', async () => {
    const { send, gitlab, gate } = setup();
    gitlab.getFile.mockResolvedValue({ content: prd('feat/other') });
    await refusal(send(handoffBody('feat/handoff-x')), 422, 'fleet.flows.handoffBranchMismatch');
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('AC-6: refuses a handoff with a pending PRD story with 422', async () => {
    const { send, gitlab, gate } = setup();
    gitlab.getFile.mockResolvedValue({ content: prd('feat/handoff-x', [{ id: 'US-002', status: 'pending', passes: false }]) });
    await refusal(send(handoffBody('feat/handoff-x')), 422, 'fleet.flows.handoffStoriesPending', { storyIds: ['US-002'] });
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('AC-7: refuses a handoff whose head already has an open merge request with 409', async () => {
    const { send, gitlab, gate } = setup();
    gitlab.getFile.mockResolvedValue({ content: prd('feat/handoff-x') });
    gitlab.listOpenMergeRequests.mockResolvedValue([{ number: 9, headSha: sha, draft: false, headRepoFullName: 'grp/app', updatedAt: new Date() }]);
    await refusal(send(handoffBody('feat/handoff-x')), 409, 'fleet.flows.handoffPrOpen', { prNumber: 9 });
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('AC-8: maps a missing credential to GitLab not connected', async () => {
    const { send, credentials, gate } = setup();
    credentials.call.mockRejectedValue(new RepoCheckException('gitlab_credentials_missing'));
    await refusal(send(handoffBody('feat/handoff-x')), 409, 'fleet.flows.gitlabNotConnected');
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('AC-9: maps a missing branch to branch not found', async () => {
    const { send, gitlab, gate } = setup();
    gitlab.getBranchHead.mockRejectedValue(new RepoCheckException('repo_not_found'));
    await refusal(send(handoffBody('feat/handoff-x')), 409, 'fleet.flows.branchNotFound');
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('AC-10: maps a failing forge to forge unavailable', async () => {
    const { send, gitlab, gate } = setup();
    gitlab.getBranchHead.mockRejectedValue(new RepoCheckException('provider_error'));
    await refusal(send(handoffBody('feat/handoff-x')), 503, 'fleet.flows.forgeUnavailable');
    expect(gate.run).not.toHaveBeenCalled();
  });
});

describe('the GitLab remote URL reaches the repo lookup', () => {
  /** The registered row a GitLab remote resolves to. */
  const registered = {
    id: 'repo-1', projectId: 'project-1', owner: 'grp', name: 'app', host: 'https://gitlab.com',
    provider: 'gitlab', githubInstallationId: null, defaultBranch: 'main', createdById: 'u1',
    createdAt: new Date(0), autoReview: false, autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000',
    autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null,
  };

  /**
   * The service's own lookup, wired to a repository stub that answers with the one registered GitLab
   * row: the controller has to hand it the canonical URL, or the row is never found.
   */
  const reposService = () => {
    const repository = {
      findGitLabByRemote: vi.fn(async (identities: Array<{ host: string; owner: string; name: string }>) =>
        (identities.some((identity) => identity.name.toLowerCase() === 'app') ? [registered] : [])),
    };
    return { repository, service: new FleetReposService(repository as never, {} as never, {} as never, {} as never,
      {} as never, { gitlabBotName: 'koda-fleet' } as never, {} as never, mockTransactionManager,
      mockAuditRecorder, {} as never, { webPublicUrl: null } as never, {} as never, {} as never, {} as never) };
  };

  it('hands the lookup the canonical URL, not the submitted clone URL', async () => {
    const { send, repos, gate } = setup();
    await expect(send({ ...body, remoteUrl: 'https://gitlab.com/grp/app.git' })).rejects.toMatchObject({ request: { id: 'create-ask' } });
    expect(repos.findGitLabByRemoteUrl).toHaveBeenCalledWith('https://gitlab.com/grp/app');
    // The submitted URL stays in the approval payload: it is what the caller asked for.
    expect(gate.run).toHaveBeenCalledWith(expect.objectContaining({ input: expect.objectContaining({
      body: expect.objectContaining({ remoteUrl: 'https://gitlab.com/grp/app.git' }) }) }));
  });

  it.each([
    'https://gitlab.com/grp/app.git',
    'https://gitlab.com/grp/app.git/',
    'https://gitlab.com/grp/app/',
  ])('resolves the registered repo for %s', async (remoteUrl) => {
    const { repository, service } = reposService();
    const { send, gate } = setup({ repos: service });
    await expect(send({ ...body, remoteUrl })).rejects.toMatchObject({ request: { id: 'create-ask' } });
    expect(repository.findGitLabByRemote).toHaveBeenCalledWith([{ host: 'https://gitlab.com', owner: 'grp', name: 'app' }]);
    expect(gate.run).toHaveBeenCalled();
  });

  it('refuses a remote no registered repo answers for', async () => {
    const { repository, service } = reposService();
    repository.findGitLabByRemote.mockResolvedValue([]);
    const { send, gate } = setup({ repos: service });
    await refusal(send({ ...body, remoteUrl: 'https://gitlab.com/grp/other.git' }), 404, 'fleet.flows.repoNotFound');
    expect(gate.run).not.toHaveBeenCalled();
  });
});
