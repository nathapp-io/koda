import { Logger } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { VcsManualSync } from './vcs-manual-sync.service';
import { VcsTargetDriftError } from './vcs-sync.service';
import type { ProjectsService } from '../projects/projects.service';
import type { VcsConnectionService } from './vcs-connection.service';
import type { VcsPrSyncService } from './vcs-pr-sync.service';
import type { VcsSyncService } from './vcs-sync.service';
import type { VcsConnectionDomain } from './domain/vcs.domain';
import { AfterCommitService } from '../permissions/after-commit.service';

const provider = vi.hoisted(() => ({ fetchIssues: vi.fn(), fetchIssue: vi.fn() }));

describe('VcsManualSync', () => {
  const issue = { number: 7, title: 'Issue seven', body: null, authorLogin: 'alice', url: 'https://github.com/acme/repo/issues/7', labels: [], createdAt: new Date() };
  let connection: VcsConnectionDomain;
  let sync: { syncIssues: ReturnType<typeof vi.fn>; syncIssue: ReturnType<typeof vi.fn>; fullSync: ReturnType<typeof vi.fn>; filterByAllowedAuthors: ReturnType<typeof vi.fn> };
  let service: VcsManualSync;
  const prSync = { syncPrStatus: vi.fn(), fetchPrStatuses: vi.fn(), applyPrStatuses: vi.fn(), startExtractions: vi.fn() };
  let connections: { getFullByProject: ReturnType<typeof vi.fn>; providerFor: ReturnType<typeof vi.fn> };
  let afterCommit: AfterCommitService;
  beforeEach(() => {
    vi.resetAllMocks();
    prSync.fetchPrStatuses.mockResolvedValue([]);
    prSync.applyPrStatuses.mockResolvedValue({ updated: 1, skipped: 0, extractions: [] });
    prSync.syncPrStatus.mockResolvedValue({ updated: 1, skipped: 0 });
    connection = { fleetRepoId: null, fleetRepo: null, id: 'c', projectId: 'p', provider: 'github', repoOwner: 'acme', repoName: 'repo', encryptedToken: 'enc', allowedAuthors: '[]', syncMode: 'off', pollingIntervalMs: 300000, webhookSecret: null, lastSyncedAt: null, isActive: true, createdAt: new Date(), updatedAt: new Date() };
    provider.fetchIssues.mockResolvedValue({ issues: [issue], cursor: null, capped: false });
    provider.fetchIssue.mockResolvedValue(issue);
    sync = { syncIssues: vi.fn().mockResolvedValue({ issuesSynced: 1, issuesSkipped: 0, createdTickets: [{ number: 3, title: issue.title }], errors: [] }), syncIssue: vi.fn().mockResolvedValue({ action: 'created', ticketNumber: 3 }), fullSync: vi.fn(), filterByAllowedAuthors: vi.fn((issues) => issues) };
    // US-004: the connection service is the resolver-backed facade the manual sync goes through.
    connections = { getFullByProject: vi.fn(async () => ({ ...connection })), providerFor: vi.fn(async () => provider) };
    afterCommit = new AfterCommitService();
    service = new VcsManualSync(
      { findBySlug: vi.fn().mockResolvedValue({ id: 'p', key: 'ALPHA' }) } as unknown as ProjectsService,
      connections as unknown as VcsConnectionService,
      sync as unknown as VcsSyncService,
      prSync as unknown as VcsPrSyncService,
      afterCommit,
    );
  });
  it('PR prepare fetches before strict apply and leaves extraction to afterCommit', async () => {
    const apply = await service.prepareSyncPr('alpha');
    expect(prSync.fetchPrStatuses).toHaveBeenCalledExactlyOnceWith({ id: 'p', key: 'ALPHA' }, connection);
    expect(prSync.applyPrStatuses).not.toHaveBeenCalled();
    const result = await apply();
    expect(connections.getFullByProject).toHaveBeenLastCalledWith('p', { lock: true });
    expect(prSync.applyPrStatuses).toHaveBeenCalledExactlyOnceWith({ id: 'p', key: 'ALPHA' }, connection, [], 'vcs.sync.pr', { isolate: false });
    expect(prSync.startExtractions).not.toHaveBeenCalled();
    await service.startPrExtractions(result);
    expect(prSync.startExtractions).toHaveBeenCalledExactlyOnceWith(result.extractions);
  });
  it('PR preparation refuses changed connection before strict apply', async () => {
    const apply = await service.prepareSyncPr('alpha');
    connection.repoName = 'changed';
    await expect(apply()).rejects.toThrow(ValidationAppException);
    expect(prSync.applyPrStatuses).not.toHaveBeenCalled();
  });
  it('immediate PR sync uses the best effort service without scheduling twice', async () => {
    expect(await service.syncPr('alpha')).toEqual({ updated: 1, skipped: 0, extractions: [] });
    expect(prSync.syncPrStatus).toHaveBeenCalledExactlyOnceWith({ id: 'p', key: 'ALPHA' }, connection, 'vcs.sync.pr');
    expect(prSync.startExtractions).not.toHaveBeenCalled();
  });
  it('a deleted connection is target drift during apply', async () => {
    const apply = await service.prepareSyncAll('alpha');
    connections.getFullByProject.mockRejectedValue(new NotFoundAppException({}, 'vcs'));
    await expect(apply()).rejects.toThrow(ValidationAppException);
    expect(sync.syncIssues).not.toHaveBeenCalled();
  });
  it('US-004: a credential the resolver refuses surfaces from preparation, before any fetch', async () => {
    // The manual sync holds no key of its own any more: a record the resolver cannot serve (a legacy PAT
    // with no deployment key, a repository without its credential) rejects from the facade it uses.
    connections.providerFor.mockRejectedValue(new ValidationAppException({}, 'vcs'));

    await expect(service.prepareSyncAll('alpha')).rejects.toThrow(ValidationAppException);
    expect(provider.fetchIssues).not.toHaveBeenCalled();
  });
  it('the approved full import fetches once before the closure and reports the fetch result', async () => {
    const apply = await service.prepareSyncAll('alpha');
    expect(connections.getFullByProject).toHaveBeenLastCalledWith('p');
    expect(provider.fetchIssues).toHaveBeenCalledOnce();
    expect(sync.syncIssues).not.toHaveBeenCalled();
    expect(await apply()).toEqual({ syncType: 'manual', issuesSynced: 0, issuesSkipped: 0, tickets: [], fetchedIssues: 1, capped: false });
    expect(connections.getFullByProject).toHaveBeenLastCalledWith('p', { lock: true });
    expect(provider.fetchIssues).toHaveBeenCalledOnce();
    expect(provider.fetchIssue).not.toHaveBeenCalled();
    expect(sync.syncIssues).toHaveBeenCalledWith({ id: 'p', key: 'ALPHA' }, [issue], expect.objectContaining({ id: 'c' }), 'vcs.sync.all', { isolate: true, revalidate: expect.any(Function) });
  });
  describe('approved full import of three eligible issues from a capped fetch', () => {
    const issues = [issue, { ...issue, number: 8 }, { ...issue, number: 9 }];
    beforeEach(() => {
      provider.fetchIssues.mockResolvedValue({ issues, cursor: null, capped: true });
      sync.filterByAllowedAuthors.mockReturnValue(issues);
    });
    const prepare = () => service.prepareSyncAll('alpha');

    it('AC-1: the closure resolves with the author-filtered issue count', async () => {
      const result = await (await prepare())();
      expect(result).toMatchObject({ fetchedIssues: 3 });
    });
    it('AC-2: the closure resolves with the capped fetch flag', async () => {
      const result = await (await prepare())();
      expect(result).toMatchObject({ capped: true });
    });
    it('AC-3: the closure resolves before the import reports any synced issue', async () => {
      const result = await (await prepare())();
      expect(result).toMatchObject({ issuesSynced: 0 });
    });
    it('AC-4: the import waits for the enclosing after-commit scope', async () => {
      const apply = await prepare();
      await afterCommit.scope(async () => {
        await apply();
        expect(sync.syncIssues).not.toHaveBeenCalled();
      });
    });
    it('AC-5: ending the scope imports the captured issues in one isolated pass', async () => {
      const apply = await prepare();
      await afterCommit.scope(() => apply());
      expect(sync.syncIssues).toHaveBeenCalledExactlyOnceWith(
        { id: 'p', key: 'ALPHA' }, issues, connection, 'vcs.sync.all', { isolate: true, revalidate: expect.any(Function) },
      );
    });
    it('AC-6: a failing deferred pass leaves the enclosing scope resolved', async () => {
      sync.syncIssues.mockRejectedValue(new Error('import blew up'));
      const apply = await prepare();
      await expect(afterCommit.scope(() => apply())).resolves.toMatchObject({ fetchedIssues: 3, capped: true });
    });
    it('AC-7: a failing deferred pass is logged as an error', async () => {
      const errorLog = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      errorLog.mockClear();
      sync.syncIssues.mockRejectedValue(new Error('import blew up'));
      const apply = await prepare();
      await afterCommit.scope(() => apply());
      expect(errorLog.mock.calls.map((call) => String(call[0]))).toContainEqual(
        expect.stringContaining('import blew up'),
      );
    });
    it('AC-7: a partially failed deferred pass logs the isolated issue failures', async () => {
      const errorLog = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      errorLog.mockClear();
      // `isolate` collects a failed issue write in the summary instead of rejecting the pass.
      sync.syncIssues.mockResolvedValue({
        issuesSynced: 1, issuesSkipped: 2, createdTickets: [],
        errors: ['Issue 8: write failed', 'Issue 9: write failed'],
      });
      const apply = await prepare();
      await afterCommit.scope(() => apply());
      expect(errorLog.mock.calls.map((call) => String(call[0]))).toContainEqual(
        expect.stringContaining('Issue 8: write failed'),
      );
    });
    it('AC-7: a clean deferred pass logs no import error', async () => {
      const errorLog = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      errorLog.mockClear();
      sync.syncIssues.mockResolvedValue({ issuesSynced: 3, issuesSkipped: 0, createdTickets: [], errors: [] });
      const apply = await prepare();
      await afterCommit.scope(() => apply());
      expect(errorLog.mock.calls.map((call) => String(call[0]))).not.toContainEqual(
        expect.stringContaining('VCS full import'),
      );
    });
    /**
     * Review-1119 US-006 (B1): `logImportFailures` truncates to ten entries, so a drift refused after ten
     * ordinary failures used to be reported only as "and 1 more", its reason gone. It gets its own line.
     */
    it('B1: logs the drift that stopped the pass apart from the bounded summary of ten failures', async () => {
      const errorLog = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      errorLog.mockClear();
      const drift = 'VCS connection or allowed authors changed after approval';
      const failures = Array.from({ length: 10 }, (_, index) => `Issue ${index + 1}: write failed`);
      sync.syncIssues.mockResolvedValue({
        issuesSynced: 0, issuesSkipped: 10, createdTickets: [], errors: failures, stopped: drift,
      });

      const apply = await prepare();
      await afterCommit.scope(() => apply());

      const messages = errorLog.mock.calls.map((call) => String(call[0]));
      // The refusal is printed with its reason, on a line of its own...
      expect(messages).toContainEqual(expect.stringContaining(`stopped: ${drift}`));
      // ...and the per-issue summary stays the ten failures it can show, with nothing cut off.
      expect(messages).toContainEqual(expect.stringContaining('failed 10 issue(s)'));
      expect(messages).not.toContainEqual(expect.stringContaining('more'));
      expect(messages.filter((message) => message.includes(drift))).toHaveLength(1);
    });
    it('AC-8: with no enclosing scope the closure imports before it resolves', async () => {
      let imported = false;
      sync.syncIssues.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        imported = true;
        return { issuesSynced: 3, issuesSkipped: 0, createdTickets: [], errors: [] };
      });
      const result = await (await prepare())();
      expect(imported).toBe(true);
      expect(sync.syncIssues).toHaveBeenCalledExactlyOnceWith(
        { id: 'p', key: 'ALPHA' }, issues, connection, 'vcs.sync.all', { isolate: true, revalidate: expect.any(Function) },
      );
      expect(result).toMatchObject({ issuesSynced: 0, fetchedIssues: 3 });
    });
    /**
     * Review-1119 US-006 (B1): the closure's own target check runs inside the approval transaction and its
     * lock dies with it, so the pass it queues hands `syncIssues` a revalidation that reads the connection
     * again under a lock — inside each issue write's transaction.
     */
    it('B1: the deferred import revalidates the captured connection and author filter under a lock', async () => {
      const apply = await prepare();
      await afterCommit.scope(() => apply());

      const options = sync.syncIssues.mock.calls[0]?.[4] as { isolate: boolean; revalidate: () => Promise<void> };
      expect(options.isolate).toBe(true);

      // The captured target still matches: the revalidation passes through the locking read.
      await expect(options.revalidate()).resolves.toBeUndefined();
      expect(connections.getFullByProject).toHaveBeenLastCalledWith('p', { lock: true });

      // A repository change and a tightened author filter commit after the approval: the write is refused.
      connections.getFullByProject.mockResolvedValue({ ...connection, repoName: 'changed', allowedAuthors: '["bob"]' });
      await expect(options.revalidate()).rejects.toBeInstanceOf(VcsTargetDriftError);
    });
  });
  it('AC-9: the immediate full sync keeps the fullSync synced count', async () => {
    sync.fullSync.mockResolvedValue({ issuesSynced: 2, issuesSkipped: 1, createdTickets: [], errors: [] });
    expect((await service.syncAll('alpha')).issuesSynced).toBe(2);
  });
  it('AC-10: the immediate full sync keeps the fullSync skipped count', async () => {
    sync.fullSync.mockResolvedValue({ issuesSynced: 2, issuesSkipped: 1, createdTickets: [], errors: [] });
    expect((await service.syncAll('alpha')).issuesSkipped).toBe(1);
  });
  it.each(['repoName', 'allowedAuthors'] as const)('rejects full-sync drift in %s before any writes', async (field) => {
    const apply = await service.prepareSyncAll('alpha');
    connection[field] = 'changed';
    await expect(apply()).rejects.toMatchObject({ prefix: 'vcs' });
    expect(sync.syncIssues).not.toHaveBeenCalled();
  });
  it('single sync parses the number and retains ticket refs and duplicate 409', async () => {
    expect(await service.syncIssue('alpha', '7')).toMatchObject({ issuesSynced: 1, tickets: [{ ref: 'ALPHA-3', title: issue.title }] });
    expect(provider.fetchIssue).toHaveBeenCalledWith(7);
    sync.syncIssue.mockResolvedValue({ action: 'skipped' });
    await expect(service.syncIssue('alpha', '7')).rejects.toMatchObject({ status: 409 });
  });
  it('immediate full sync keeps the fullSync best-effort path and project-key refs', async () => {
    sync.fullSync.mockResolvedValue({ issuesSynced: 1, issuesSkipped: 1, createdTickets: [{ number: 4, title: 'Four' }], errors: ['Issue 9: failed'] });
    expect(await service.syncAll('alpha')).toEqual({ syncType: 'manual', issuesSynced: 1, issuesSkipped: 1, tickets: [{ ref: 'ALPHA-4', title: 'Four' }] });
    expect(sync.fullSync).toHaveBeenCalledWith({ id: 'p', key: 'ALPHA' }, connection);
    expect(provider.fetchIssues).not.toHaveBeenCalled();
  });
  it('Review f-ee6758e4: an immediate full sync surfaces a failed fetch instead of an empty import', async () => {
    sync.fullSync.mockRejectedValue(new Error('Invalid next page in the Link header'));
    await expect(service.syncAll('alpha')).rejects.toThrow('Invalid next page in the Link header');
    expect(sync.fullSync).toHaveBeenCalledWith({ id: 'p', key: 'ALPHA' }, connection);
  });
  it('single prepare applies without fetching twice and ignores authors drift', async () => {
    const apply = await service.prepareSyncIssue('alpha', '7');
    connection.allowedAuthors = '["bob"]';
    expect(await apply()).toMatchObject({ issuesSynced: 1 });
    expect(connections.getFullByProject).toHaveBeenLastCalledWith('p', { lock: true });
    expect(provider.fetchIssue).toHaveBeenCalledOnce();
    expect(sync.filterByAllowedAuthors).not.toHaveBeenCalled();
  });
  it('single prepare checks target drift without another fetch', async () => {
    const apply = await service.prepareSyncIssue('alpha', '7');
    connection.repoName = 'changed';
    await expect(apply()).rejects.toMatchObject({ prefix: 'vcs' });
    expect(sync.syncIssue).not.toHaveBeenCalled();
    expect(provider.fetchIssue).toHaveBeenCalledOnce();
  });
});
