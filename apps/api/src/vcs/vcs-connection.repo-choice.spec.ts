import type { Mock } from 'vitest';
/**
 * US-005 (repo issue import): which record a classic auto-PR — and its retry — works on.
 *
 * `VcsConnection.projectId` used to be unique, so "the project's connection" was one row. A project now
 * holds one record per imported repository, so the ticket's repo-qualified external id chooses the record,
 * and only a project with exactly one active record keeps the old implicit answer.
 *
 * The two lookups below are the whole selection rule: `findVcsConnectionForRepo` for a qualified id, and
 * `findVcsConnectionsByProjectId` for the fallback. This spec pins the delegation, not the SQL.
 */
import { AfterCommitService } from '../permissions/after-commit.service';
import type { IVcsConfig } from '../config/vcs.config';
import type { AuditRecorder } from '../audit/audit-recorder.service';
import type { VcsConnectionDomain } from './domain/vcs.domain';
import type { IVcsRepository } from './domain/vcs.repository';
import type { VcsCredentialResolver } from './vcs-credential.resolver';
import { VcsConnectionService } from './vcs-connection.service';
import type { VcsPollingService } from './vcs-polling.service';

const PROJECT_ID = 'proj-1';

const config: IVcsConfig = {
  encryptionKey: 'ab'.repeat(32),
  defaultPollingIntervalMs: 60_000,
  githubApiUrl: 'https://api.github.com',
  gitlabApiUrl: 'https://gitlab.com/api/v4',
};

const record = (overrides: Partial<VcsConnectionDomain> = {}): VcsConnectionDomain => ({
  id: 'conn-1',
  projectId: PROJECT_ID,
  provider: 'github',
  repoOwner: 'acme',
  repoName: 'app',
  encryptedToken: 'sealed-pat',
  fleetRepoId: null,
  fleetRepo: null,
  syncMode: 'polling',
  allowedAuthors: '[]',
  pollingIntervalMs: 60_000,
  webhookSecret: null,
  isActive: true,
  lastSyncedAt: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  ...overrides,
});

interface Harness {
  service: VcsConnectionService;
  findVcsConnectionForRepo: Mock;
  findVcsConnectionsByProjectId: Mock;
}

function harness(): Harness {
  const findVcsConnectionForRepo = vi.fn(async () => null);
  const findVcsConnectionsByProjectId = vi.fn(async () => [] as VcsConnectionDomain[]);
  const service = new VcsConnectionService(
    { findVcsConnectionForRepo, findVcsConnectionsByProjectId } as unknown as IVcsRepository,
    config,
    { refreshConnectionSchedule: vi.fn(), unschedulePolling: vi.fn() } as unknown as VcsPollingService,
    { record: vi.fn(), audited: vi.fn() } as unknown as AuditRecorder,
    new AfterCommitService(),
    { providerFor: vi.fn(), urlsFor: vi.fn() } as unknown as VcsCredentialResolver,
  );
  return { service, findVcsConnectionForRepo, findVcsConnectionsByProjectId };
}

