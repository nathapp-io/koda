import { Logger } from '@nestjs/common';
import type { Mock } from 'vitest';
import { ValidationAppException } from '@nathapp/nestjs-common';
/**
 * US-005 (repo issue import): the classic auto-PR and its retry choose a repository and take that
 * repository's write credential from the resolver.
 *
 * Both call sites used to read "the project's connection" (`getFullByProject`) and decrypt its PAT with the
 * deployment's encryption key. They now ask `VcsConnectionService` which record the ticket (or the recorded
 * intent) names, and take `providerFor(record, 'write')` — so a repo-bound GitHub record needs no key at all.
 *
 * These specs drive the service over stubbed VCS collaborators, so what they pin is the decision: which
 * record is asked for, in what order, and whether a provider is built when there is no record.
 */
import { ActivityType, TicketStatus } from '../../common/enums';
import { mockAuditRecorder } from '../../common/test-helpers/global-stubs.module';
import { AfterCommitService } from '../../permissions/after-commit.service';
import type { UserPrincipal } from '../../auth/principal/koda-principal.types';
import type { TicketPrLinkRetryPayload } from '../../vcs/ticket-pr-link';
import type { VcsBoundRepoDomain, VcsConnectionDomain } from '../../vcs/domain/vcs.domain';
import type { IVcsProvider } from '../../vcs/vcs-provider';
import { TicketTransitionsService } from './ticket-transitions.service';

const PROJECT = { id: 'proj-1', key: 'KODA', slug: 'koda', autoIndexOnClose: false, deletedAt: null };
/** `buildBranchName('KODA', 7, 'Fix login redirect')`. */
const BRANCH = 'koda/KODA-7/fix-login-redirect';

const principal = {
  actorType: 'user' as const,
  id: 'user-1',
  name: 'user@example.com',
  email: 'user@example.com',
  role: 'MEMBER' as const,
  blacklisted: false,
  revoked: false,
  authorities: ['MEMBER'],
  extra: { sub: 'user-1' },
} satisfies UserPrincipal;

const boundRepo = (overrides: Partial<VcsBoundRepoDomain> = {}): VcsBoundRepoDomain => ({
  id: 'repo-1',
  provider: 'github',
  owner: 'acme',
  name: 'app',
  host: 'https://github.com',
  githubInstallationId: BigInt(42),
  ...overrides,
});

