import { SystemWriter } from '../permissions/system-writer.decorator';
import { HttpException, HttpStatus, Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import type { VcsConnectionWithProjectDomain } from './domain/vcs.domain';
import { VcsSyncService } from './vcs-sync.service';
import { VcsPrSyncService } from './vcs-pr-sync.service';
import { VcsLinkExtractorService } from './vcs-link-extractor.service';
import { VcsIssue } from './types';
import { OutboxService as NathappOutboxService } from '@nathapp/nestjs-outbox';
import { IVcsRepository, VCS_REPOSITORY } from './domain/vcs.repository';
import type { PrStateWriteResult } from './domain/vcs.repository';
import { VCS_CFG, IVcsConfig } from '../config/vcs.config';
import { runAsSystemWriter } from '../action-context/action-context';
import { bookkeeping } from '../action-context/audit-coverage';
import { AuditRecorder } from '../audit/audit-recorder.service';
import { prStateSummary } from './vcs-audit';

/**
 * GitHub webhook event payload (issues)
 */
export interface GitHubWebhookPayload {
  action: string;
  issue?: {
    number: number;
    title: string;
    body: string | null;
    user: { login: string };
    html_url: string;
    labels: Array<{ name: string }>;
    created_at: string;
  };
  pull_request?: {
    number: number;
    title: string;
    body: string | null;
    user: { login: string };
    html_url: string;
    state: string;
    draft: boolean;
    merged: boolean;
    merged_at: string | null;
    merged_by: { login: string } | null;
    merge_commit_sha?: string | null;
    base: { ref: string; repo: { full_name: string } };
    head: { ref: string; repo: { full_name: string } };
  };
  repository?: {
    id: number;
    full_name: string;
    name: string;
    owner: { login: string; id: number };
  };
  ref?: string;
  commits?: Array<{
    id: string;
    message: string;
    timestamp: string;
    author: { name: string; email: string; username?: string };
    added?: string[];
    removed?: string[];
    modified?: string[];
  }>;
  sender?: { id: number; login: string; type: string };
  head_commit?: {
    id: string;
    message: string;
    timestamp: string;
    author: { name: string; email: string; username?: string };
    added?: string[];
    removed?: string[];
    modified?: string[];
  };
}

export interface WebhookHandleResult {
  success: boolean;
  ignored?: boolean;
  reason?: string;
}

@Injectable()
@SystemWriter('system.vcs.webhook-intake')
export class VcsWebhookService implements OnModuleDestroy {
  private readonly logger = new Logger(VcsWebhookService.name);
  private readonly recentCommitHashes = new Map<string, number>();
  private readonly dedupWindowMs = 5 * 60 * 1000;
  // BUG-11: hard cap so the map can never grow unboundedly even if the
  // cleanup cadence (currently == dedupWindowMs) drifts from the window.
  private static readonly MAX_DEDUP_ENTRIES = 10_000;

  // M12: a merged link never changes; late deliveries for it are acknowledged, not applied.
  private static readonly ALREADY_MERGED: WebhookHandleResult = {
    success: true,
    ignored: true,
    reason: 'PR is already merged',
  };

  // M12: the link was deleted between the lookup and the write. Not "already merged".
  private static readonly LINK_MISSING: WebhookHandleResult = {
    success: true,
    ignored: true,
    reason: 'TicketLink no longer exists',
  };

  /** M12: map a non-`updated` write result to the ignored response it deserves. */
  private static ignoredWrite(result: Exclude<PrStateWriteResult, 'updated'>): WebhookHandleResult {
    // Webhook writes do not supply expectedState, but keep the shared outcome exhaustive.
    if (result === 'state-changed') return { success: true, ignored: true, reason: 'PR state changed concurrently' };
    return result === 'not-found' ? VcsWebhookService.LINK_MISSING : VcsWebhookService.ALREADY_MERGED;
  }
  private readonly cleanupInterval: ReturnType<typeof setInterval>;
  private dbDedupVerified = false;
  private dbDedupWorks = false;

  constructor(
    @Inject(VCS_REPOSITORY) private readonly vcsRepo: IVcsRepository,
    private readonly syncService: VcsSyncService,
    private readonly prSyncService: VcsPrSyncService,
    @Inject(VCS_CFG) private readonly vcsConfig: IVcsConfig,
    private readonly audit: AuditRecorder,
    @Optional() private readonly vcsLinkExtractorService?: VcsLinkExtractorService,
    @Optional() private readonly outboxService?: NathappOutboxService,
  ) {
    this.cleanupInterval = setInterval(() => {
      this.cleanupStaleEntries();
    }, this.dedupWindowMs);
  }

  onModuleDestroy(): void {
    clearInterval(this.cleanupInterval);
    this.recentCommitHashes.clear();
  }

  private cleanupStaleEntries(now = Date.now()): void {
    for (const [key, timestamp] of this.recentCommitHashes) {
      if (now - timestamp > this.dedupWindowMs) {
        this.recentCommitHashes.delete(key);
      }
    }
  }

  private rememberCommitHash(key: string, now: number): void {
    this.recentCommitHashes.set(key, now);
    if (this.recentCommitHashes.size > VcsWebhookService.MAX_DEDUP_ENTRIES) {
      const oldest = this.recentCommitHashes.keys().next().value;
      if (oldest !== undefined) {
        this.recentCommitHashes.delete(oldest);
      }
    }
  }

  /**
   * Verify GitHub webhook signature using timing-safe comparison
   */
  verifySignature(payload: string, signature: string, secret: string): boolean {
    try {
      const hash = createHmac('sha256', secret).update(payload).digest('hex');
      const expectedSignature = `sha256=${hash}`;

      // Use timing-safe comparison to prevent timing attacks
      const expected = Buffer.from(expectedSignature);
      const received = Buffer.from(signature);

      // Signatures must be same length for comparison
      if (expected.length !== received.length) {
        return false;
      }

      return timingSafeEqual(expected, received);
    } catch {
      return false;
    }
  }

  /**
   * Handle GitHub webhook event.
   *
   * Permissions P2 US-005: the route is public, so the request enters as `SYSTEM/anonymous`; the intake is the
   * system's own write, so it runs as `SYSTEM/vcs` and overrides that context.
   */
  handleWebhook(
    connection: VcsConnectionWithProjectDomain,
    event: string,
    payload: GitHubWebhookPayload,
  ): Promise<WebhookHandleResult> {
    return runAsSystemWriter(this, () => this.routeWebhook(connection, event, payload));
  }

  private async routeWebhook(
    connection: VcsConnectionWithProjectDomain,
    event: string,
    payload: GitHubWebhookPayload,
  ): Promise<WebhookHandleResult> {
    if (event === 'issues.opened') {
      return this.handleIssueOpened(connection, payload);
    }

    if (event === 'pull_request') {
      return this.handlePullRequest(connection, payload);
    }

    if (event === 'push') {
      return this.handlePush(connection, payload);
    }

    return {
      success: true,
      ignored: true,
      reason: `Event type '${event}' is not processed`,
    };
  }

  /**
   * Handle issues.opened event
   */
  private async handleIssueOpened(
    connection: VcsConnectionWithProjectDomain,
    payload: GitHubWebhookPayload,
  ): Promise<WebhookHandleResult> {
    if (!payload.issue) {
      return {
        success: false,
        reason: 'Missing issue data in payload',
      };
    }

    // Convert GitHub payload to VcsIssue
    const issue: VcsIssue = {
      number: payload.issue.number,
      title: payload.issue.title,
      body: payload.issue.body,
      authorLogin: payload.issue.user.login,
      url: payload.issue.html_url,
      labels: payload.issue.labels.map((label) => label.name),
      createdAt: new Date(payload.issue.created_at),
    };

    // Check if author is allowed
    const allowedIssues = this.syncService.filterByAllowedAuthors([issue], connection.allowedAuthors);
    if (allowedIssues.length === 0) {
      return {
        success: true,
        ignored: true,
        reason: 'Author not in allowed list',
      };
    }

    // Sync the issue
    try {
      const result = await this.syncService.syncIssue(
        connection.project,
        issue,
        'webhook',
        connection,
        'system.vcs.webhook-intake',
      );

      return {
        success: true,
        ignored: result.action === 'skipped',
        reason: result.action === 'skipped' ? result.reason : undefined,
      };
    } catch (error) {
      return {
        success: false,
        reason: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Handle pull_request event
   */
  private async handlePullRequest(
    connection: VcsConnectionWithProjectDomain,
    payload: GitHubWebhookPayload,
  ): Promise<WebhookHandleResult> {
    if (!payload.pull_request) {
      return {
        success: false,
        reason: 'Missing pull_request data in payload',
      };
    }

    const pr = payload.pull_request;
    const action = payload.action;

    // Handle specific pull_request actions
    switch (action) {
      case 'opened':
        return this.handlePullRequestOpened(connection, pr);

      case 'closed':
        if (pr.merged) {
          return this.handlePullRequestMerged(connection, pr);
        } else {
          return this.handlePullRequestClosed(connection, pr);
        }

      case 'ready_for_review':
        return this.handlePullRequestReadyForReview(connection, pr);

      case 'reopened':
        return this.handlePullRequestReopened(connection, pr);

      case 'converted_to_draft':
        return this.handlePullRequestConvertedToDraft(connection, pr);

      case 'synchronize':
        return this.handlePullRequestSynchronize(connection, pr);

      default:
        // AC8: Unhandled pull_request actions are ignored without error
        return {
          success: true,
          ignored: true,
          reason: `Action '${action}' is not processed`,
        };
    }
  }

  /**
   * Review B1: the change is decided by the state the write actually replaced (`previousState`, read
   * under the row lock), never by the snapshot the handler looked up before its transaction: a state
   * another writer already stored records nothing, a change interleaved since the lookup records once.
   */
  private async updatePrState(
    connection: VcsConnectionWithProjectDomain,
    ticketLink: { id: string; prState: string | null },
    nextState: string,
  ): Promise<PrStateWriteResult> {
    const outcome = await this.audit.audited(
      () => this.vcsRepo.updateTicketLinkWithPrState(ticketLink.id, nextState),
      (written) => written.result === 'updated' && written.previousState !== nextState
        ? { key: 'system.vcs.webhook-intake', resourceType: 'ticket-link', resourceId: ticketLink.id,
          projectId: connection.projectId, summary: prStateSummary(written.previousState, nextState) }
        : [],
    );
    return outcome.result;
  }

  /**
   * Handle pull_request opened action
   * AC2: sets prState to 'draft' if draft=true, otherwise 'open'
   */
  private async handlePullRequestOpened(
    connection: VcsConnectionWithProjectDomain,
    pr: NonNullable<GitHubWebhookPayload['pull_request']>,
  ): Promise<WebhookHandleResult> {
    const prNumber = pr.number;

    // Find this repo's TicketLink for the PR
    const ticketLink = await this.vcsRepo.findTicketLinkForConnectionPr(connection.project.id, connection, prNumber);

    if (!ticketLink) {
      // AC7: If no TicketLink matches prNumber, silently ignore
      return {
        success: true,
        ignored: true,
        reason: 'No TicketLink found for PR number',
      };
    }

    const newPrState = pr.draft ? 'draft' : 'open';

    const outcome = await this.updatePrState(connection, ticketLink, newPrState);
    if (outcome !== 'updated') {
      return VcsWebhookService.ignoredWrite(outcome);
    }

    this.logger.debug(`Updated TicketLink ${ticketLink.id} prState to '${newPrState}' for PR #${prNumber}`);

    return {
      success: true,
      ignored: false,
    };
  }

  /**
   * Handle pull_request merged action
   * AC3: updates prState to 'merged' and triggers auto-transition
   */
  private async handlePullRequestMerged(
    connection: VcsConnectionWithProjectDomain,
    pr: NonNullable<GitHubWebhookPayload['pull_request']>,
  ): Promise<WebhookHandleResult> {
    const prNumber = pr.number;

    // Find this repo's TicketLink for the PR
    const ticketLink = await this.vcsRepo.findTicketLinkForConnectionPr(connection.project.id, connection, prNumber);

    if (!ticketLink) {
      // AC7: If no TicketLink matches prNumber, silently ignore
      return {
        success: true,
        ignored: true,
        reason: 'No TicketLink found for PR number',
      };
    }

    // A duplicate merged delivery must not re-run the transition.
    if (ticketLink.prState === 'merged') {
      return VcsWebhookService.ALREADY_MERGED;
    }

    const outcome = await this.prSyncService.applyMergedPr(ticketLink, {
      number: pr.number,
      state: pr.state,
      draft: pr.draft,
      merged: pr.merged,
      mergedAt: pr.merged_at ? new Date(pr.merged_at) : null,
      mergedBy: pr.merged_by?.login ?? null,
      mergeSha: pr.merge_commit_sha ?? null,
      url: pr.html_url,
      title: pr.title,
    });
    if (outcome !== 'updated') {
      return VcsWebhookService.ignoredWrite(outcome);
    }

    this.logger.debug(`Updated TicketLink ${ticketLink.id} prState to 'merged' for merged PR #${prNumber}`);

    return {
      success: true,
      ignored: false,
    };
  }

  /**
   * Handle pull_request closed (not merged) action
   * AC4: sets prState to 'closed'
   */
  private async handlePullRequestClosed(
    connection: VcsConnectionWithProjectDomain,
    pr: NonNullable<GitHubWebhookPayload['pull_request']>,
  ): Promise<WebhookHandleResult> {
    const prNumber = pr.number;

    // Find this repo's TicketLink for the PR
    const ticketLink = await this.vcsRepo.findTicketLinkForConnectionPr(connection.project.id, connection, prNumber);

    if (!ticketLink) {
      // AC7: If no TicketLink matches prNumber, silently ignore
      return {
        success: true,
        ignored: true,
        reason: 'No TicketLink found for PR number',
      };
    }

    const outcome = await this.updatePrState(connection, ticketLink, 'closed');
    if (outcome !== 'updated') {
      return VcsWebhookService.ignoredWrite(outcome);
    }

    this.logger.debug(`Updated TicketLink ${ticketLink.id} prState to 'closed' for PR #${prNumber}`);

    return {
      success: true,
      ignored: false,
    };
  }

  /**
   * Handle pull_request ready_for_review action
   * AC5: transitions prState from 'draft' to 'open'
   */
  private async handlePullRequestReadyForReview(
    connection: VcsConnectionWithProjectDomain,
    pr: NonNullable<GitHubWebhookPayload['pull_request']>,
  ): Promise<WebhookHandleResult> {
    const prNumber = pr.number;

    // Find this repo's TicketLink for the PR
    const ticketLink = await this.vcsRepo.findTicketLinkForConnectionPr(connection.project.id, connection, prNumber);

    if (!ticketLink) {
      // AC7: If no TicketLink matches prNumber, silently ignore
      return {
        success: true,
        ignored: true,
        reason: 'No TicketLink found for PR number',
      };
    }

    const outcome = await this.updatePrState(connection, ticketLink, 'open');
    if (outcome !== 'updated') {
      return VcsWebhookService.ignoredWrite(outcome);
    }

    this.logger.debug(`Updated TicketLink ${ticketLink.id} prState to 'open' for PR #${prNumber}`);

    return {
      success: true,
      ignored: false,
    };
  }

  /**
   * Handle pull_request reopened action
   * Reopened PRs should return to open state.
   */
  private async handlePullRequestReopened(
    connection: VcsConnectionWithProjectDomain,
    pr: NonNullable<GitHubWebhookPayload['pull_request']>,
  ): Promise<WebhookHandleResult> {
    const prNumber = pr.number;
    const ticketLink = await this.vcsRepo.findTicketLinkForConnectionPr(connection.project.id, connection, prNumber);

    if (!ticketLink) {
      return {
        success: true,
        ignored: true,
        reason: 'No TicketLink found for PR number',
      };
    }

    const outcome = await this.updatePrState(connection, ticketLink, 'open');
    if (outcome !== 'updated') {
      return VcsWebhookService.ignoredWrite(outcome);
    }

    return {
      success: true,
      ignored: false,
    };
  }

  /**
   * Handle pull_request converted_to_draft action
   */
  private async handlePullRequestConvertedToDraft(
    connection: VcsConnectionWithProjectDomain,
    pr: NonNullable<GitHubWebhookPayload['pull_request']>,
  ): Promise<WebhookHandleResult> {
    const prNumber = pr.number;
    const ticketLink = await this.vcsRepo.findTicketLinkForConnectionPr(connection.project.id, connection, prNumber);

    if (!ticketLink) {
      return {
        success: true,
        ignored: true,
        reason: 'No TicketLink found for PR number',
      };
    }

    const outcome = await this.updatePrState(connection, ticketLink, 'draft');
    if (outcome !== 'updated') {
      return VcsWebhookService.ignoredWrite(outcome);
    }

    return {
      success: true,
      ignored: false,
    };
  }

  /**
   * Handle pull_request synchronize action
   * AC-24: Calls extractLinksFromPr to capture new commits
   */
  private async handlePullRequestSynchronize(
    connection: VcsConnectionWithProjectDomain,
    pr: NonNullable<GitHubWebhookPayload['pull_request']>,
  ): Promise<WebhookHandleResult> {
    const prNumber = pr.number;

    // Find this repo's TicketLink for the PR to get the associated ticket
    const ticketLink = await this.vcsRepo.findTicketLinkForConnectionPr(connection.project.id, connection, prNumber);

    if (!ticketLink) {
      return {
        success: true,
        ignored: true,
        reason: 'No TicketLink found for PR number',
      };
    }

    // Get the full ticket data including project
    const fullTicket = await this.vcsRepo.findTicketWithProject(ticketLink.ticketId);

    if (!fullTicket) {
      return {
        success: true,
        ignored: true,
        reason: 'Ticket not found',
      };
    }

    // Call extractLinksFromPr to capture new commits
    // The head.ref contains the branch name that was pushed
    if (this.vcsLinkExtractorService) {
      // US-004 legacy-only: the legacy webhook still needs the configured key to open the record's PAT,
      // so it keeps skipping the extraction without one. It no longer hands the key to the extractor,
      // which takes the record's credential from the resolver.
      if (this.vcsConfig.encryptionKey) {
        try {
          await this.vcsLinkExtractorService.extractLinksFromPr(
            { id: fullTicket.project.id, key: fullTicket.project.key },
            fullTicket,
            connection,
            pr.head.ref,
            pr.number,
          );
          this.logger.debug(`extractLinksFromPr called for PR #${prNumber} with branch ${pr.head.ref}`);
        } catch (err) {
          this.logger.warn(
            `[webhook] Failed to extract links from PR #${prNumber}: ${err instanceof Error ? err.message : String(err)}`,
          );
          // Don't fail the webhook - just log the error
        }
      }
    }

    return {
      success: true,
      ignored: false,
    };
  }

  /**
   * Handle push event
   * Validates payload and records code_commit outbox events for each commit.
   */
  private async handlePush(
    connection: VcsConnectionWithProjectDomain,
    payload: GitHubWebhookPayload,
  ): Promise<WebhookHandleResult> {
    const repoId = payload.repository?.full_name ?? payload.repository?.name;
    if (!repoId) {
      return { success: false, reason: 'Missing repository identifier in push payload' };
    }

    const ref = payload.ref;
    if (!ref) {
      return { success: false, reason: 'Missing ref in push payload' };
    }

    const commits = payload.commits;
    if (!Array.isArray(commits) || commits.length === 0) {
      return { success: true, ignored: true, reason: 'No commits in push payload' };
    }

    const sender = payload.sender;
    if (!sender || (!sender.id && !sender.login)) {
      return { success: false, reason: 'Missing sender identifier in push payload' };
    }

    const outboxService = this.outboxService;
    if (!outboxService) {
      this.logger.error('[webhook] OutboxService not available for push handling');
      return { success: false, reason: 'Outbox service not available' };
    }

    const now = Date.now();

    // Evict stale entries older than the dedup window.
    this.cleanupStaleEntries(now);

    let enqueuedCount = 0;
    for (const commit of commits) {
      const commitHash = commit.id;
      if (!commitHash) continue;

      const recentKey = `${connection.projectId}:${commitHash}`;

      // Cross-instance dedup: check for existing recent outbox events in the DB
      // We only trust the DB check once we've verified it actually tracks events;
      // otherwise we fall back to the in-memory fast-path.
      if (!this.dbDedupVerified || this.dbDedupWorks) {
        try {
          const existingEvents = await this.vcsRepo.findPendingOutboxEvents({
            projectId: connection.projectId,
            eventType: 'code_commit',
            eventId: commitHash,
            statuses: ['pending', 'processing'],
            since: new Date(now - this.dedupWindowMs),
          });
          if (existingEvents.length > 0) {
            this.logger.debug(`Skipping duplicate commit ${commitHash} (already recorded in DB)`);
            continue;
          }
        } catch (err) {
          this.logger.error(`[webhook] Failed to check DB for duplicate commit ${commitHash}: ${err instanceof Error ? err.message : String(err)}`);
          throw new HttpException('Failed to verify deduplication for code_commit event', HttpStatus.INTERNAL_SERVER_ERROR);
        }
      }

      // Fast-path: in-memory dedup within this instance (fallback when DB dedup is unavailable or unverified)
      const lastEnqueuedTime = this.recentCommitHashes.get(recentKey);
      if ((this.dbDedupVerified && !this.dbDedupWorks) && lastEnqueuedTime && (now - lastEnqueuedTime) < this.dedupWindowMs) {
        this.logger.debug(`Skipping duplicate commit ${commitHash} within deduplication window`);
        continue;
      }

      const changedFiles = [
        ...(commit.added ?? []),
        ...(commit.removed ?? []),
        ...(commit.modified ?? []),
      ];

      const eventPayload = {
        repoId,
        commitHash,
        ref,
        changedFiles,
        removedFiles: commit.removed ?? [],
        projectId: connection.projectId,
        webhookOnly: true,
      };

      try {
        // The code_commit row is this handler's only write: there is no business
        // write to share a transaction with.
        await bookkeeping('vcs.push-outbox', () => outboxService.record({
          type: 'code_commit',
          payload: eventPayload,
          metadata: { projectId: connection.projectId, eventId: commitHash },
        }));
        this.rememberCommitHash(recentKey, now);
        enqueuedCount++;

        // Verify that the DB delegate actually tracks recorded events.
        // If it does not (e.g. test mocks without shared state), we fall back
        // to in-memory dedup for subsequent pushes in this instance.
        if (!this.dbDedupVerified) {
          try {
            const verifyEvents = await this.vcsRepo.findPendingOutboxEvents({
              projectId: connection.projectId,
              eventType: 'code_commit',
              eventId: commitHash,
              statuses: ['pending', 'processing'],
              since: new Date(now - this.dedupWindowMs),
            });
            this.dbDedupWorks = verifyEvents.length > 0;
          } catch {
            this.dbDedupWorks = false;
          }
          this.dbDedupVerified = true;
        }
      } catch (err) {
        this.logger.error(`[webhook] Failed to record code_commit for ${commitHash}: ${err instanceof Error ? err.message : String(err)}`);
        throw new HttpException('Failed to record code_commit event', HttpStatus.INTERNAL_SERVER_ERROR);
      }
    }

    this.logger.debug(`Push handler recorded ${enqueuedCount} code_commit events for project ${connection.projectId}`);

    return { success: true, ignored: enqueuedCount === 0 };
  }
}
