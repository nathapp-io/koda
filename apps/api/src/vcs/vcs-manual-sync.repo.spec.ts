import { Logger } from '@nestjs/common';
import type { Mock } from 'vitest';
import { AfterCommitService } from '../permissions/after-commit.service';
import type { ProjectsService } from '../projects/projects.service';
import type { AuditRecorder } from '../audit/audit-recorder.service';
import type { IVcsConfig } from '../config/vcs.config';
import type { GitHubAppClient } from '../fleet/git-broker/github-app-client';
import type { GitLabRepoCredentials } from '../fleet/git-broker/gitlab-repo-credentials';
import type { VcsBoundRepoDomain, VcsConnectionDomain } from './domain/vcs.domain';
import type { IVcsRepository } from './domain/vcs.repository';
import { GitHubProvider } from './providers/github.provider';
import type { VcsIssue } from './types';
import { VcsConnectionService } from './vcs-connection.service';
import { VcsCredentialResolver } from './vcs-credential.resolver';
import { VcsManualSync } from './vcs-manual-sync.service';
import type { VcsPollingService } from './vcs-polling.service';
import type { VcsPrSyncService } from './vcs-pr-sync.service';
import type { IVcsProvider } from './vcs-provider';
import { VcsSyncService, VcsTargetDriftError } from './vcs-sync.service';

/**
 * US-008 (repo issue import): Sync now for one repository's import.
 *
 * A repo-bound record is synced exactly as the project's legacy record is — through the resolver for its
 * credential and through `VcsSyncService` for its writes — but its target is the record pinned to
 * `repoId`, read through `VcsConnectionService.getRepoRecord`. These specs drive the real manual sync over
 * a real connection service and a real sync service, stubbing only the forge (the resolver's provider) and
 * the repository, so what they pin is the call the manual sync makes and the record it makes it with.
 */
const PROJECT = { id: 'p-1', key: 'ALPHA', slug: 'alpha' };
const REPO_ID = 'repo-1';
const OTHER_REPO_ID = 'repo-2';
const CONNECTION_ID = 'conn-1';
const INTERVAL = 60000;

const vcsConfig = (over: Partial<IVcsConfig> = {}): IVcsConfig => ({
  encryptionKey: 'ab'.repeat(32),
  defaultPollingIntervalMs: INTERVAL,
  githubApiUrl: 'https://api.github.com',
  gitlabApiUrl: 'https://gitlab.com/api/v4',
  ...over,
});

const boundRepo = (over: Partial<VcsBoundRepoDomain> = {}): VcsBoundRepoDomain => ({
  id: REPO_ID, provider: 'github', owner: 'acme', name: 'app', host: 'https://github.com',
  githubInstallationId: 42n, ...over,
});

/** A repo-bound record: `fleetRepoId` set, so the resolver needs no encryption key for it. */
const record = (over: Partial<VcsConnectionDomain> = {}): VcsConnectionDomain => ({
  id: CONNECTION_ID,
  projectId: PROJECT.id,
  provider: 'github',
  repoOwner: 'acme',
  repoName: 'app',
  encryptedToken: null,
  fleetRepoId: REPO_ID,
  fleetRepo: boundRepo(),
  syncMode: 'polling',
  allowedAuthors: '[]',
  pollingIntervalMs: INTERVAL,
  webhookSecret: null,
  isActive: true,
  lastSyncedAt: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  ...over,
});

/** The project's legacy record: no repository bound to it. */
const legacyRecord = (over: Partial<VcsConnectionDomain> = {}): VcsConnectionDomain => record({
  id: 'legacy-conn', fleetRepoId: null, fleetRepo: null, encryptedToken: 'sealed-pat', repoName: 'legacy', ...over,
});

const issue = (number: number, authorLogin = 'alice'): VcsIssue => ({
  number,
  title: `Issue ${number}`,
  body: null,
  authorLogin,
  url: `https://github.com/acme/app/issues/${number}`,
  labels: [],
  createdAt: new Date('2026-01-02T00:00:00Z'),
});

const auditStub = (): AuditRecorder =>
  ({ record: vi.fn(async () => undefined), audited: vi.fn(async (fn: () => Promise<unknown>) => fn()) }) as unknown as AuditRecorder;