describe('US-005 — VcsConnectionService selects the record a classic PR works on', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('AC-1: findForTicket(projectId, "acme/app#12") answers what findVcsConnectionForRepo(projectId, "acme", "app") answers', async () => {
    const { service, findVcsConnectionForRepo } = harness();
    const bound = record({ fleetRepoId: 'repo-1' });
    findVcsConnectionForRepo.mockResolvedValue(bound);

    await expect(service.findForTicket(PROJECT_ID, 'acme/app#12')).resolves.toBe(bound);
    expect(findVcsConnectionForRepo).toHaveBeenCalledExactlyOnceWith(PROJECT_ID, 'acme', 'app');
  });

  it('AC-2: findForTicket(projectId, "group/sub/app#3") calls findVcsConnectionForRepo with owner group/sub and name app', async () => {
    const { service, findVcsConnectionForRepo } = harness();
    const bound = record({ provider: 'gitlab', repoOwner: 'group/sub', repoName: 'app', fleetRepoId: 'repo-gl' });
    findVcsConnectionForRepo.mockResolvedValue(bound);

    await expect(service.findForTicket(PROJECT_ID, 'group/sub/app#3')).resolves.toBe(bound);
    expect(findVcsConnectionForRepo).toHaveBeenCalledExactlyOnceWith(PROJECT_ID, 'group/sub', 'app');
  });

  it('AC-3: findForTicket(projectId, null) answers the project’s only active record', async () => {
    const { service, findVcsConnectionsByProjectId } = harness();
    const only = record();
    findVcsConnectionsByProjectId.mockResolvedValue([only]);

    await expect(service.findForTicket(PROJECT_ID, null)).resolves.toBe(only);
    expect(findVcsConnectionsByProjectId).toHaveBeenCalledExactlyOnceWith(PROJECT_ID);
  });

  it('AC-4: findForTicket(projectId, null) answers null when the project has two active records', async () => {
    const { service, findVcsConnectionsByProjectId } = harness();
    findVcsConnectionsByProjectId.mockResolvedValue([
      record({ id: 'conn-1', repoName: 'app' }),
      record({ id: 'conn-2', repoName: 'web' }),
    ]);

    await expect(service.findForTicket(PROJECT_ID, null)).resolves.toBeNull();
  });

  it('AC-5: findForTicket(projectId, null) answers null when the project has no record', async () => {
    const { service } = harness();

    await expect(service.findForTicket(PROJECT_ID, null)).resolves.toBeNull();
  });

  it('AC-6: findForTicket(projectId, "12") answers the project’s only active record', async () => {
    const { service, findVcsConnectionsByProjectId, findVcsConnectionForRepo } = harness();
    const only = record();
    findVcsConnectionsByProjectId.mockResolvedValue([only]);

    await expect(service.findForTicket(PROJECT_ID, '12')).resolves.toBe(only);
    // A bare issue number names no repository, so nothing is matched by repo.
    expect(findVcsConnectionForRepo).not.toHaveBeenCalled();
  });

  it('counts only active records in the fallback: an inactive record leaves one candidate', async () => {
    const { service, findVcsConnectionsByProjectId } = harness();
    const active = record({ id: 'conn-1', repoName: 'app' });
    findVcsConnectionsByProjectId.mockResolvedValue([active, record({ id: 'conn-2', repoName: 'web', isActive: false })]);

    await expect(service.findForTicket(PROJECT_ID, null)).resolves.toBe(active);
  });

  it.each([
    ['an empty repository part', 'acme/app#'],
    ['no issue number at all', 'acme/app'],
    ['no repository', '#12'],
    ['an empty owner', '/app#12'],
    ['an empty name', 'acme/#12'],
  ])('an id that is not repo-qualified — %s — falls back to the single active record', async (_case, externalVcsId) => {
    const { service, findVcsConnectionsByProjectId, findVcsConnectionForRepo } = harness();
    const only = record();
    findVcsConnectionsByProjectId.mockResolvedValue([only]);

    await expect(service.findForTicket(PROJECT_ID, externalVcsId)).resolves.toBe(only);
    expect(findVcsConnectionForRepo).not.toHaveBeenCalled();
  });

  it('a repo-qualified id answers null when no record matches it, even for a single-record project', async () => {
    const { service, findVcsConnectionsByProjectId } = harness();
    findVcsConnectionsByProjectId.mockResolvedValue([record({ repoName: 'app' })]);

    await expect(service.findForTicket(PROJECT_ID, 'acme/other#12')).resolves.toBeNull();
    expect(findVcsConnectionsByProjectId).not.toHaveBeenCalled();
  });

  it('findForRepo delegates to the repository lookup that prefers a repo-bound match', async () => {
    const { service, findVcsConnectionForRepo } = harness();
    const bound = record({ fleetRepoId: 'repo-1' });
    findVcsConnectionForRepo.mockResolvedValue(bound);

    await expect(service.findForRepo(PROJECT_ID, 'acme', 'app')).resolves.toBe(bound);
    expect(findVcsConnectionForRepo).toHaveBeenCalledExactlyOnceWith(PROJECT_ID, 'acme', 'app');
  });

  it('findForRepo answers null when the project holds no record for that repository', async () => {
    const { service } = harness();

    await expect(service.findForRepo(PROJECT_ID, 'acme', 'missing')).resolves.toBeNull();
  });
});
