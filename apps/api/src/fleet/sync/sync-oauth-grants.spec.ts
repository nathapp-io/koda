import { createMock } from '@golevelup/ts-vitest';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import { FleetJobKind, FleetJobState } from '../../common/enums';
import type { ProjectMcpOAuthTokens } from '../../projects/mcp/oauth/project-mcp-oauth-tokens';
import { MCP_OAUTH_PREPASS_BUDGET_MS, MCP_OAUTH_REQUEST_DEADLINE_MS } from '../../projects/mcp/oauth/mcp-oauth.constants';
import type { FleetActivityService } from '../activity/fleet-activity.service';
import type { ProviderKeyRequest } from '../common/protocol';
import type { FleetJobRecord, IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import type { ProviderCredential } from '../provider-credentials/provider-credential.domain';
import type { ProviderCredentialsService } from '../provider-credentials/provider-credentials.service';
import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import { FenceService } from './fence.service';
import type { CommandAckProcessor } from './command-ack.processor';
import { PROVIDER_KEY_LEASE_MS, SyncService } from './sync.service';

const now = new Date('2026-12-09T12:00:00.000Z');
const request = (over: Partial<ProviderKeyRequest> = {}): ProviderKeyRequest => ({
  jobId: 'j1', leaseEpoch: 3, providerId: 'mcp-docs', ...over,
});
const token = (expiresAt: Date | null = new Date(now.getTime() + 30 * 60_000)) => ({
  kind: 'token' as const, key: 'at-1', expiresAt, fingerprint: 'f1',
});

function harness() {
  const job = {
    id: 'j1', projectId: 'p1', repoId: 'r1', runnerId: 'runner1', leaseEpoch: 3,
    command: FleetJobKind.RUN, state: FleetJobState.RUNNING,
  } as FleetJobRecord;
  const repo = createMock<IFleetJobRepository>();
  repo.findById.mockResolvedValue(job);
  repo.lockById.mockResolvedValue(job);
  repo.recordRunnerSync.mockResolvedValue({ previousBootId: 'b1', enabled: true });
  repo.findPendingCommands.mockResolvedValue([]);
  repo.findPendingCommand.mockResolvedValue(null);
  repo.findThreadCredentialScope.mockResolvedValue({ projectId: 'p1', repoId: null });
  const credentials = createMock<ProviderCredentialsService>();
  credentials.isEnabled.mockReturnValue(true);
  credentials.resolve.mockResolvedValue({
    id: 'c1', providerId: 'mcp-docs', scope: 'PROJECT', name: 'docs', fingerprint: 'vault-fp',
  } as ProviderCredential);
  credentials.issueKey.mockReturnValue('vault-key');
  const oauth = createMock<ProjectMcpOAuthTokens>();
  oauth.ensureFresh.mockResolvedValue(undefined);
  oauth.currentGrant.mockResolvedValue(token());
  const activity = createMock<FleetActivityService>();
  let inTransaction = false;
  const tx = createMock<ITransactionManager>({
    run: async (fn) => {
      inTransaction = true;
      try { return await fn(); } finally { inTransaction = false; }
    },
    isInTransaction: () => inTransaction,
  });
  const fence = new FenceService(repo, activity);
  const service = new SyncService(
    repo, createMock(), createMock<CommandAckProcessor>({ process: async () => ({ live: [] }) }),
    createMock(), createMock(), createMock(), { syncWaitMs: 5_000 }, createMock(), fence,
    createMock(), createMock(), tx, createMock(),
    createMock<ChatThreadRepository>({ archivedThreadIds: async () => [] }), credentials, activity, oauth,
    createMock(), createMock(),
  );
  const sync = (requests: ProviderKeyRequest[] = [request()]) => service.sync('runner1', {
    protocolVersion: 4, bootId: 'b1', daemonVersion: '1', freeSlots: 0,
    jobs: [], commandAcks: [], tokenRequests: [], providerRequests: requests,
  });
  return { job, repo, credentials, oauth, activity, tx, sync };
}

describe('sync OAuth grants', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
  afterEach(() => { vi.useRealTimers(); });

  it('AC-1: grants the stored OAuth token with the ordinary lease and no vault issue activity', async () => {
    const h = harness();
    const response = await h.sync();
    expect(response.providerKeys).toEqual([{
      jobId: 'j1', providerId: 'mcp-docs', key: 'at-1',
      expiresAt: new Date(now.getTime() + PROVIDER_KEY_LEASE_MS).toISOString(),
      account: 'koda:oauth:docs', fingerprint: 'f1',
    }]);
    expect(response.providerKeyErrors).toEqual([]);
    expect(h.oauth.currentGrant).toHaveBeenCalledExactlyOnceWith('p1', 'docs', now);
    expect(h.credentials.resolve).not.toHaveBeenCalled();
    expect(h.credentials.issueKey).not.toHaveBeenCalled();
    expect(h.credentials.recordIssue).not.toHaveBeenCalled();
    expect(h.activity.record).not.toHaveBeenCalled();
  });

  it('AC-2: subtracts the grant margin from a five-minute token', async () => {
    const h = harness();
    h.oauth.currentGrant.mockResolvedValue(token(new Date(now.getTime() + 5 * 60_000)));
    expect((await h.sync()).providerKeys[0].expiresAt).toBe(new Date(now.getTime() + 4 * 60_000).toISOString());
  });

  it('AC-3: uses the ordinary lease for an unknown token expiry', async () => {
    const h = harness();
    h.oauth.currentGrant.mockResolvedValue(token(null));
    const grant = (await h.sync()).providerKeys[0];
    expect(grant.expiresAt).toBe(new Date(now.getTime() + PROVIDER_KEY_LEASE_MS).toISOString());
    expect(grant.key).toBe('at-1');
  });

  it('AC-4: refreshes once with the job project, server and refused fingerprint', async () => {
    const h = harness();
    await h.sync([request({ refusedFingerprint: '0123456789ab' })]);
    expect(h.oauth.ensureFresh).toHaveBeenCalledExactlyOnceWith('p1', 'docs', '0123456789ab');
  });

  it('AC-5: refreshes outside and before the provider grant transaction, then reads under the job lock', async () => {
    const h = harness();
    h.oauth.ensureFresh.mockImplementation(async () => { expect(h.tx.isInTransaction()).toBe(false); });
    h.oauth.currentGrant.mockImplementation(async () => {
      expect(h.tx.isInTransaction()).toBe(true);
      expect(h.repo.lockById).toHaveBeenCalledWith('j1');
      return token();
    });
    await h.sync();
    expect(h.oauth.ensureFresh).toHaveBeenCalledOnce();
    // grantTokens has an unrelated earlier transaction; the provider grant is the second run.
    expect(h.oauth.ensureFresh.mock.invocationCallOrder[0]).toBeLessThan(h.tx.run.mock.invocationCallOrder[1]);
    expect(h.repo.findById.mock.invocationCallOrder[0]).toBeLessThan(h.oauth.ensureFresh.mock.invocationCallOrder[0]);
    expect(h.oauth.currentGrant).toHaveBeenCalledOnce();
  });

  it('AC-6: maps sign_in_required without falling through to the vault', async () => {
    const h = harness();
    h.oauth.currentGrant.mockResolvedValue({ kind: 'sign_in_required' });
    const response = await h.sync();
    expect(response.providerKeys).toEqual([]);
    expect(response.providerKeyErrors).toEqual([{ jobId: 'j1', providerId: 'mcp-docs', reason: 'sign_in_required' }]);
    expect(h.credentials.resolve).not.toHaveBeenCalled();
  });

  it('AC-7: maps none without falling through to the vault', async () => {
    const h = harness();
    h.oauth.currentGrant.mockResolvedValue({ kind: 'none' });
    const response = await h.sync();
    expect(response.providerKeys).toEqual([]);
    expect(response.providerKeyErrors).toEqual([{ jobId: 'j1', providerId: 'mcp-docs', reason: 'none' }]);
    expect(h.credentials.resolve).not.toHaveBeenCalled();
  });

  it('AC-8: falls through from not_oauth to the unchanged vault issue path', async () => {
    const h = harness();
    h.oauth.currentGrant.mockResolvedValue({ kind: 'not_oauth' });
    h.credentials.recordIssue.mockResolvedValue(true);
    expect((await h.sync()).providerKeys).toEqual([{
      jobId: 'j1', providerId: 'mcp-docs', key: 'vault-key',
      expiresAt: new Date(now.getTime() + PROVIDER_KEY_LEASE_MS).toISOString(),
      account: 'koda:project:docs', fingerprint: 'vault-fp',
    }]);
    expect(h.oauth.currentGrant).toHaveBeenCalledExactlyOnceWith('p1', 'docs', now);
    expect(h.credentials.resolve).toHaveBeenCalledExactlyOnceWith({ projectId: 'p1', repoId: 'r1', providerId: 'mcp-docs' });
    expect(h.credentials.recordIssue).toHaveBeenCalledOnce();
    expect(h.activity.record).toHaveBeenCalledOnce();
  });

  it('AC-9: skips both OAuth seams for openrouter but uses them for MCP', async () => {
    const h = harness();
    await h.sync([request({ providerId: 'openrouter' })]);
    expect(h.oauth.ensureFresh).not.toHaveBeenCalled();
    expect(h.oauth.currentGrant).not.toHaveBeenCalled();
    await h.sync();
    expect(h.oauth.ensureFresh).toHaveBeenCalledOnce();
    expect(h.oauth.currentGrant).toHaveBeenCalledOnce();
  });

  it('AC-10: skips refresh on a stale fence and preserves ABANDON', async () => {
    const h = harness();
    const response = await h.sync([request({ leaseEpoch: 2 })]);
    expect(h.oauth.ensureFresh).not.toHaveBeenCalled();
    expect(h.oauth.currentGrant).not.toHaveBeenCalled();
    expect(response.providerKeys).toEqual([]);
    expect(h.repo.createCommand).toHaveBeenCalledWith(expect.objectContaining({ type: 'ABANDON', leaseEpoch: 2 }));
    await h.sync();
    expect(h.oauth.ensureFresh).toHaveBeenCalledOnce();
  });

  it('AC-11: skips refresh on a non-held state', async () => {
    const h = harness();
    h.job.state = FleetJobState.COMPLETED;
    expect((await h.sync()).providerKeyErrors).toEqual([{ jobId: 'j1', providerId: 'mcp-docs', reason: 'job_not_active' }]);
    expect(h.oauth.ensureFresh).not.toHaveBeenCalled();
    h.job.state = FleetJobState.RUNNING;
    await h.sync();
    expect(h.oauth.ensureFresh).toHaveBeenCalledOnce();
  });

  it('AC-12: skips refresh while the vault is off', async () => {
    const h = harness();
    h.credentials.isEnabled.mockReturnValue(false);
    await h.sync();
    expect(h.oauth.ensureFresh).not.toHaveBeenCalled();
    h.credentials.isEnabled.mockReturnValue(true);
    await h.sync();
    expect(h.oauth.ensureFresh).toHaveBeenCalledOnce();
  });

  it('AC-13: answers vault_off instead of an OAuth token', async () => {
    const h = harness();
    // Positive control proves this is the OAuth grant path, not merely the old vault refusal.
    expect((await h.sync()).providerKeys[0].key).toBe('at-1');
    h.oauth.currentGrant.mockClear();
    h.credentials.isEnabled.mockReturnValue(false);
    const response = await h.sync();
    expect(response.providerKeys).toEqual([]);
    expect(response.providerKeyErrors).toEqual([{ jobId: 'j1', providerId: 'mcp-docs', reason: 'vault_off' }]);
    expect(h.oauth.currentGrant).not.toHaveBeenCalled();
  });

  it('AC-14: stops waiting at the budget and answers from storage while refresh continues', async () => {
    const h = harness();
    let finish!: () => void;
    let refreshed = false;
    h.oauth.ensureFresh.mockImplementation(() => new Promise<void>((resolve) => {
      finish = () => { refreshed = true; resolve(); };
    }));
    let settled = false;
    const pending = h.sync().then((response) => { settled = true; return response; });
    await vi.advanceTimersByTimeAsync(MCP_OAUTH_PREPASS_BUDGET_MS - 1);
    expect(h.oauth.ensureFresh).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    expect(h.oauth.currentGrant).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect((await pending).providerKeys[0].key).toBe('at-1');
    expect(refreshed).toBe(false);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(refreshed).toBe(true);
    expect(h.oauth.currentGrant).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('AC-15: answers none before currentGrant for a THREAD with no credential scope', async () => {
    const h = harness();
    h.job.command = FleetJobKind.THREAD;
    h.repo.findThreadCredentialScope.mockResolvedValue(null);
    const response = await h.sync();
    expect(h.oauth.currentGrant).not.toHaveBeenCalled();
    expect(h.credentials.resolve).not.toHaveBeenCalled();
    expect(response.providerKeyErrors).toEqual([{ jobId: 'j1', providerId: 'mcp-docs', reason: 'none' }]);
    h.repo.findThreadCredentialScope.mockResolvedValue({ projectId: 'thread-project', repoId: null });
    await h.sync();
    expect(h.oauth.currentGrant).toHaveBeenCalledExactlyOnceWith('thread-project', 'docs', now);
  });

  it('runs distinct project/server/fingerprint entries concurrently and waits for all before the budget', async () => {
    const h = harness();
    h.repo.findById.mockImplementation(async (id) => ({ ...h.job, id, projectId: id === 'j3' ? 'p2' : 'p1' }));
    h.repo.lockById.mockImplementation(async (id) => ({ ...h.job, id, projectId: id === 'j3' ? 'p2' : 'p1' }));
    h.oauth.ensureFresh.mockImplementation(async (_project, server, fingerprint) => {
      await new Promise((resolve) => setTimeout(resolve, server === 'docs' && !fingerprint ? 100 : 200));
    });
    let settled = false;
    const pending = h.sync([
      request({ jobId: 'j3' }), request({ jobId: 'j2' }), request(), request(),
      request({ providerId: 'mcp-other' }), request({ refusedFingerprint: '0123456789ab' }),
    ]).then((response) => { settled = true; return response; });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.oauth.ensureFresh.mock.calls).toEqual([
      ['p2', 'docs', undefined], ['p1', 'docs', undefined], ['p1', 'other', undefined], ['p1', 'docs', '0123456789ab'],
    ]);
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(true);
    expect((await pending).providerKeys).toHaveLength(6);
    expect(h.repo.lockById.mock.calls.map(([id]) => id)).toEqual(['j1', 'j2', 'j3']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('continues at the refresh own deadline when it finishes before the budget', async () => {
    const h = harness();
    h.oauth.ensureFresh.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, MCP_OAUTH_REQUEST_DEADLINE_MS));
    });
    h.oauth.currentGrant.mockResolvedValue({ kind: 'none' });
    let settled = false;
    const pending = h.sync().then((response) => { settled = true; return response; });
    await vi.advanceTimersByTimeAsync(MCP_OAUTH_REQUEST_DEADLINE_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect((await pending).providerKeyErrors[0].reason).toBe('none');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('skips missing jobs and disabled runners in the pre-pass', async () => {
    const h = harness();
    h.repo.findById.mockResolvedValue(null);
    h.repo.lockById.mockResolvedValue(null);
    expect((await h.sync()).unknownJobIds).toEqual(['j1']);
    expect(h.oauth.ensureFresh).not.toHaveBeenCalled();
    h.repo.findById.mockResolvedValue(h.job);
    h.repo.lockById.mockResolvedValue(h.job);
    h.repo.recordRunnerSync.mockResolvedValue({ previousBootId: 'b1', enabled: false });
    expect((await h.sync()).providerKeyErrors[0].reason).toBe('job_not_active');
    expect(h.oauth.ensureFresh).not.toHaveBeenCalled();
    h.repo.recordRunnerSync.mockResolvedValue({ previousBootId: 'b1', enabled: true });
    await h.sync();
    expect(h.oauth.ensureFresh).toHaveBeenCalledOnce();
  });

  it('rechecks the fence, state and vault under lock after refresh', async () => {
    for (const change of ['fence', 'state', 'vault'] as const) {
      const h = harness();
      h.oauth.ensureFresh.mockImplementation(async () => {
        if (change === 'fence') h.repo.lockById.mockResolvedValue({ ...h.job, leaseEpoch: 4 });
        if (change === 'state') h.repo.lockById.mockResolvedValue({ ...h.job, state: FleetJobState.COMPLETED });
        if (change === 'vault') h.credentials.isEnabled.mockReturnValue(false);
      });
      const response = await h.sync();
      expect(h.oauth.ensureFresh).toHaveBeenCalledOnce();
      expect(h.oauth.currentGrant).not.toHaveBeenCalled();
      expect(response.providerKeys).toEqual([]);
      if (change === 'fence') expect(h.repo.createCommand).toHaveBeenCalledWith(expect.objectContaining({ type: 'ABANDON' }));
      else expect(response.providerKeyErrors[0].reason).toBe(change === 'state' ? 'job_not_active' : 'vault_off');
    }
  });
});