/** The repository writes the manual sync and the sync pass make, over answers each case sets. */
function repoMock() {
  return {
    findVcsConnectionByRepoId: vi.fn(async (): Promise<VcsConnectionDomain | null> => null),
    findVcsConnectionByProjectId: vi.fn(async (): Promise<VcsConnectionDomain | null> => null),
    findVcsConnectionsByProjectId: vi.fn(async (): Promise<VcsConnectionDomain[]> => []),
    findExistingTicketByExternalId: vi.fn(async (): Promise<{ id: string; number: number; externalVcsId: string | null; externalVcsRepo: string | null } | null> => null),
    // The repository runs `beforeInsert` inside each write's transaction, then inserts (or answers null
    // when another import of the same issue won the race).
    createTicketFromIssue: vi.fn(async (
      _project: unknown,
      _issue: unknown,
      _externalVcsId: string,
      _externalVcsRepo: string | null,
      _onCreated?: unknown,
      beforeInsert?: () => Promise<void>,
    ): Promise<{ id: string; number: number; title: string } | null> => {
      await beforeInsert?.();
      return null;
    }),
    createVcsSyncLog: vi.fn(async (log: unknown) => log),
    updateVcsConnectionLastSynced: vi.fn(async () => undefined),
  };
}

type RepoMock = ReturnType<typeof repoMock>;

interface Harness {
  manualSync: VcsManualSync;
  repo: RepoMock;
  credentials: VcsCredentialResolver;
  /** The resolver's call the specs assert on: `VcsCredentialResolver.providerFor`. */
  providerFor: Mock;
  /** The forge's issue fetch, stubbed: no spec reaches a provider over HTTP. */
  fetchIssues: Mock;
  sync: VcsSyncService;
  /** A passthrough spy on the pass the manual sync hands its issues to. */
  syncIssues: Mock;
  /** The record the repository answers for `repoId`, which a case may replace mid-pass. */
  answer: (value: VcsConnectionDomain | null) => void;
}

/**
 * The wiring under test: a real `VcsCredentialResolver` (so `providerFor` is genuinely reached and a
 * keyless deployment is genuinely keyless), a real `VcsConnectionService` and a real `VcsSyncService`.
 * Only the forge and the repository are stubbed.
 */
function harness(over: { keyless?: boolean } = {}): Harness {
  const repo = repoMock();
  const config = vcsConfig(over.keyless === true ? { encryptionKey: undefined } : {});
  const credentials = new VcsCredentialResolver(
    {
      mintIssueReadToken: vi.fn(async () => ({ token: 'ghs-read', expiresAt: new Date() })),
      mintInstallationToken: vi.fn(async () => ({ token: 'ghs-write', expiresAt: new Date() })),
    } as unknown as GitHubAppClient,
    { resolve: vi.fn() } as unknown as GitLabRepoCredentials,
    config,
  );
  const providerFor = vi.spyOn(credentials, 'providerFor');
  const fetchIssues = vi.spyOn(GitHubProvider.prototype, 'fetchIssues')
    .mockResolvedValue({ issues: [], cursor: null, capped: false });
  const connections = new VcsConnectionService(
    repo as unknown as IVcsRepository,
    { refreshConnectionSchedule: vi.fn(), unschedulePolling: vi.fn() } as unknown as VcsPollingService,
    auditStub(),
    credentials,
  );
  const sync = new VcsSyncService(repo as unknown as IVcsRepository, auditStub(), credentials);
  const syncIssues = vi.spyOn(sync, 'syncIssues');
  const manualSync = new VcsManualSync(
    { findBySlug: vi.fn(async () => PROJECT) } as unknown as ProjectsService,
    connections,
    sync,
    { syncPrStatus: vi.fn(), fetchPrStatuses: vi.fn(), applyPrStatuses: vi.fn(), startExtractions: vi.fn() } as unknown as VcsPrSyncService,
    new AfterCommitService(),
  );
  return {
    manualSync,
    repo,
    credentials,
    providerFor,
    fetchIssues,
    sync,
    syncIssues,
    answer: (value) => repo.findVcsConnectionByRepoId.mockResolvedValue(value),
  };
}

