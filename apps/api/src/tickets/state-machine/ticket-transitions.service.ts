import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { Injectable, Optional, Logger, Inject, HttpException, HttpStatus } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { NotFoundAppException, ValidationAppException, ForbiddenAppException } from '@nathapp/nestjs-common';
import { TicketStatus, CommentType, ActivityType } from '../../common/enums';
import { validateTransition } from './ticket-transitions';
import { transitionKeyFor } from './transition-keys';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { PermissionService } from '../../permissions/permission.service';
import { RagService } from '../../rag/rag.service';
import { WebhookDispatcherService } from '../../webhook/webhook-dispatcher.service';
import { VcsConnectionService } from '../../vcs/vcs-connection.service';
import { buildBranchName } from '../../vcs/branch-name.util';
import {
  TICKET_PR_LINK_RETRY,
  ticketPrLinkRetryPayload,
  type TicketPrLinkRetryPayload,
  type TicketPrLinkTarget,
} from '../../vcs/ticket-pr-link';
import { VcsLinkExtractorService } from '../../vcs/vcs-link-extractor.service';
import type { VcsConnectionDomain } from '../../vcs/domain/vcs.domain';
import { TicketLinksService } from '../../ticket-links/ticket-links.service';
import { actorForeignKeys } from '../../auth/principal/actor-foreign-keys';
import { actorKind, KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { currentContext } from '../../action-context/action-context';
import { APPROVAL_MODE_RANK } from '../../approvals/domain/approval-mode';
import { TICKET_REPOSITORY, ITicketRepository } from '../domain/ticket.domain';
import type { TicketDomain } from '../domain/ticket.domain';
import { TicketEventService } from '../../events/ticket-event.service';
import { buildTicketEventOutboxPayload } from '../../events/outbox-envelope.util';
import { OutboxService as NathappOutboxService } from '@nathapp/nestjs-outbox';
import { AfterCommitService } from '../../permissions/after-commit.service';

export interface TransitionTicketShape {
  id: string;
  status: string;
  title: string;
  projectId: string;
  number: number;
  [key: string]: unknown;
}

export interface TransitionCommentShape {
  id: string;
  ticketId: string;
  body: string;
  type: string;
  [key: string]: unknown;
}

export interface TransitionActivityShape {
  id: string;
  ticketId: string;
  action: string;
  [key: string]: unknown;
}

export interface TransitionResultWithComment {
  ticket: TransitionTicketShape;
  comment: TransitionCommentShape;
  activity: TransitionActivityShape;
}

export interface TransitionResultWithoutComment {
  ticket: TransitionTicketShape;
  activity: TransitionActivityShape;
}

export type TransitionResult = TransitionResultWithComment | TransitionResultWithoutComment;

/**
 * Permissions P1 (whole-branch fix B3): the field writes a `PATCH /projects/:slug/tickets/:ref` sends
 * alongside a `status`.
 *
 * They run inside the transition's own transaction, after the conditional status write, so the PATCH is
 * one operation: a refused edge key, a validation failure or a lost status race rolls the fields — and
 * the events they recorded — back with everything else, and a caller never sees a 403 or 409 that
 * nevertheless kept the new title.
 *
 * `previous` is the ticket as the transition loaded it, before any write of this call (the mention
 * diff needs the earlier description). The returned row is the ticket after the field write and becomes
 * the response body; a patch that returns nothing answers the row of the status write.
 */
export interface TransitionFieldPatchContext {
  ticketId: string;
  projectId: string;
  previous: TransitionTicketShape;
}

export type TransitionFieldPatch = (
  context: TransitionFieldPatchContext,
) => Promise<TransitionTicketShape | undefined>;

@Injectable()
export class TicketTransitionsService {
  private readonly logger = new Logger(TicketTransitionsService.name);

  constructor(
    @Inject(TICKET_REPOSITORY) private readonly ticketRepo: ITicketRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    // Permissions P1 (US-003): the edge check's one decision point. Required: no transition route is
    // authorized without it, and an optional dependency here would silently skip the check.
    private readonly permissions: PermissionService,
    private readonly audit: AuditRecorder,
    // Permissions P1 (US-006): the transition's external effects — the VERIFIED auto-PR and the
    // CLOSED auto-index — are deferred to the commit of the transaction that produced them, so a
    // rollback of that transaction cannot leave a PR behind. Required: the default provider is the
    // global PermissionsModule's, and an optional dependency here would silently run them inside
    // the transaction instead.
    private readonly afterCommit: AfterCommitService,
    @Optional() private readonly ragService?: RagService,
    @Optional() private readonly webhookDispatcher?: WebhookDispatcherService,
    @Optional() private readonly vcsConnectionService?: VcsConnectionService,
    @Optional() private readonly ticketLinksService?: TicketLinksService,
    @Optional() private readonly vcsLinkExtractorService?: VcsLinkExtractorService,
    // H13: optional so the existing vcs integration tests that construct this
    // service positionally keep working; emission is skipped when absent.
    @Optional() private readonly ticketEventService?: TicketEventService,
    @Optional() private readonly outboxService?: NathappOutboxService,
  ) {}

  /**
   * H13: records a status_changed ticket_event (full envelope) for the memory
   * and entity-graph consumers. Called inside the transition transaction.
   */
  private async recordStatusChangedEvent(
    projectId: string,
    ticketId: string,
    fromStatus: string,
    toStatus: string,
    principal: KodaPrincipal,
  ): Promise<void> {
    if (!this.ticketEventService || !this.outboxService) return;
    const actorType = actorKind(principal);
    const data = { fromStatus, newStatus: toStatus };
    const event = await this.ticketEventService.create({
      ticketId,
      projectId,
      action: 'status_changed',
      actorId: principal.id,
      actorType,
      source: 'internal',
      data,
    });
    await this.outboxService.record({
      type: 'ticket_event',
      payload: buildTicketEventOutboxPayload({ event, ticketId, projectId, actorId: principal.id, actorType, data }),
      metadata: { projectId, eventId: event.id },
    });
  }

  /** COMMENT_ADDED for a comment written inside a transition transaction. */
  private async recordCommentAddedEvent(
    projectId: string,
    ticketId: string,
    commentId: string,
    principal: KodaPrincipal,
  ): Promise<void> {
    if (!this.ticketEventService || !this.outboxService) return;
    const actorType = actorKind(principal);
    const data = { commentId };
    const event = await this.ticketEventService.create({
      ticketId,
      projectId,
      action: 'COMMENT_ADDED',
      actorId: principal.id,
      actorType,
      source: 'internal',
      data,
    });
    await this.outboxService.record({
      type: 'ticket_event',
      payload: buildTicketEventOutboxPayload({ event, ticketId, projectId, actorId: principal.id, actorType, data }),
      metadata: { projectId, eventId: event.id },
    });
  }

  /**
   * Records the STATUS_CHANGE webhook rows for a transition. Called inside the
   * transition transaction so they commit (or roll back) with it.
   */
  private async recordStatusChangeWebhooks(
    projectId: string,
    projectKey: string,
    ticket: TicketDomain,
    fromStatus: string,
    toStatus: string,
  ): Promise<void> {
    if (!this.webhookDispatcher) return;

    await this.webhookDispatcher.dispatch(projectId, 'STATUS_CHANGE', {
      event: 'STATUS_CHANGE',
      timestamp: new Date().toISOString(),
      // BUG-15: report the human-readable ref (KODA-42), not the DB CUID
      ticket: { id: ticket.id, ref: `${projectKey}-${ticket.number}`, status: toStatus },
      from: fromStatus,
      to: toStatus,
    });
  }

  /**
   * US-006: the VERIFIED auto-PR, run after the transition's transaction committed.
   *
   * `AfterCommitService.defer` answers whether a scope is open. When one is — the deferred (approved)
   * path, whose transaction `ApprovalExecutionService.executeOnce` owns — the task is queued and
   * dropped with a rollback. When none is, the immediate path has no transaction left to wait for and
   * the PR is created right after the transition's own transaction, awaited as before, so the
   * response still reports what happened to it.
   */
  private async createPrAfterCommit(
    project: { id: string; key: string },
    ticket: TicketDomain,
  ): Promise<void> {
    const task = async (): Promise<void> => {
      await this.createPrForTicket(project, ticket);
    };
    if (!this.afterCommit.defer(task)) await task();
  }

  /**
   * US-006: the CLOSED auto-index, started after the transition's transaction committed.
   *
   * Deferred through the same queue as the PR task, so a rollback of the owning transaction drops it
   * too. Outside any scope the task is started without being awaited (`void task()`): the immediate
   * path's response has never waited on the embedding call, and the chain logs its own failure.
   */
  private autoIndexAfterCommit(
    project: { id: string; key: string; autoIndexOnClose: boolean },
    ticket: TicketDomain,
  ): void {
    const task = (): Promise<void> => this.autoIndexTicket(project, ticket);
    if (!this.afterCommit.defer(task)) void task();
  }

  /**
   * Fire-and-forget: index a closed ticket in the RAG knowledge base.
   * Only runs when project.autoIndexOnClose is true and RagService is available.
   *
   * US-006: answers the index promise chain (it always catches and logs its own failure) so the
   * caller decides whether to await it — the post-commit seam starts it unawaited.
   */
  private autoIndexTicket(
    project: { id: string; key: string; autoIndexOnClose: boolean },
    ticket: TicketDomain,
  ): Promise<void> {
    if (!this.ragService || !project.autoIndexOnClose) return Promise.resolve();

    const ragService = this.ragService;
    const projectId = project.id;

    return (this.ticketRepo as import('../prisma-tickets.repository').PrismaTicketsRepository)
      .findTicketWithComments(ticket.id)
      .then((ticketFull) => {
        // M15: a ticket deleted while this fire-and-forget index was pending must
        // not be re-added after the TICKET_DELETED handler removed it.
        if (!ticketFull || ticketFull.deletedAt) return;
        const content = [
          `Title: ${ticketFull.title}`,
          `Type: ${ticketFull.type}`,
          `Description: ${ticketFull.description ?? ''}`,
          ...ticketFull.comments.map((c) => `[${c.type}] ${c.body}`),
        ].join('\n\n');
        return ragService.indexDocument(projectId, {
          source: 'ticket',
          sourceId: ticketFull.id,
          content,
          metadata: {
            ref: `${project.key}-${ticketFull.number}`,
            type: ticketFull.type,
            status: 'CLOSED',
          },
        });
      })
      .then(() => undefined)
      .catch((err) => {
        this.logger.warn(
          `[rag] Failed to auto-index ticket ${ticket.id} on close: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  /**
   * Fire-and-forget: create a GitHub PR when ticket transitions to VERIFIED.
   * Only runs when the ticket's repository resolves a VCS record and VcsConnectionService/TicketLinksService are
   * available (US-005: a project with several records and no repo-qualified ticket has none).
   *
   * Review B2 (fix round 2): the recovery intent is recorded *before* the forge call. This runs after the VERIFIED
   * transition committed, so it has no second chance — a forge PR whose link write never happens (the insert fails,
   * or the process dies between the two) leaves the ticket VERIFIED with no route back into it. The recorded event
   * carries the repository and branch this call targets, so its retry adopts that branch's PR even after the ticket
   * title, and so `buildBranchName`, changed. Answers whether a `pr` link was written.
   */
  private async createPrForTicket(
    project: { id: string; key: string },
    ticket: TicketDomain,
  ): Promise<boolean> {
    const vcsService = this.vcsConnectionService;
    const vcsLinkExtractor = this.vcsLinkExtractorService;
    if (!vcsService || !this.ticketLinksService || !vcsLinkExtractor) return false;

    const projectId = project.id;
    const ticketId = ticket.id;
    const projectKey = project.key;

    // Fleet C9 follow-up (#231): the classic auto-PR yields to fleet. When
    // fleet already owns the ticket (a fleet PR link, or a non-terminal fleet
    // job), a KEY-N draft PR here would leave two open PRs for the same work.
    // Best-effort: a failed lookup falls back to the classic path.
    try {
      if (await this.ticketRepo.hasFleetOwnership(ticketId)) {
        this.logger.debug(
          `[vcs] Skipping classic PR for ${projectKey}-${ticket.number}: fleet owns the ticket`,
        );
        return false;
      }
    } catch (err) {
      this.logger.warn(
        `[vcs] Fleet-ownership lookup failed for ticket ${ticketId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Permissions P1 (US-006): a ticket that already carries a `pr` link — from any source — must not
    // get a second one. This is the duplicate guard the fleet check does not cover: a stale-approved
    // retry, or a ticket whose PR a human opened, re-runs the same transition. Fail closed: a lookup
    // that throws is treated as "already linked", because a skipped PR is recoverable and a second
    // open PR is not.
    try {
      if (await this.ticketRepo.hasPrLink(ticketId)) {
        this.logger.debug(
          `[vcs] Skipping classic PR for ${projectKey}-${ticket.number}: the ticket already has a PR link`,
        );
        return false;
      }
    } catch (err) {
      this.logger.warn(
        `[vcs] PR-link lookup failed for ticket ${ticketId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }

    const repo = this.ticketRepo as import('../prisma-tickets.repository').PrismaTicketsRepository;

    try {
      // US-005 (repo issue import): the ticket's repository chooses the record — its `owner/repo#N` external id
      // names it, and a project with no unambiguous record answers null (no classic PR, nothing guessed).
      // B3: a ticket that carries its repository's identity resolves that repository's record exactly, even
      // when another repository of the project shares its owner and name.
      const connection = await vcsService.findForTicket(
        projectId, ticket.externalVcsId ?? null, ticket.externalVcsRepo ?? null,
      );
      if (connection === null) {
        this.logger.debug(
          `[vcs] Skipping classic PR for ${projectKey}-${ticket.number}: no VCS connection for its repository`,
        );
        return false;
      }
      // The selection only answers active records; the guard keeps an inactive one from ever getting a PR.
      if (!connection.isActive) return false;

      // US-005: the record's own write credential — an App installation token for a repo-bound record, or the
      // legacy PAT — so no encryption key is needed here for the former.
      const provider = await vcsService.providerFor(connection, 'write');
      const baseBranch = await provider.getDefaultBranch();
      const branchName = buildBranchName(projectKey, ticket.number, ticket.title);
      const prTitle = `${projectKey}-${ticket.number}: ${ticket.title}`;
      const prBody = ticket.description ?? '';

      // Review B2 (fix round 2): the intent is durable before the forge can create anything, and it records the
      // branch and repository this call works on — a retry must not re-derive either from a ticket or a connection
      // that may have moved since.
      if (this.outboxService) {
        const recorded = await this.recordPrLinkIntent(project, ticket, {
          provider: connection.provider,
          repoOwner: connection.repoOwner,
          repoName: connection.repoName,
          branchName,
        });
        // Nothing would ever link a PR this call creates, and the ticket cannot re-enter VERIFIED: fail closed.
        if (!recorded) return false;
      }

      let existingPr: Awaited<ReturnType<typeof provider.findOpenPullRequestByBranch>>;
      try {
        existingPr = await provider.findOpenPullRequestByBranch(branchName);
      } catch (err) {
        // The intent recorded above is left in place: the retry looks again, and adopts a PR if one exists.
        this.logger.warn(
          `[vcs] Open PR lookup failed for ticket ${projectKey}-${ticket.number}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      }

      let pr: { number: number; url: string; draft: boolean };
      let created = false;
      if (existingPr) {
        pr = existingPr;
      } else {
        try {
          // BUG-13: create the PR first and persist the TicketLink only on
          // success. The old flow wrote a `.../pulls/pending` placeholder
          // before creating the PR, leaving a dead link behind whenever the
          // provider call failed.
          pr = await provider.createPullRequest({
            title: prTitle,
            body: prBody,
            branchName,
            baseBranch,
            draft: true,
          });
          created = true;
        } catch (err) {
          this.logger.warn(
            `[vcs] Failed to create PR for ticket ${projectKey}-${ticket.number}: ${err instanceof Error ? err.message : String(err)}`,
          );
          return false;
        }
      }

      try {
        await repo.createTicketLink({
          ticketId,
          url: pr.url,
          provider: connection.provider,
          externalRef: `${connection.repoOwner}/${connection.repoName}#${pr.number}`,
          prNumber: pr.number,
          prState: created || pr.draft ? 'draft' : 'open',
          prUpdatedAt: new Date(),
          linkType: 'pr',
        });
      } catch (err) {
        // Review B2: the PR exists but the link does not. The intent recorded before the forge call is what recovers
        // it: the relay redelivers that event until its handler links the PR.
        this.logger.warn(
          `[vcs] Failed to link PR #${pr.number} for ticket ${projectKey}-${ticket.number}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      }
      if (created) {
        await repo.createTicketActivity({
          ticketId,
          action: ActivityType.VCS_PR_CREATED,
        });
      }
      await vcsLinkExtractor.extractLinksFromPr(
        project,
        { id: ticket.id, number: ticket.number, externalVcsId: null },
        connection,
        branchName,
        pr.number,
      );
      return true;
    } catch (err) {
      this.logger.warn(
        `[vcs] Failed to initiate PR creation for ticket in project ${projectId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * Review B2 (fix round 2): the durable recovery intent, recorded before the forge call so a PR the forge creates
   * (or a human opened) is never left without its link. Answers whether it was recorded; a failure means the caller
   * must not create a PR nothing would link. Without the outbox dependency there is no durable retry, which is the
   * pre-B2 behaviour and is kept for the tests and integrations that construct this service without one.
   */
  private async recordPrLinkIntent(
    project: { id: string; key: string },
    ticket: TicketDomain,
    target: TicketPrLinkTarget,
  ): Promise<boolean> {
    try {
      await this.outboxService?.record({
        type: TICKET_PR_LINK_RETRY,
        payload: ticketPrLinkRetryPayload(project, ticket.id, target),
        metadata: { projectId: project.id },
      });
      return true;
    } catch (err) {
      this.logger.error(
        `[vcs] Failed to record the PR link recovery intent for ticket ${ticket.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * Review B2: the retry handler's entry point. Links the open PR of a VERIFIED ticket, without repeating the
   * transition, using the repository and branch recorded with the intent — never the ticket's current title or the
   * connection as it is now, either of which can have moved since. Never creates a PR.
   *
   * Answers whether a link was written this call. `false` is the event's success: the ticket is gone, or it already
   * carries a `pr` link, so a redelivery after a committed link writes nothing. A retryable failure rejects instead
   * (the forge lookup, the link write, the caller's audit write): the relay redelivers this same event with its own
   * backoff, which is the retry — a fresh event would restart that budget.
   *
   * `onLinked` runs inside the link write's transaction, so the recovered link and its audit entry commit together:
   * a link whose audit entry did not commit must not survive to make the redelivery skip the audit for good.
   */
  async retryPrLink(payload: TicketPrLinkRetryPayload, onLinked?: () => Promise<void>): Promise<boolean> {
    const ticket = await this.ticketRepo.findTicketById(payload.ticketId);
    if (!ticket || ticket.deletedAt !== null || ticket.projectId !== payload.projectId) return false;

    // The link already exists: this event's work is done, even if VCS is no longer available.
    if (await this.ticketRepo.hasPrLink(ticket.id)) return false;

    const vcsService = this.vcsConnectionService;
    const vcsLinkExtractor = this.vcsLinkExtractorService;
    if (!vcsService || !vcsLinkExtractor) {
      throw new Error(`PR link retry for ticket ${ticket.id} requires VCS configuration`);
    }

    // US-005 (repo issue import): the recorded intent names the repository it worked on, so the retry resolves
    // that repository's own record. An intent recorded before the target travelled with it names none, and keeps
    // the project's legacy record.
    //
    // B3: the ticket's own repository identity decides first. The recorded intent carries the forge, owner and
    // name but no host, so it cannot tell two GitLab hosts apart — the ticket can, because its import recorded
    // the identity. The intent's provider/owner/name check below still runs against the record it chose.
    //
    // B3 (fix round 2): when the ticket carries an identity that no longer resolves — its repository's record
    // was deleted, or the repo was unbound — there is nothing the intent could name instead: `owner/name` matches
    // a record of any host of the same path, so falling back to it would link another repository's PR. Fail
    // closed, the way a payload that names a repository with no record already does.
    let connection: VcsConnectionDomain | null;
    if (ticket.externalVcsRepo != null) {
      connection = await vcsService.findForTicket(
        payload.projectId, ticket.externalVcsId ?? null, ticket.externalVcsRepo,
      );
      if (connection === null) {
        throw new Error(`VCS connection for ticket ${ticket.id} does not match the recorded PR repository`);
      }
    } else if (payload.repoOwner !== undefined && payload.repoName !== undefined) {
      connection = await vcsService.findForRepo(payload.projectId, payload.repoOwner, payload.repoName);
      if (connection === null) {
        throw new Error(`VCS connection for ticket ${ticket.id} does not match the recorded PR repository`);
      }
    } else {
      try {
        connection = await vcsService.getFullByProject(payload.projectId);
      } catch (err) {
        if (err instanceof NotFoundAppException) {
          throw new Error(`PR link retry for ticket ${ticket.id} found no VCS connection`);
        }
        throw err;
      }
    }
    if (!connection.isActive) {
      throw new Error(`PR link retry for ticket ${ticket.id} found an inactive VCS connection`);
    }

    // Legacy intents may omit the target. When present, it must match the credential's repository before
    // any authenticated call. The provider also selects the API origin, which is configured globally per forge.
    // GitHub owner/name are case-insensitive. Keep GitLab's namespace and project path exact.
    const repoPartMatches = (recorded: string | undefined, current: string): boolean =>
      recorded === undefined || (connection.provider === 'github'
        ? recorded.toLowerCase() === current.toLowerCase()
        : recorded === current);
    if (
      (payload.provider ?? connection.provider) !== connection.provider
      || !repoPartMatches(payload.repoOwner, connection.repoOwner)
      || !repoPartMatches(payload.repoName, connection.repoName)
    ) {
      throw new Error(`VCS connection for ticket ${ticket.id} does not match the recorded PR repository`);
    }
    const branchName = payload.branchName ?? buildBranchName(payload.projectKey, ticket.number, ticket.title);
    // US-005: the chosen record's own write credential, straight from the resolver.
    const provider = await vcsService.providerFor(connection, 'write');

    const pr = await provider.findOpenPullRequestByBranch(branchName);
    if (pr === null) {
      // Not final: the pass that recorded the intent may still be creating this PR, and the relay backs off.
      throw new Error(
        `no open PR on branch '${branchName}' of ${connection.repoOwner}/${connection.repoName} yet`,
      );
    }

    const repo = this.ticketRepo as import('../prisma-tickets.repository').PrismaTicketsRepository;
    await this.txManager.run(async () => {
      await repo.createTicketLink({
        ticketId: ticket.id,
        url: pr.url,
        provider: connection.provider,
        externalRef: `${connection.repoOwner}/${connection.repoName}#${pr.number}`,
        prNumber: pr.number,
        prState: pr.draft ? 'draft' : 'open',
        prUpdatedAt: new Date(),
        linkType: 'pr',
      });
      if (onLinked) await onLinked();
    });

    // Best-effort after commit: a failing branch/commit scan must not make the relay redo the link.
    try {
      await vcsLinkExtractor.extractLinksFromPr(
        { id: payload.projectId, key: payload.projectKey },
        { id: ticket.id, number: ticket.number, externalVcsId: null },
        connection,
        branchName,
        pr.number,
      );
    } catch (err) {
      this.logger.warn(
        `[vcs] Link extraction failed for the recovered PR #${pr.number} of ticket ${ticket.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return true;
  }


  /**
   * Transition CREATED → VERIFIED, or VERIFY_FIX → CLOSED (if ticket is already in VERIFY_FIX)
   */
  async verify(
    projectSlug: string,
    ticketRef: string,
    commentBody: string,
    principal: KodaPrincipal,
  ): Promise<TransitionResultWithComment> {
    const ticket = await this.findTicketByRef(projectSlug, ticketRef);
    // IN_PROGRESS -> VERIFIED is an edge too, but it is "stop work", not a verification.
    if (ticket?.status === TicketStatus.IN_PROGRESS) throw new ValidationAppException({}, 'tickets');
    if (ticket?.status === TicketStatus.VERIFY_FIX) {
      return this.executeTransitionInternal(
        projectSlug,
        ticketRef,
        TicketStatus.CLOSED,
        CommentType.REVIEW,
        commentBody ?? 'Verified',
        principal,
      ) as Promise<TransitionResultWithComment>;
    }
    return this.executeTransitionInternal(
      projectSlug,
      ticketRef,
      TicketStatus.VERIFIED,
      CommentType.VERIFICATION,
      commentBody ?? 'Verified',
      principal,
    ) as Promise<TransitionResultWithComment>;
  }

  /**
   * Transition VERIFIED → IN_PROGRESS (no comment required)
   */
  async start(
    projectSlug: string,
    ticketRef: string,
    principal: KodaPrincipal,
  ): Promise<TransitionResultWithoutComment> {
    return this.executeTransitionInternal(
      projectSlug,
      ticketRef,
      TicketStatus.IN_PROGRESS,
      undefined,
      undefined,
      principal,
    ) as Promise<TransitionResultWithoutComment>;
  }

  /** "Stop work": IN_PROGRESS → VERIFIED, with an optional comment. Refused with 409 while something works on the ticket. */
  async stop(projectSlug: string, ticketRef: string, commentBody: string | undefined, principal: KodaPrincipal): Promise<TransitionResult> {
    const body = commentBody?.trim();
    return this.executeTransitionInternal(
      projectSlug, ticketRef, TicketStatus.VERIFIED, body ? CommentType.GENERAL : undefined, body || undefined, principal,
    );
  }

  /** A job or a flow that goes on would move the ticket again later, so it has to end first. */
  private async assertNothingWorks(ticketId: string): Promise<void> {
    const work = await this.ticketRepo.findLiveWork(ticketId);
    if (work !== null) throw new ConflictAppException({ id: work.id }, work.kind === 'job' ? 'tickets.stopJobActive' : 'tickets.stopFlowActive');
  }

  /**
   * Permissions P1d (US-003): the dispatch-only `start`.
   *
   * A RUN dispatch starts each CREATED/VERIFIED ticket it names as a consequence of a request the
   * caller was already allowed to make with `fleet.job.dispatch` — so the caller is not asked for the
   * ticket's edge key, which a fleet-dispatch-only role does not hold. Everything else is exactly
   * `start`: the state-machine validation, the conditional status write, the STATUS_CHANGE activity
   * row with the dispatcher as actor, the webhook and the ticket event.
   *
   * Only `FleetJobTicketEffects.onRunDispatched` and `FleetJobTicketEffects.ensureFinishTicket`
   * (authorized by `fleet.job.rule`) may call this; a route or tool that moves a ticket on
   * a user's behalf must go through `start`, which checks `ticket.transition.start`.
   */
  async startForDispatch(
    projectSlug: string,
    ticketRef: string,
    principal: KodaPrincipal,
  ): Promise<TransitionResultWithoutComment> {
    return this.executeTransitionInternal(
      projectSlug,
      ticketRef,
      TicketStatus.IN_PROGRESS,
      undefined,
      undefined,
      principal,
      undefined,
      { skipEdgeCheck: true },
    ) as Promise<TransitionResultWithoutComment>;
  }

  /**
   * Transition IN_PROGRESS → VERIFY_FIX
   */
  async fix(
    projectSlug: string,
    ticketRef: string,
    commentBody: string,
    principal: KodaPrincipal,
  ): Promise<TransitionResultWithComment> {
    return this.executeTransitionInternal(
      projectSlug,
      ticketRef,
      TicketStatus.VERIFY_FIX,
      CommentType.FIX_REPORT,
      commentBody ?? 'Fix submitted',
      principal,
    ) as Promise<TransitionResultWithComment>;
  }

  /**
   * Transition VERIFY_FIX → CLOSED (approve=true) or IN_PROGRESS (approve=false)
   */
  async verifyFix(
    projectSlug: string,
    ticketRef: string,
    commentBody: string,
    approve: boolean,
    principal: KodaPrincipal,
  ): Promise<TransitionResultWithComment> {
    const ticket = await this.findTicketByRef(projectSlug, ticketRef);
    if (!ticket) throw new NotFoundAppException();
    if (ticket.status !== TicketStatus.VERIFY_FIX) {
      throw new ValidationAppException({}, 'tickets');
    }
    const toStatus = approve ? TicketStatus.CLOSED : TicketStatus.IN_PROGRESS;
    return this.executeTransitionInternal(
      projectSlug,
      ticketRef,
      toStatus,
      CommentType.REVIEW,
      commentBody,
      principal,
    ) as Promise<TransitionResultWithComment>;
  }

  /**
   * Admin override: close from CREATED, VERIFIED, IN_PROGRESS or VERIFY_FIX with a
   * required reason, written as a GENERAL comment in the same transaction as
   * the status change. Authorization (global/project ADMIN) is decided by the
   * controller from the request's ProjectContext; the normal path to CLOSED
   * remains verify-fix approve.
   */
  async close(
    projectSlug: string,
    ticketRef: string,
    reason: string,
    principal: KodaPrincipal,
  ): Promise<TransitionResultWithComment> {
    const project = await this.ticketRepo.findProjectBySlug(projectSlug);
    if (!project || project.deletedAt) {
      throw new NotFoundAppException({}, 'tickets');
    }

    const ticket = await this.findTicketByRef(projectSlug, ticketRef);
    if (!ticket) {
      throw new NotFoundAppException({}, 'tickets');
    }

    if (
      ticket.status === TicketStatus.CLOSED ||
      ticket.status === TicketStatus.REJECTED
    ) {
      throw new ValidationAppException({}, 'tickets');
    }

    const repo = this.ticketRepo as import('../prisma-tickets.repository').PrismaTicketsRepository;

    const transaction = await this.txManager.run(async () => {
      const actorFields = actorForeignKeys(principal, 'actor');

      // M3: conditional write first, so a lost race rolls back before any
      // comment row exists.
      const updatedTicket = await repo.updateTicketStatusIf(ticket.id, ticket.status, TicketStatus.CLOSED);
      if (!updatedTicket) {
        // 409 pattern copied from webhook-replay.guard.ts:148 (ConflictAppException
        // does not exist in @nathapp/nestjs-common). Thrown inside the tx callback
        // so PrismaTransactionManager.run propagates it and rolls back.
        throw new HttpException('Ticket state changed concurrently', HttpStatus.CONFLICT);
      }

      // Whole-branch fix B2: the self-fix floor, decided again under this transaction's lock.
      await this.assertSelfFixApproval(ticket.id, ticket.status, TicketStatus.CLOSED, principal);

      const authorFields = actorForeignKeys(principal, 'authoredBy');
      const comment = await repo.createComment({
        ticketId: ticket.id,
        body: reason,
        type: CommentType.GENERAL,
        authorUserId: authorFields.authorUserId,
        authorAgentId: authorFields.authorAgentId,
      });

      const activity = await repo.createTicketActivity({
        ticketId: ticket.id,
        action: ActivityType.STATUS_CHANGE,
        fromStatus: ticket.status,
        toStatus: TicketStatus.CLOSED,
        ...actorFields,
      });

      await this.recordStatusChangeWebhooks(project.id, project.key, updatedTicket as unknown as TicketDomain, ticket.status, TicketStatus.CLOSED);
      await this.recordStatusChangedEvent(project.id, ticket.id, ticket.status, TicketStatus.CLOSED, principal);
      await this.audit.record({
        key: 'ticket.transition.close', resourceType: 'ticket', resourceId: ticket.id,
        projectId: project.id, summary: `status: ${ticket.status} -> ${TicketStatus.CLOSED}`,
      });
      await this.recordCommentAddedEvent(project.id, ticket.id, comment.id, principal);

      return {
        ticket: updatedTicket as unknown as TransitionTicketShape,
        comment: comment as unknown as TransitionCommentShape,
        activity: activity as unknown as TransitionActivityShape,
      };
    });

    this.autoIndexAfterCommit(project, transaction.ticket as unknown as TicketDomain);

    return transaction;
  }

  /**
   * Transition CREATED or VERIFIED → REJECTED
   */
  async reject(
    projectSlug: string,
    ticketRef: string,
    commentBody: string,
    principal: KodaPrincipal,
  ): Promise<TransitionResultWithComment> {
    return this.executeTransitionInternal(
      projectSlug,
      ticketRef,
      TicketStatus.REJECTED,
      CommentType.GENERAL,
      commentBody,
      principal,
    ) as Promise<TransitionResultWithComment>;
  }

  /**
   * Whole-branch fix B2: the self-fix floor, re-derived where the closing transition runs.
   *
   * The route's floor (`TicketsService.selfFixApprovalFloor`) reads the ticket before the gate, and the
   * transition then reads it again: a `/fix` that commits between the two makes the transition close a
   * ticket the caller has just fixed itself, under whatever approval the gate resolved from the older
   * read (`none`, or a weaker contextual mode). The requirement is therefore decided again here, from
   * the activity row that owns the `VERIFY_FIX` status this transaction is leaving, and a caller that
   * submitted the fix closes it only under an approval of at least `agent`.
   *
   * Called after the conditional status write, so the row is locked: the status this transition leaves
   * cannot change again, and the `VERIFY_FIX` activity it read is the one that produced that status. A
   * refusal throws before commit, so the comment, activity and status write all roll back — the same
   * answer the route gives when the floor was seen in the first place. A caller outside any action
   * context ran under no gate at all and is refused the same way.
   */
  private async assertSelfFixApproval(
    ticketId: string,
    fromStatus: string,
    toStatus: TicketStatus,
    principal: KodaPrincipal,
  ): Promise<void> {
    if (fromStatus !== TicketStatus.VERIFY_FIX || toStatus !== TicketStatus.CLOSED) return;
    if (principal.actorType === 'runner') return;

    const fixActor = await this.ticketRepo.findLatestStatusChangeActor(ticketId, TicketStatus.VERIFY_FIX);
    if (fixActor === null) return;
    const callerType = principal.actorType === 'agent' ? 'AGENT' : 'USER';
    if (fixActor.type !== callerType || fixActor.id !== principal.id) return;

    const requiredMode = currentContext()?.approval.requiredMode ?? 'none';
    if (APPROVAL_MODE_RANK[requiredMode] < APPROVAL_MODE_RANK.agent) {
      throw new ForbiddenAppException({}, 'permissions');
    }
  }

  /**
   * Permissions P1 (US-003): the edge check. The caller must hold the key of the edge that leads
   * from the ticket's *current* status to `toStatus` — the route key only says the caller may make
   * that kind of move, this says the ticket's state allows it for them. A pair with no key is not an
   * edge of the state machine (`CREATED -> CLOSED`), so nothing is checked and `validateTransition`
   * answers for it.
   */
  private async assertEdgeAllowed(
    projectId: string,
    fromStatus: TicketStatus,
    toStatus: TicketStatus,
    principal: KodaPrincipal,
  ): Promise<void> {
    const key = transitionKeyFor(fromStatus, toStatus);
    if (key === undefined) return;
    const decision = await this.permissions.can(principal, key, { projectId });
    if (!decision.allowed) {
      throw new ForbiddenAppException({}, 'permissions');
    }
  }

  /**
   * Permissions P1 (US-003): the edge check for `PATCH /projects/:slug/tickets/:ref` with a
   * `status`. It loads the project and the ticket (the 404s) and applies the same edge check as a
   * transition, without validating the transition — so a refused edge still writes no field.
   */
  async assertTransitionAllowed(
    projectSlug: string,
    ref: string,
    toStatus: TicketStatus,
    principal: KodaPrincipal,
  ): Promise<void> {
    const project = await this.ticketRepo.findProjectBySlug(projectSlug);
    if (!project || project.deletedAt) {
      throw new NotFoundAppException({}, 'tickets');
    }

    const ticket = await this.findTicketByRef(projectSlug, ref);
    if (!ticket) {
      throw new NotFoundAppException({}, 'tickets');
    }

    await this.assertEdgeAllowed(project.id, ticket.status as TicketStatus, toStatus, principal);
  }

  /**
   * M2: public entry for status changes routed from PATCH /projects/:slug/tickets/:ref.
   * Runs the full transition pipeline (state-machine validation, conditional
   * status write, activity row, webhook dispatch) instead of the direct `status`
   * write the PATCH route used before.
   *
   * Permissions P1 (US-003): authorization for this caller path is the route's
   * `@Requires('ticket.update')` plus the current-status edge key that
   * `executeTransitionInternal` checks before validating or writing anything.
   *
   * Whole-branch fix B3: `fields` carries the PATCH's other field writes into that same transaction, so
   * the status and the fields commit or roll back together.
   */
  async executeTransitionPublic(
    projectSlug: string,
    ticketRef: string,
    toStatus: TicketStatus,
    principal: KodaPrincipal,
    fields?: TransitionFieldPatch,
    options?: { gatedEdgeKey?: string | null },
  ): Promise<TransitionResult> {
    // Permissions P1 (US-003): no route key check here — the route declares its own key and
    // `executeTransitionInternal` checks the ticket's current-status edge, for every caller.
    return this.executeTransitionInternal(projectSlug, ticketRef, toStatus, undefined, undefined, principal, fields, options);
  }

  /**
   * Core transition execution logic with validation and transaction handling
   *
   * `options.skipEdgeCheck` is the dispatch's one exemption (`startForDispatch`): the caller was
   * authorized for the fleet request that starts the ticket, not for the ticket's edge key. Every
   * other caller path leaves it unset.
   */
  private async executeTransitionInternal(
    projectSlug: string,
    ticketRef: string,
    toStatus: TicketStatus,
    commentType: CommentType | undefined,
    commentBody: string | undefined,
    principal: KodaPrincipal,
    fields?: TransitionFieldPatch,
    options: { skipEdgeCheck?: boolean; gatedEdgeKey?: string | null } = {},
  ): Promise<TransitionResult> {
    const project = await this.ticketRepo.findProjectBySlug(projectSlug);
    if (!project || project.deletedAt) {
      throw new NotFoundAppException({}, 'tickets');
    }

    const ticket = await this.findTicketByRef(projectSlug, ticketRef);
    if (!ticket) {
      throw new NotFoundAppException({}, 'tickets');
    }

    // Reject a status PATCH whose route approval was bound to a different edge than the loaded ticket.
    // This must precede authorization so a stale edge returns 409 even when the caller lacks the live key.
    if (options.gatedEdgeKey !== undefined &&
      options.gatedEdgeKey !== (transitionKeyFor(ticket.status as TicketStatus, toStatus) ?? null)) {
      throw new HttpException('Ticket state changed concurrently', HttpStatus.CONFLICT);
    }

    // Permissions P1 (US-003): the edge check, before validation and before any write, so a refused
    // edge leaves no comment, no activity row and no status change behind.
    if (!options.skipEdgeCheck) {
      await this.assertEdgeAllowed(project.id, ticket.status as TicketStatus, toStatus, principal);
    }

    validateTransition(ticket.status as TicketStatus, toStatus, commentType);

    const repo = this.ticketRepo as import('../prisma-tickets.repository').PrismaTicketsRepository;

    const result = await this.txManager.run(async () => {
      const actorFields = actorForeignKeys(principal, 'actor');

      let comment = null;
      if (commentType && commentBody) {
        const authorFields = actorForeignKeys(principal, 'authoredBy');
        comment = await repo.createComment({
          ticketId: ticket.id,
          body: commentBody,
          type: commentType,
          authorUserId: authorFields.authorUserId,
          authorAgentId: authorFields.authorAgentId,
        });
      }

      // M3: conditional write keyed on the status read before the transaction —
      // a concurrent writer (verify vs reject race) makes this match 0 rows and
      // fail closed with 409 instead of double-committing.
      const updatedTicket = await repo.updateTicketStatusIf(ticket.id, ticket.status, toStatus);
      if (!updatedTicket) {
        // 409 pattern copied from webhook-replay.guard.ts:148 (ConflictAppException
        // does not exist in @nathapp/nestjs-common). Thrown inside the tx callback
        // so PrismaTransactionManager.run propagates it and rolls back.
        throw new HttpException('Ticket state changed concurrently', HttpStatus.CONFLICT);
      }

      // Whole-branch fix B2: the self-fix floor, decided again under this transaction's lock.
      await this.assertSelfFixApproval(ticket.id, ticket.status, toStatus, principal);
      if (ticket.status === TicketStatus.IN_PROGRESS && toStatus === TicketStatus.VERIFIED) await this.assertNothingWorks(ticket.id);

      // Whole-branch fix B3: the PATCH's field writes belong to this transaction and come after the
      // conditional status write, so a lost status race has already thrown and nothing is left behind.
      const patched = fields
        ? await fields({
            ticketId: ticket.id,
            projectId: project.id,
            previous: ticket as unknown as TransitionTicketShape,
          })
        : undefined;
      const responseTicket = patched ?? (updatedTicket as unknown as TransitionTicketShape);

      const activity = await repo.createTicketActivity({
        ticketId: ticket.id,
        action: ActivityType.STATUS_CHANGE,
        fromStatus: ticket.status,
        toStatus,
        ...actorFields,
      });

      await this.recordStatusChangeWebhooks(project.id, project.key, updatedTicket as unknown as TicketDomain, ticket.status, toStatus);
      await this.recordStatusChangedEvent(project.id, ticket.id, ticket.status, toStatus, principal);
      const key = transitionKeyFor(ticket.status as TicketStatus, toStatus);
      if (key === undefined) throw new Error('Validated transition has no audit edge key');
      await this.audit.record({
        key, resourceType: 'ticket', resourceId: ticket.id,
        projectId: project.id, summary: `status: ${ticket.status} -> ${toStatus}`,
      });

      if (comment) {
        return {
          ticket: responseTicket,
          comment: comment as unknown as TransitionCommentShape,
          activity: activity as unknown as TransitionActivityShape,
        } satisfies TransitionResultWithComment;
      }

      return {
        ticket: responseTicket,
        activity: activity as unknown as TransitionActivityShape,
      } satisfies TransitionResultWithoutComment;
    });

    if (toStatus === TicketStatus.CLOSED) {
      this.autoIndexAfterCommit(project, result.ticket as unknown as TicketDomain);
    }
    // Stopped work is not a fresh verification: it opens no classic PR.
    if (toStatus === TicketStatus.VERIFIED && ticket.status === TicketStatus.CREATED) {
      await this.createPrAfterCommit(project, result.ticket as unknown as TicketDomain);
    }
    return result;
  }

  /**
   * Helper to find ticket by ref (supports both KODA-1 format and CUID)
   */
  private async findTicketByRef(projectSlug: string, ref: string): Promise<TicketDomain | null> {
    return this.ticketRepo.findTicketByRefRaw(projectSlug, ref);
  }
}
