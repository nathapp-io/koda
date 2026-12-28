import { createMock } from '@golevelup/ts-vitest';
import type { ProjectMcpOAuthTokens } from '../../projects/mcp/oauth/project-mcp-oauth-tokens';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import type { FleetJobRecord, FleetRepoRef, IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import { FleetJobKind, FleetJobState } from '../../common/enums';
import type { GitToken } from '../common/protocol';
import { GitTokenBroker } from '../git-broker/git-token.broker';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { GitLabRepoCredentials } from '../git-broker/gitlab-repo-credentials';
import { GitLabAccessChecker } from '../git-broker/gitlab-access-checker';
import { FenceService } from './fence.service';
import { SyncService } from './sync.service';
import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import { FleetActivityService } from '../activity/fleet-activity.service';
import type { ProviderCredentialsService } from '../provider-credentials/provider-credentials.service';
import type { CommandAckProcessor } from './command-ack.processor';

const base = { protocolVersion: 4, bootId: 'b1', daemonVersion: '1', freeSlots: 0, jobs: [], commandAcks: [] };
const repo: FleetRepoRef = { id: 'repo-1', projectId: 'project-1', provider: 'github', owner: 'acme', name: 'repo', defaultBranch: 'main', githubInstallationId: 42n };

function harness(command: FleetJobKind, provider: 'github' | 'gitlab' = 'github') {
  const selectedRepo: FleetRepoRef = provider === 'gitlab' ? { ...repo, provider: 'gitlab', githubInstallationId: null } : repo;
  const repository = createMock<IFleetJobRepository>();
  const job = { id: 'job-1', projectId: 'project-1', repoId: selectedRepo.id, runnerId: 'runner-1', leaseEpoch: 7, command, state: FleetJobState.ASSIGNED } as FleetJobRecord;
  repository.lockById.mockResolvedValue(job);
  repository.recordRunnerSync.mockResolvedValue({ previousBootId: 'b1', enabled: true });
  repository.findPendingCommands.mockResolvedValue([]);
  repository.findRepo.mockResolvedValue(selectedRepo);
  const github = createMock<GitHubAppClient>();
  github.mintReviewToken.mockResolvedValue({ token: 'review-token', expiresAt: new Date('2030-01-01T00:00:00Z') });
  github.mintReadOnlyToken.mockResolvedValue({ token: 'read-token', expiresAt: new Date('2030-01-01T00:00:00Z') });
  github.isBranchProtected.mockResolvedValue(false);
  github.mintInstallationToken.mockResolvedValue({ token: 'write-token', expiresAt: new Date('2030-01-01T00:00:00Z') });
  const credentials = createMock<GitLabRepoCredentials>();
  credentials.resolve.mockImplementation(async (_repo, kind) => ({ token: kind === 'read' ? 'gitlab-read-token' : 'gitlab-write-token', target: { apiBase: 'https://gitlab.com/api/v4', projectId: 1 } }));
  credentials.call.mockImplementation(async (_repo, _kind, fn) => fn({ token: 'gitlab-write-token', target: { apiBase: 'https://gitlab.com/api/v4', projectId: 1 } }));
  const checker = createMock<GitLabAccessChecker>();
  checker.getBranchPushState.mockResolvedValue({ protected: true, canPush: false });
  const broker = new GitTokenBroker({ gitTokenReuseMarginSec: 30, gitlabTokenTtlSec: 300 } as never, github, credentials, checker);
  const txManager = createMock<ITransactionManager>({ run: async (fn) => fn() });
  const fence = createMock<FenceService>();
  fence.holds.mockReturnValue(true);
  const service = new SyncService(
    repository, createMock(), createMock<CommandAckProcessor>({ process: async () => ({ live: [] }) }), createMock(), createMock(), createMock(),
    { syncWaitMs: 0 }, broker, fence, createMock(), createMock(), txManager, createMock(),
    createMock<ChatThreadRepository>({ archivedThreadIds: async () => [] }),
    createMock<ProviderCredentialsService>(), createMock<FleetActivityService>(),
    createMock<ProjectMcpOAuthTokens>({ currentGrant: async () => ({ kind: 'not_oauth' }) }),
    createMock(), createMock(),
  );
  github.mintPushToken.mockResolvedValue({ token: 'push-value', expiresAt: new Date('2030-01-01T00:00:00Z') });
  const sync = (fresh = false, push = false) => service.sync('runner-1', { ...base, tokenRequests: [{ jobId: job.id, leaseEpoch: job.leaseEpoch, ...(fresh ? { fresh: true } : {}), ...(push ? { push: true as const } : {}) }] });
  return { sync, github, job, repo: selectedRepo, broker, credentials, checker };
}

describe('SyncService repo-less token purpose', () => {
  it('AC-1: mints a REVIEW token through the real broker', async () => {
    const h = harness(FleetJobKind.REVIEW);
    await h.sync();
    expect(h.github.mintReviewToken).toHaveBeenCalledExactlyOnceWith(42n, 'repo');
  });

  it('AC-2: never mints an installation write token for REVIEW', async () => {
    const h = harness(FleetJobKind.REVIEW);
    await h.sync();
    expect(h.github.mintInstallationToken).not.toHaveBeenCalled();
  });

  it('AC-3: returns the unprotected-default-branch token error for FIX', async () => {
    const h = harness(FleetJobKind.FIX);
    const response = await h.sync();
    expect(response.gitTokenErrors).toContainEqual({ jobId: 'job-1', reason: 'default_branch_unprotected' });
  });

  it('AC-4: returns no token when a FIX repo default branch is unprotected', async () => {
    const h = harness(FleetJobKind.FIX);
    expect((await h.sync()).gitTokens).toEqual([]);
  });

  it.each([
    [FleetJobKind.FIX, true, true, 'AC-10'],
    [FleetJobKind.REVIEW, true, true, 'AC-11'],
    [FleetJobKind.RUN, true, false, 'AC-12'],
    [FleetJobKind.FIX, false, false, 'AC-13'],
  ])('%s fresh=%s forwards only the authorized fresh flag (%s)', async (command, requestFresh, expectedFresh, _label) => {
    const h = harness(command);
    const mint = vi.spyOn(h.broker, 'mint').mockResolvedValue({ ok: false, error: { jobId: 'job-1', reason: 'provider_error' } });
    await h.sync(requestFresh);
    const request = mint.mock.calls[0]?.[0];
    expect(request).toEqual({ jobId: 'job-1', leaseEpoch: 7, repo: h.repo, ...(expectedFresh ? { fresh: true } : {}), ...(command === FleetJobKind.REVIEW ? { purpose: 'review' } : command === FleetJobKind.FIX ? { purpose: 'fix' } : {}) });
    expect(Object.prototype.hasOwnProperty.call(request, 'fresh')).toBe(expectedFresh);
  });

  it('AC-5: preserves the exact RUN broker request without a purpose key', async () => {
    const h = harness(FleetJobKind.RUN);
    const mint = vi.spyOn(GitTokenBroker.prototype, 'mint');
    try {
      await h.sync();
      const request = mint.mock.calls[0]?.[0];
      expect(request).toEqual({ jobId: 'job-1', leaseEpoch: 7, repo: h.repo });
      expect(Object.prototype.hasOwnProperty.call(request, 'purpose')).toBe(false);
    } finally {
      mint.mockRestore();
    }
  });

  /**
   * US-005: the AGENT job's default (repo-less) token request is answered by the broker's read purpose, which is
   * a GitHub read-only mint carrying no `repoId`. A RUN job keeps the purpose-less write mint.
   */
  it('US-005 AC-10: grants the read purpose for an ASSIGNED AGENT job default token request', async () => {
    const h = harness(FleetJobKind.AGENT);
    const mint = vi.spyOn(h.broker, 'mint');
    const response = await h.sync();
    expect(mint).toHaveBeenCalledTimes(1);
    expect(mint.mock.calls[0]?.[0]).toEqual({ jobId: 'job-1', leaseEpoch: 7, repo: h.repo, purpose: 'read' });
    // The real broker ran: read-only, no write token, and no repository attribution on the granted token.
    expect(h.github.mintReadOnlyToken).toHaveBeenCalledExactlyOnceWith(42n, 'repo');
    expect(h.github.mintInstallationToken).not.toHaveBeenCalled();
    expect(response.gitTokens).toEqual([expect.objectContaining({ jobId: 'job-1', token: 'read-token' })]);
    expect(Object.prototype.hasOwnProperty.call(response.gitTokens[0], 'repoId')).toBe(false);
  });

  it('US-002 AC-13: sync grants an ASSIGNED GitLab FIX write token after the default-branch gate', async () => {
    const h = harness(FleetJobKind.FIX, 'gitlab');
    const response = await h.sync();
    expect(response.gitTokens).toEqual([expect.objectContaining({ jobId: 'job-1', token: 'gitlab-write-token', username: 'oauth2' })]);
    expect(h.checker.getBranchPushState).toHaveBeenCalledWith(expect.objectContaining({ token: 'gitlab-write-token' }), 'main');
  });

  it('US-002 AC-14: sync grants an ASSIGNED GitLab AGENT read token only', async () => {
    const h = harness(FleetJobKind.AGENT, 'gitlab');
    const response = await h.sync();
    expect(response.gitTokens).toEqual([expect.objectContaining({ jobId: 'job-1', token: 'gitlab-read-token', username: 'oauth2' })]);
    expect(h.credentials.resolve).toHaveBeenCalledExactlyOnceWith(h.repo, 'read');
    expect(h.credentials.resolve).not.toHaveBeenCalledWith(h.repo, 'write');
  });

  it('US-005 AC-11: keeps the RUN default token request purpose-less', async () => {
    const h = harness(FleetJobKind.RUN);
    const mint = vi.spyOn(h.broker, 'mint');
    await h.sync();
    expect(mint).toHaveBeenCalledTimes(1);
    const request = mint.mock.calls[0]?.[0];
    expect(request).toEqual({ jobId: 'job-1', leaseEpoch: 7, repo: h.repo });
    expect(Object.prototype.hasOwnProperty.call(request, 'purpose')).toBe(false);
    expect(h.github.mintInstallationToken).toHaveBeenCalledExactlyOnceWith(42n, 'repo');
    expect(h.github.mintReadOnlyToken).not.toHaveBeenCalled();
  });
});

describe('SyncService PHASE token purpose (missions)', () => {
  it('mints a PHASE job token with read', async () => {
    const h = harness(FleetJobKind.PHASE);
    const mint = vi.spyOn(h.broker, 'mint');
    const response = await h.sync();
    expect(mint.mock.calls[0]?.[0]).toEqual({ jobId: 'job-1', leaseEpoch: 7, repo: h.repo, purpose: 'read' });
    expect(response.gitTokens).toEqual([expect.objectContaining({ token: 'read-token' })]);
    expect(h.github.mintInstallationToken).not.toHaveBeenCalled();
    expect(h.github.mintPushToken).not.toHaveBeenCalled();
  });

  it('mints with push when the request says push, even after a cached read', async () => {
    const h = harness(FleetJobKind.PHASE);
    await h.sync();
    const mint = vi.spyOn(h.broker, 'mint');
    const response = await h.sync(false, true);
    expect(mint.mock.calls[0]?.[0]).toEqual({ jobId: 'job-1', leaseEpoch: 7, repo: h.repo, purpose: 'push' });
    expect(response.gitTokens).toEqual([expect.objectContaining({ token: 'push-value' })]);
    expect((await h.sync()).gitTokens).toEqual([expect.objectContaining({ token: 'read-token' })]);
  });

  it('gives a PHASE job whose cancel was requested no push token, and still its read token', async () => {
    const h = harness(FleetJobKind.PHASE);
    Object.assign(h.job, { cancelRequestedAt: new Date() });
    const mint = vi.spyOn(h.broker, 'mint');
    const refused = await h.sync(false, true);
    expect(refused.gitTokens).toEqual([]);
    expect(refused.gitTokenErrors).toEqual([{ jobId: 'job-1', reason: 'job_cancelled' }]);
    expect(mint).not.toHaveBeenCalled();
    expect((await h.sync()).gitTokens).toEqual([expect.objectContaining({ token: 'read-token' })]);
  });

  it.each([FleetJobKind.RUN, FleetJobKind.FIX])('a cancel request does not withhold the token of a %s job', async (command) => {
    const h = harness(command);
    Object.assign(h.job, { cancelRequestedAt: new Date() });
    const mint = vi.spyOn(h.broker, 'mint').mockResolvedValue({ ok: false, error: { jobId: 'job-1', reason: 'provider_error' } });
    await h.sync(false, true);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it.each([FleetJobKind.AGENT, FleetJobKind.REVIEW, FleetJobKind.RUN, FleetJobKind.FIX, FleetJobKind.THREAD])(
    'push: true changes nothing for a %s job', async (command) => {
      const requests = [];
      for (const push of [false, true]) {
        const h = harness(command);
        const mint = vi.spyOn(h.broker, 'mint').mockResolvedValue({ ok: false, error: { jobId: 'job-1', reason: 'provider_error' } });
        await h.sync(false, push);
        requests.push(mint.mock.calls[0]?.[0]);
      }
      expect(requests[0]).toBeDefined();
      expect(requests[1]).toEqual(requests[0]);
    });
});
