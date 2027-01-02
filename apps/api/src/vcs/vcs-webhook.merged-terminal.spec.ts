import { AuditRecorder } from '../audit/audit-recorder.service';
import type { Mock } from 'vitest';
/**
 * M12: a late pull_request delivery (fresh delivery id, so replay protection
 * lets it through) must not regress a merged link. The repository refuses the
 * write; the handler reports the delivery as ignored.
 */
import { VcsWebhookService, GitHubWebhookPayload } from './vcs-webhook.service';
import type { IVcsRepository, TicketLinkData } from './domain/vcs.repository';
import type { VcsConnectionWithProjectDomain } from './domain/vcs.domain';
import type { VcsSyncService } from './vcs-sync.service';
import type { VcsPrSyncService } from './vcs-pr-sync.service';
import type { IVcsConfig } from '../config/vcs.config';

const connection = {
  id: 'conn-1',
  projectId: 'proj-1',
  provider: 'github',
  repoOwner: 'acme',
  repoName: 'widgets',
  encryptedToken: 'enc',
  syncMode: 'webhook',
  allowedAuthors: '[]',
  pollingIntervalMs: 600000,
  webhookSecret: 'secret',
  isActive: true,
  lastSyncedAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  project: { id: 'proj-1', key: 'ACME', slug: 'acme' },
} as VcsConnectionWithProjectDomain;

function link(prState: string | null): TicketLinkData {
  return {
    id: 'link-1',
    ticketId: 'ticket-1',
    prNumber: 7,
    prState,
    url: 'https://github.com/acme/widgets/pull/7',
    externalRef: 'acme/widgets#7',
    ticket: { id: 'ticket-1', status: 'VERIFY_FIX', projectId: 'proj-1', number: 1, externalVcsId: null },
  };
}

function payload(action: string, pr: Partial<NonNullable<GitHubWebhookPayload['pull_request']>> = {}): GitHubWebhookPayload {
  return {
    action,
    pull_request: {
      number: 7,
      title: 'PR',
      body: null,
      user: { login: 'dev' },
      html_url: 'https://github.com/acme/widgets/pull/7',
      state: 'open',
      draft: false,
      merged: false,
      merged_at: null,
      merged_by: null,
      base: { ref: 'main', repo: { full_name: 'acme/widgets' } },
      head: { ref: 'feat', repo: { full_name: 'acme/widgets' } },
      ...pr,
    },
  };
}