describe('VcsManualSync — a repo-bound import', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

  it('AC-3: syncAllForRepo asks the resolver for a read provider with the repo-bound record of repoId', async () => {
    const w = harness();
    const bound = record();
    w.answer(bound);
    w.repo.findExistingTicketByExternalId.mockResolvedValue(null);

    await w.manualSync.syncAllForRepo(PROJECT.slug, REPO_ID, CONNECTION_ID);

    expect(w.providerFor).toHaveBeenCalledTimes(1);
    expect(w.providerFor).toHaveBeenCalledWith(bound, 'read');
  });

  it('AC-3: syncAllForRepo reads the record pinned to repoId and connectionId, never the project\'s other records', async () => {
    const w = harness();
    const bound = record();
    w.answer(bound);

    await w.manualSync.syncAllForRepo(PROJECT.slug, REPO_ID, CONNECTION_ID);

    expect(w.repo.findVcsConnectionByRepoId).toHaveBeenCalledWith(REPO_ID);
    expect(w.repo.findVcsConnectionByProjectId).not.toHaveBeenCalled();
  });

  it('AC-3: syncAllForRepo imports the fetched issues and records the pass on the record', async () => {
    const w = harness();
    w.answer(record());
    const cursor = new Date('2026-01-02T00:00:00Z');
    w.fetchIssues.mockResolvedValue({ issues: [issue(5)], cursor, capped: false });
    w.repo.findExistingTicketByExternalId.mockResolvedValue(null);
    w.repo.createTicketFromIssue.mockResolvedValue({ id: 't-1', number: 7, title: 'Issue 5' });

    const result = await w.manualSync.syncAllForRepo(PROJECT.slug, REPO_ID, CONNECTION_ID);

    expect(result).toMatchObject({ syncType: 'manual', issuesSynced: 1, tickets: [{ ref: 'ALPHA-7' }] });
    expect(w.repo.createVcsSyncLog).toHaveBeenCalledWith(expect.objectContaining({
      vcsConnectionId: CONNECTION_ID, syncType: 'manual', issuesSynced: 1,
    }));
    // B2: the polling cursor moves to the newest issue update the fetch saw, never to "now".
    expect(w.repo.updateVcsConnectionLastSynced).toHaveBeenCalledExactlyOnceWith(CONNECTION_ID, cursor);
  });

  /**
   * B2 (branch fix): `lastSyncedAt` is the polling cursor — the next poll fetches the issues updated since
   * it. A manual sync that wrote its completion time there moved that cursor past every issue older than
   * the click, so a capped fetch or a failed issue write skipped them for good.
   */
  it('B2: a capped fetch records the pass but leaves the polling cursor where it was', async () => {
    const w = harness();
    w.answer(record({ lastSyncedAt: new Date('2020-05-05T00:00:00Z') }));
    w.fetchIssues.mockResolvedValue({ issues: [issue(5)], cursor: new Date('2026-01-02T00:00:00Z'), capped: true });
    w.repo.createTicketFromIssue.mockResolvedValue({ id: 't-1', number: 7, title: 'Issue 5' });

    await w.manualSync.syncAllForRepo(PROJECT.slug, REPO_ID, CONNECTION_ID);

    expect(w.repo.createVcsSyncLog).toHaveBeenCalledWith(expect.objectContaining({
      vcsConnectionId: CONNECTION_ID, syncType: 'manual', issuesSynced: 1,
    }));
    expect(w.repo.updateVcsConnectionLastSynced).not.toHaveBeenCalled();
  });

  it('B2: a pass whose issue write failed leaves the polling cursor where it was', async () => {
    const w = harness();
    w.answer(record());
    w.fetchIssues.mockResolvedValue({ issues: [issue(5), issue(6)], cursor: new Date('2026-01-02T00:00:00Z'), capped: false });
    w.repo.createTicketFromIssue
      .mockResolvedValueOnce({ id: 't-5', number: 7, title: 'Issue 5' })
      .mockRejectedValueOnce(new Error('audit down'));
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await w.manualSync.syncAllForRepo(PROJECT.slug, REPO_ID, CONNECTION_ID);

    expect(w.repo.createVcsSyncLog).toHaveBeenCalledWith(expect.objectContaining({
      vcsConnectionId: CONNECTION_ID, syncType: 'manual', issuesSynced: 1, issuesSkipped: 1,
    }));
    expect(w.repo.updateVcsConnectionLastSynced).not.toHaveBeenCalled();
  });

  it('AC-4: prepareSyncAllForRepo asks the resolver for a read provider with the repo-bound record of repoId', async () => {
    const w = harness();
    const bound = record();
    w.answer(bound);

    await w.manualSync.prepareSyncAllForRepo(PROJECT.slug, REPO_ID, CONNECTION_ID);

    expect(w.providerFor).toHaveBeenCalledTimes(1);
    expect(w.providerFor).toHaveBeenCalledWith(bound, 'read');
  });

  it('AC-5: prepareSyncAllForRepo still asks the resolver with no encryption key configured', async () => {
    const w = harness({ keyless: true });
    const bound = record();
    w.answer(bound);

    // A repo-bound github record is served by the App, so nothing here opens a ciphertext: a deployment
    // without VCS_CFG.encryptionKey still syncs its repositories.
    await expect(w.manualSync.prepareSyncAllForRepo(PROJECT.slug, REPO_ID, CONNECTION_ID)).resolves.toBeInstanceOf(Function);

    expect(w.providerFor).toHaveBeenCalledTimes(1);
    expect(w.providerFor).toHaveBeenCalledWith(bound, 'read');
  });

  it('AC-6: the prepared import passes only the fetched issues whose author is in the record\'s allowedAuthors', async () => {
    const w = harness();
    w.answer(record({ allowedAuthors: '["alice"]' }));
    const alice = issue(5, 'alice');
    const bob = issue(6, 'bob');
    w.fetchIssues.mockResolvedValue({ issues: [alice, bob], cursor: null, capped: false });

    const apply = await w.manualSync.prepareSyncAllForRepo(PROJECT.slug, REPO_ID, CONNECTION_ID);
    await apply();

    expect(w.syncIssues).toHaveBeenCalledTimes(1);
    const passed = w.syncIssues.mock.calls[0]?.[1] as VcsIssue[];
    expect(passed.map((each) => each.number)).toEqual([5]);
  });

  /**
   * F1 (review round 1): an approved Sync now imports after the approval committed, so the page that shows
   * a record's last sync must be updated by that pass too — not only by the immediate one.
   */
  it('F1: the deferred import records the pass on the record it imported for', async () => {
    const w = harness();
    w.answer(record());
    const cursor = new Date('2026-01-02T00:00:00Z');
    w.fetchIssues.mockResolvedValue({ issues: [issue(5)], cursor, capped: false });
    w.repo.createTicketFromIssue.mockResolvedValue({ id: 't-1', number: 7, title: 'Issue 5' });

    const apply = await w.manualSync.prepareSyncAllForRepo(PROJECT.slug, REPO_ID, CONNECTION_ID);
    await apply();

    expect(w.repo.createVcsSyncLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      vcsConnectionId: CONNECTION_ID, syncType: 'manual', issuesSynced: 1, issuesSkipped: 0,
    }));
    // B2: the cursor comes from the fetch that ran when the request was prepared (it ignores `since`),
    // and its value is what the next poll resumes from.
    expect(w.repo.updateVcsConnectionLastSynced).toHaveBeenCalledExactlyOnceWith(CONNECTION_ID, cursor);
  });

  it('B2: a deferred pass that stopped on target drift leaves the polling cursor where it was', async () => {
    const w = harness();
    w.answer(record({ allowedAuthors: '["alice"]' }));
    w.fetchIssues.mockResolvedValue({ issues: [issue(5)], cursor: new Date('2026-01-02T00:00:00Z'), capped: false });
    w.repo.createTicketFromIssue.mockImplementation(async (
      _project: unknown,
      _issue: unknown,
      _externalVcsId: string,
      _externalVcsRepo: string | null,
      _onCreated?: unknown,
      beforeInsert?: () => Promise<void>,
    ) => {
      w.answer(record({ allowedAuthors: '["bob"]' }));
      await beforeInsert?.();
      return null;
    });
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const apply = await w.manualSync.prepareSyncAllForRepo(PROJECT.slug, REPO_ID, CONNECTION_ID);
    await apply();

    expect(w.repo.createVcsSyncLog).toHaveBeenCalled();
    expect(w.repo.updateVcsConnectionLastSynced).not.toHaveBeenCalled();
  });

  it('F1: the legacy prepared import keeps writing no sync log of its own', async () => {
    const w = harness();
    // The harness has no readable ciphertext for a legacy PAT, so the provider is stubbed here — the same
    // answer the resolver-level fake gives the repo-bound cases.
    w.providerFor.mockResolvedValue({
      fetchIssues: vi.fn(async () => ({ issues: [issue(5)], cursor: null, capped: false })),
    } as unknown as IVcsProvider);
    w.repo.findVcsConnectionByProjectId.mockResolvedValue(legacyRecord());
    w.repo.createTicketFromIssue.mockResolvedValue({ id: 't-1', number: 7, title: 'Issue 5' });

    const apply = await w.manualSync.prepareSyncAll('alpha');
    await apply();

    expect(w.repo.createVcsSyncLog).not.toHaveBeenCalled();
    expect(w.repo.updateVcsConnectionLastSynced).not.toHaveBeenCalled();
  });

  /**
   * The pass reaches its writes after the closure's target check, inside each write's own transaction.
   * The drift is staged there — inside the repository's write attempt — because that is the only window
   * where the captured target is already checked and the write not yet made.
   */
  it('AC-7: a per-write revalidation refuses the write once the locked record\'s authors differ, stopping the pass', async () => {
    const w = harness();
    const bound = record({ allowedAuthors: '["alice"]' });
    w.answer(bound);
    w.fetchIssues.mockResolvedValue({ issues: [issue(5), issue(6)], cursor: null, capped: false });
    w.repo.createTicketFromIssue.mockImplementation(async (
      _project: unknown,
      _issue: unknown,
      _externalVcsId: string,
      _externalVcsRepo: string | null,
      _onCreated?: unknown,
      beforeInsert?: () => Promise<void>,
    ) => {
      // Another writer tightens the author filter while the pass runs; the write's own transaction sees it.
      const tightened = record({ allowedAuthors: '["bob"]' });
      w.answer(tightened);
      await beforeInsert?.();
      return null;
    });
    const errorLog = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    errorLog.mockClear();

    const apply = await w.manualSync.prepareSyncAllForRepo(PROJECT.slug, REPO_ID, CONNECTION_ID);
    await apply();

    // The first write was refused, so the second issue was never attempted, and the record's log carries the
    // counts the stopped pass actually made (nothing imported).
    expect(w.repo.createTicketFromIssue).toHaveBeenCalledTimes(1);
    expect(w.repo.createVcsSyncLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      vcsConnectionId: CONNECTION_ID, syncType: 'manual', issuesSynced: 0, issuesSkipped: 0,
    }));
    expect(errorLog.mock.calls.map((call) => String(call[0]))).toContainEqual(
      expect.stringContaining('stopped: VCS connection or allowed authors changed after approval'),
    );

    // ...and the callback itself is the refusal the pass stopped on, not a plain failure.
    const revalidate = w.syncIssues.mock.calls[0]?.[4] as { revalidate: () => Promise<void> };
    await expect(revalidate.revalidate()).rejects.toBeInstanceOf(VcsTargetDriftError);
  });

  it('AC-13: syncAll keeps syncing the project\'s legacy record beside the repo-bound ones', async () => {
    const w = harness();
    const legacy = legacyRecord();
    w.repo.findVcsConnectionByProjectId.mockResolvedValue(legacy);
    // The project also holds a repo-bound record; the project-scoped sync still targets the legacy one.
    w.answer(record({ id: 'bound-conn', fleetRepoId: OTHER_REPO_ID, fleetRepo: boundRepo({ id: OTHER_REPO_ID }) }));
    const fullSync = vi.spyOn(w.sync, 'fullSync').mockResolvedValue({
      issuesSynced: 2, issuesSkipped: 1, createdTickets: [], errors: [], cursor: null, capped: false,
    });

    const result = await w.manualSync.syncAll(PROJECT.slug);

    expect(fullSync).toHaveBeenCalledExactlyOnceWith(PROJECT, legacy);
    expect(result).toMatchObject({ syncType: 'manual', issuesSynced: 2, issuesSkipped: 1 });
  });
});