const record = (overrides: Partial<VcsConnectionDomain> = {}): VcsConnectionDomain => ({
  id: 'conn-1',
  projectId: PROJECT.id,
  provider: 'github',
  repoOwner: 'acme',
  repoName: 'app',
  // A repo-bound GitHub record holds no PAT: the App mints its token, so there is no ciphertext to open.
  encryptedToken: null,
  fleetRepoId: 'repo-1',
  fleetRepo: boundRepo(),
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

const legacyRecord = (overrides: Partial<VcsConnectionDomain> = {}): VcsConnectionDomain =>
  record({ id: 'conn-legacy', encryptedToken: 'sealed-pat', fleetRepoId: null, fleetRepo: null, ...overrides });

/** The ticket an import created: its external id names the repository it came from. */
const importedTicket = (overrides: Record<string, unknown> = {}) => ({
  id: 'ticket-1',
  projectId: PROJECT.id,
  number: 7,
  type: 'BUG',
  title: 'Fix login redirect',
  description: 'Login lands on the wrong page',
  status: TicketStatus.CREATED as string,
  externalVcsId: 'acme/app#12' as string | null,
  deletedAt: null,
  ...overrides,
});

const openPr = {
  number: 42,
  url: 'https://github.com/acme/app/pull/42',
  draft: false,
  state: 'open',
};

interface BuildOptions {
  ticket?: Record<string, unknown>;
  findForTicket?: Mock;
  findForRepo?: Mock;
  getFullByProject?: Mock;
  /** The record `providerFor` is asked to build one for. */
  providerFor?: Mock;
  findOpenPullRequestByBranch?: Mock;
  createPullRequest?: Mock;
}

function build(options: BuildOptions = {}) {
  const row = options.ticket ?? importedTicket();

  const repo = {
    findProjectBySlug: vi.fn(async () => PROJECT),
    findTicketByRefRaw: vi.fn(async () => row),
    findTicketById: vi.fn(async () => row),
    updateTicketStatusIf: vi.fn(async (_id: string, _from: string, to: string) => ({ ...row, status: to })),
    createComment: vi.fn(async () => ({ id: 'comment-1' })),
    createTicketActivity: vi.fn(async () => ({ id: 'activity-1' })),
    createTicketLink: vi.fn(async () => ({ id: 'link-1' })),
    hasFleetOwnership: vi.fn(async () => false),
    hasPrLink: vi.fn(async () => false),
    findLatestStatusChangeActor: vi.fn(async () => null),
    findTicketWithComments: vi.fn(),
  };

  const provider = {
    getDefaultBranch: vi.fn(async () => 'main'),
    findOpenPullRequestByBranch: options.findOpenPullRequestByBranch ?? vi.fn(async () => null),
    createPullRequest: options.createPullRequest
      ?? vi.fn(async () => ({ number: 42, url: openPr.url, draft: true })),
    getPullRequestStatus: vi.fn(async (prNumber: number) => ({ number: prNumber })),
    listPrCommits: vi.fn(async () => []),
  };

  const vcsConnectionService = {
    findForTicket: options.findForTicket ?? vi.fn(async () => record()),
    findForRepo: options.findForRepo ?? vi.fn(async () => record()),
    getFullByProject: options.getFullByProject ?? vi.fn(async () => legacyRecord()),
    providerFor: options.providerFor ?? vi.fn(async () => provider as unknown as IVcsProvider),
  };

  const txManager = {
    run: vi.fn(async <T>(fn: () => Promise<T>): Promise<T> => fn()),
    getClient: vi.fn(),
    isInTransaction: vi.fn(() => false),
  };

  const service = new TicketTransitionsService(
    repo as never,
    txManager as never,
    { can: vi.fn().mockResolvedValue({ allowed: true, reason: 'granted' }) } as never,
    mockAuditRecorder as never,
    new AfterCommitService(),
    undefined,
    undefined,
    vcsConnectionService as never,
    { create: vi.fn() } as never,
    { extractLinksFromPr: vi.fn(async () => undefined) } as never,
    undefined,
    { record: vi.fn(async () => undefined) } as never,
  );

  return { service, repo, provider, vcsConnectionService };
}

/** The private auto-PR entry point, so a case can pin the answer a caller never sees. */
function createPrForTicketOf(service: TicketTransitionsService) {
  return (ticket: Record<string, unknown>): Promise<boolean> =>
    (service as unknown as {
      createPrForTicket(project: { id: string; key: string }, ticket: Record<string, unknown>): Promise<boolean>;
    }).createPrForTicket(PROJECT, ticket);
}

describe('US-005 — the classic auto-PR chooses a repository and its write credential', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('AC-7: verify moving a ticket with externalVcsId acme/app#12 to VERIFIED asks findForTicket for its project and id', async () => {
    const { service, vcsConnectionService } = build();

    await service.verify('koda', 'KODA-7', 'Verified', principal);

    // B3: the ticket's repository identity travels with the external id, so a project holding two
    // repositories that share `acme/app` resolves the one the issue came from.
    expect(vcsConnectionService.findForTicket).toHaveBeenCalledExactlyOnceWith(PROJECT.id, 'acme/app#12', null);
  });

  it('AC-8: that verify calls providerFor with the record findForTicket answered and the write purpose', async () => {
    const chosen = record();
    const { service, vcsConnectionService, provider } = build({
      findForTicket: vi.fn(async () => chosen),
      findOpenPullRequestByBranch: vi.fn(async () => null),
    });

    await service.verify('koda', 'KODA-7', 'Verified', principal);

    expect(vcsConnectionService.providerFor).toHaveBeenCalledExactlyOnceWith(chosen, 'write');
    // The chosen record's credential is what creates the PR: the write purpose, not the read one.
    expect(provider.createPullRequest).toHaveBeenCalledTimes(1);

    void chosen;
  });

  it('AC-9: when findForTicket answers null no providerFor is called and the auto-PR answers false with a debug log', async () => {
    const debug = vi.spyOn(Logger.prototype, 'debug');
    debug.mockClear();
    const { service, repo, provider, vcsConnectionService } = build({ findForTicket: vi.fn(async () => null) });

    await service.verify('koda', 'KODA-7', 'Verified', principal);

    expect(vcsConnectionService.findForTicket).toHaveBeenCalledWith(PROJECT.id, 'acme/app#12', null);
    expect(vcsConnectionService.providerFor).not.toHaveBeenCalled();
    expect(provider.createPullRequest).not.toHaveBeenCalled();
    expect(repo.createTicketLink).not.toHaveBeenCalled();
    expect(debug.mock.calls.map(([message]) => String(message)))
      .toEqual(expect.arrayContaining([expect.stringContaining('no VCS connection')]));

    // The transition itself still committed; only the PR is skipped.
    await expect(createPrForTicketOf(service)(importedTicket())).resolves.toBe(false);
  });

  /**
   * B3 (branch fix): two repositories that share `acme/app` — GitHub beside GitLab, or two GitLab hosts —
   * cannot be told apart by `acme/app#12` alone. A ticket imported by one of them records its repository's
   * identity, and the auto-PR hands that identity to the selection.
   */
  it('B3: an imported ticket asks for the record of the repository identity it carries', async () => {
    const chosen = record();
    const { service, vcsConnectionService } = build({
      ticket: importedTicket({ externalVcsRepo: 'github:github.com/acme/app' }),
      findForTicket: vi.fn(async () => chosen),
      findOpenPullRequestByBranch: vi.fn(async () => null),
    });

    await service.verify('koda', 'KODA-7', 'Verified', principal);

    expect(vcsConnectionService.findForTicket)
      .toHaveBeenCalledExactlyOnceWith(PROJECT.id, 'acme/app#12', 'github:github.com/acme/app');
    expect(vcsConnectionService.providerFor).toHaveBeenCalledExactlyOnceWith(chosen, 'write');
  });

  it('AC-10: a repo-bound record builds a provider with no encryption key configured anywhere', async () => {
    // The deployment's VCS_CFG.encryptionKey is unset: this service takes no VCS config at all, and the
    // chosen record carries no PAT to decrypt — the App mints the token instead.
    const chosen = record({ encryptedToken: null });
    const { service, vcsConnectionService } = build({ findForTicket: vi.fn(async () => chosen) });

    await service.verify('koda', 'KODA-7', 'Verified', principal);

    expect(vcsConnectionService.providerFor).toHaveBeenCalledExactlyOnceWith(chosen, 'write');
  });

  it('logs a debug line and creates no PR when the project holds several records and the ticket names no repository', async () => {
    const debug = vi.spyOn(Logger.prototype, 'debug');
    debug.mockClear();
    // A hand-created ticket (no external id) in a project with two imported repositories.
    const { service, provider, vcsConnectionService } = build({
      ticket: importedTicket({ externalVcsId: null }),
      findForTicket: vi.fn(async () => null),
    });

    await service.verify('koda', 'KODA-7', 'Verified', principal);

    expect(vcsConnectionService.findForTicket).toHaveBeenCalledExactlyOnceWith(PROJECT.id, null, null);
    expect(vcsConnectionService.providerFor).not.toHaveBeenCalled();
    expect(provider.createPullRequest).not.toHaveBeenCalled();
  });

  it('a legacy record with no key still yields no PR: the resolver refuses and the PR is skipped', async () => {
    // US-005: the no-key no-PR outcome now belongs to legacy records only, and it comes from the resolver's
    // own ValidationAppException — not from a gate in this service.
    const legacy = legacyRecord({ encryptedToken: 'sealed-pat' });
    const warn = vi.spyOn(Logger.prototype, 'warn');
    warn.mockClear();
    const { service, repo, provider, vcsConnectionService } = build({
      findForTicket: vi.fn(async () => legacy),
      providerFor: vi.fn(async () => {
        throw new ValidationAppException({}, 'vcs');
      }),
    });

    await expect(service.verify('koda', 'KODA-7', 'Verified', principal))
      .resolves.toMatchObject({ ticket: { status: TicketStatus.VERIFIED } });

    expect(vcsConnectionService.providerFor).toHaveBeenCalledExactlyOnceWith(legacy, 'write');
    expect(provider.createPullRequest).not.toHaveBeenCalled();
    expect(repo.createTicketLink).not.toHaveBeenCalled();
    expect(warn.mock.calls.map(([message]) => String(message)))
      .toEqual(expect.arrayContaining([expect.stringContaining('Failed to initiate PR creation')]));
  });

  describe('retryPrLink', () => {
    const intent = (overrides: Partial<TicketPrLinkRetryPayload> = {}): TicketPrLinkRetryPayload => ({
      projectId: PROJECT.id,
      projectKey: PROJECT.key,
      ticketId: 'ticket-1',
      provider: 'github',
      repoOwner: 'acme',
      repoName: 'app',
      branchName: BRANCH,
      ...overrides,
    });

    it('AC-11: a payload naming acme/app asks findForRepo for the payload’s project, owner and name', async () => {
      const { service, vcsConnectionService } = build({
        findOpenPullRequestByBranch: vi.fn(async () => openPr),
      });

      await expect(service.retryPrLink(intent())).resolves.toBe(true);

      expect(vcsConnectionService.findForRepo).toHaveBeenCalledExactlyOnceWith(PROJECT.id, 'acme', 'app');
      expect(vcsConnectionService.getFullByProject).not.toHaveBeenCalled();
    });

    it('AC-12: that retry calls providerFor with the record findForRepo answered and the write purpose', async () => {
      const chosen = record();
      const { service, vcsConnectionService } = build({
        findForRepo: vi.fn(async () => chosen),
        findOpenPullRequestByBranch: vi.fn(async () => openPr),
      });

      await expect(service.retryPrLink(intent())).resolves.toBe(true);

      expect(vcsConnectionService.providerFor).toHaveBeenCalledExactlyOnceWith(chosen, 'write');
    });

    it('AC-13: a repo-bound record builds a provider with no encryption key configured anywhere', async () => {
      const chosen = record({ encryptedToken: null, fleetRepo: boundRepo(), fleetRepoId: 'repo-1' });
      const { service, vcsConnectionService } = build({
        findForRepo: vi.fn(async () => chosen),
        findOpenPullRequestByBranch: vi.fn(async () => openPr),
      });

      await expect(service.retryPrLink(intent())).resolves.toBe(true);

      expect(vcsConnectionService.providerFor).toHaveBeenCalledExactlyOnceWith(chosen, 'write');
      expect(vcsConnectionService.getFullByProject).not.toHaveBeenCalled();
    });

    /**
     * B3: the recorded intent carries the forge, owner and name but no host, so two GitLab hosts of the same
     * path look identical to it. The ticket's own identity does not, and it decides first.
     */
    it('B3: the ticket\'s repository identity decides before the payload\'s owner and name', async () => {
      const chosen = record();
      const { service, vcsConnectionService } = build({
        ticket: importedTicket({ externalVcsRepo: 'github:github.com/acme/app' }),
        findForTicket: vi.fn(async () => chosen),
        findOpenPullRequestByBranch: vi.fn(async () => openPr),
      });

      await expect(service.retryPrLink(intent())).resolves.toBe(true);

      expect(vcsConnectionService.findForTicket)
        .toHaveBeenCalledExactlyOnceWith(PROJECT.id, 'acme/app#12', 'github:github.com/acme/app');
      expect(vcsConnectionService.findForRepo).not.toHaveBeenCalled();
      expect(vcsConnectionService.providerFor).toHaveBeenCalledExactlyOnceWith(chosen, 'write');
    });

    /**
     * B3 (fix round 2): `acme/app#N` matches a record of any host of the same path. When the ticket's identity
     * no longer resolves — the repository's record was deleted, or the repo was unbound — falling back to the
     * payload's owner and name would link a PR from another GitLab host, so the retry fails closed instead.
     */
    it('B3: an identity that no longer resolves fails closed instead of matching the payload’s owner and name', async () => {
      const { service, repo, provider, vcsConnectionService } = build({
        ticket: importedTicket({ externalVcsRepo: 'gitlab:gitlab.example.com/acme/app' }),
        findForTicket: vi.fn(async () => null),
        // Another GitLab host of the same path: the record cannot tell the two apart.
        findForRepo: vi.fn(async () => record({ provider: 'gitlab' })),
        findOpenPullRequestByBranch: vi.fn(async () => openPr),
      });

      await expect(service.retryPrLink(intent({ provider: 'gitlab' })))
        .rejects.toThrow('does not match the recorded PR repository');

      expect(vcsConnectionService.findForTicket)
        .toHaveBeenCalledExactlyOnceWith(PROJECT.id, 'acme/app#12', 'gitlab:gitlab.example.com/acme/app');
      expect(vcsConnectionService.findForRepo).not.toHaveBeenCalled();
      expect(vcsConnectionService.providerFor).not.toHaveBeenCalled();
      expect(provider.findOpenPullRequestByBranch).not.toHaveBeenCalled();
      expect(repo.createTicketLink).not.toHaveBeenCalled();
    });

    it('AC-14: a payload naming no repository calls providerFor with the record getFullByProject answers', async () => {
      const legacy = legacyRecord();
      const { service, vcsConnectionService } = build({
        getFullByProject: vi.fn(async () => legacy),
        findOpenPullRequestByBranch: vi.fn(async () => openPr),
      });

      await expect(service.retryPrLink(intent({ repoOwner: undefined, repoName: undefined, provider: undefined })))
        .resolves.toBe(true);

      expect(vcsConnectionService.getFullByProject).toHaveBeenCalledExactlyOnceWith(PROJECT.id);
      expect(vcsConnectionService.findForRepo).not.toHaveBeenCalled();
      expect(vcsConnectionService.providerFor).toHaveBeenCalledExactlyOnceWith(legacy, 'write');
    });

    it('AC-15: a payload naming a repository the project has no record for rejects without building a provider', async () => {
      const { service, repo, provider, vcsConnectionService } = build({
        findForRepo: vi.fn(async () => null),
        findOpenPullRequestByBranch: vi.fn(async () => openPr),
      });

      await expect(service.retryPrLink(intent())).rejects.toThrow('does not match the recorded PR repository');

      expect(vcsConnectionService.providerFor).not.toHaveBeenCalled();
      expect(provider.findOpenPullRequestByBranch).not.toHaveBeenCalled();
      expect(repo.createTicketLink).not.toHaveBeenCalled();
    });

    it('a payload naming a repository whose record no longer matches the recorded PR still rejects', async () => {
      const { service, vcsConnectionService } = build({
        findForRepo: vi.fn(async () => record({ repoName: 'renamed' })),
        findOpenPullRequestByBranch: vi.fn(async () => openPr),
      });

      await expect(service.retryPrLink(intent())).rejects.toThrow('does not match the recorded PR repository');
      expect(vcsConnectionService.providerFor).not.toHaveBeenCalled();
    });

    it('records VCS_PR_CREATED nowhere: the retry links an existing PR and creates none', async () => {
      const { service, repo, provider } = build({ findOpenPullRequestByBranch: vi.fn(async () => openPr) });

      await expect(service.retryPrLink(intent())).resolves.toBe(true);

      expect(provider.createPullRequest).not.toHaveBeenCalled();
      expect(repo.createTicketActivity).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: ActivityType.VCS_PR_CREATED }),
      );
    });
  });
});