describe('VcsWebhookService — merged is terminal (M12)', () => {
  let repo: { findTicketLinksForConnectionPr: Mock; updateTicketLinkWithPrState: Mock };
  let prSync: { applyMergedPr: Mock };
  let service: VcsWebhookService;

  beforeEach(() => {
    repo = { findTicketLinksForConnectionPr: vi.fn(), updateTicketLinkWithPrState: vi.fn() };
    prSync = { applyMergedPr: vi.fn().mockResolvedValue('updated') };
    service = new VcsWebhookService(
      repo as unknown as IVcsRepository,
      {} as VcsSyncService,
      prSync as unknown as VcsPrSyncService,
      { encryptionKey: undefined, defaultPollingIntervalMs: 600000, githubApiUrl: 'https://api.github.com' } as IVcsConfig,
      { audited: async (fn: () => Promise<unknown>, entriesOf: (result: unknown) => unknown) => { const result = await fn(); entriesOf(result); return result; }, record: vi.fn() } as unknown as AuditRecorder,
    );
  });

  afterEach(() => service.onModuleDestroy());

  it.each([
    ['opened', {}, 'open'],
    ['closed', { state: 'closed' }, 'closed'],
    ['ready_for_review', {}, 'open'],
    ['reopened', {}, 'open'],
    ['converted_to_draft', { draft: true }, 'draft'],
  ])('a late %s delivery on a merged link is ignored', async (action, pr, attempted) => {
    repo.findTicketLinksForConnectionPr.mockResolvedValue([link('merged')]);
    repo.updateTicketLinkWithPrState.mockResolvedValue({ result: 'already-merged', previousState: 'merged' });

    const result = await service.handleWebhook(connection, 'pull_request', payload(action, pr));

    expect(repo.updateTicketLinkWithPrState).toHaveBeenCalledWith('link-1', attempted);
    expect(result).toEqual({ success: true, ignored: true, reason: 'PR is already merged' });
  });

  it('reports a vanished link as missing, not as already merged', async () => {
    repo.findTicketLinksForConnectionPr.mockResolvedValue([link('open')]);
    repo.updateTicketLinkWithPrState.mockResolvedValue({ result: 'not-found', previousState: null });

    const result = await service.handleWebhook(connection, 'pull_request', payload('closed', { state: 'closed' }));

    expect(result).toEqual({ success: true, ignored: true, reason: 'TicketLink no longer exists' });
  });

  it('a duplicate merged delivery neither re-runs the transition nor rewrites the link', async () => {
    repo.findTicketLinksForConnectionPr.mockResolvedValue([link('merged')]);

    const result = await service.handleWebhook(
      connection,
      'pull_request',
      payload('closed', { state: 'closed', merged: true, merged_at: '2026-09-28T00:00:00Z' }),
    );

    expect(prSync.applyMergedPr).not.toHaveBeenCalled();
    expect(repo.updateTicketLinkWithPrState).not.toHaveBeenCalled();
    expect(result).toEqual({ success: true, ignored: true, reason: 'PR is already merged' });
  });

  it('an open link still moves to merged', async () => {
    repo.findTicketLinksForConnectionPr.mockResolvedValue([link('open')]);

    const result = await service.handleWebhook(
      connection,
      'pull_request',
      payload('closed', { state: 'closed', merged: true, merged_at: '2026-09-28T00:00:00Z' }),
    );

    expect(prSync.applyMergedPr).toHaveBeenCalledWith(link('open'), expect.objectContaining({ merged: true, url: 'https://github.com/acme/widgets/pull/7' }));
    expect(result).toEqual({ success: true, ignored: false });
  });

  it('reports a merge another path already recorded as already merged (D457)', async () => {
    repo.findTicketLinksForConnectionPr.mockResolvedValue([link('open')]);
    prSync.applyMergedPr.mockResolvedValueOnce('already-merged');

    const result = await service.handleWebhook(
      connection,
      'pull_request',
      payload('closed', { state: 'closed', merged: true, merged_at: '2026-09-28T00:00:00Z' }),
    );

    expect(result).toEqual({ success: true, ignored: true, reason: 'PR is already merged' });
  });

  const mergedDelivery = () => payload('closed', { state: 'closed', merged: true, merged_at: '2026-09-28T00:00:00Z' });

  it('#849: one merge reaches every ticket linked to the PR, and skips a link that is merged already', async () => {
    const [done, second, third] = [link('merged'), { ...link('open'), id: 'link-2', ticketId: 'ticket-2' }, { ...link('draft'), id: 'link-3', ticketId: 'ticket-3' }];
    repo.findTicketLinksForConnectionPr.mockResolvedValue([done, second, third]);

    const result = await service.handleWebhook(connection, 'pull_request', mergedDelivery());

    expect(prSync.applyMergedPr.mock.calls.map(([moved]) => moved.id)).toEqual(['link-2', 'link-3']);
    expect(result).toEqual({ success: true, ignored: false });
  });

  it('#849: a link that vanished does not hide the one that moved', async () => {
    repo.findTicketLinksForConnectionPr.mockResolvedValue([link('open'), { ...link('open'), id: 'link-2' }]);
    prSync.applyMergedPr.mockResolvedValueOnce('not-found').mockResolvedValueOnce('updated');

    expect(await service.handleWebhook(connection, 'pull_request', mergedDelivery())).toEqual({ success: true, ignored: false });
  });

  it('#849: the other PR states reach every link too', async () => {
    repo.findTicketLinksForConnectionPr.mockResolvedValue([link('draft'), { ...link('draft'), id: 'link-2' }]);
    repo.updateTicketLinkWithPrState.mockResolvedValue({ result: 'updated', previousState: 'draft' });

    await service.handleWebhook(connection, 'pull_request', payload('ready_for_review'));

    expect(repo.updateTicketLinkWithPrState.mock.calls).toEqual([['link-1', 'open'], ['link-2', 'open']]);
  });
});
