import { Inject, Injectable, Logger } from '@nestjs/common';
import { I18nWrapper } from '@nathapp/nestjs-common';
import { bookkeeping } from '../../action-context/audit-coverage';
import { runAsSystemWriter } from '../../action-context/action-context';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { BudgetPausedException } from '../budgets/budget.exceptions';
import { exceptionResponse } from './dispatch-error';
import type { PrincipalRef } from '../../permissions/permissions.types';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { FleetJobsService } from '../jobs/fleet-jobs.service';
import { FleetReposService } from '../repos/fleet-repos.service';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import { CommentCommandEnablerGate } from './comment-command-enabler-gate';
import {
  FLEET_PR_COMMAND_REPOSITORY,
  type IFleetPrCommandRepository,
  type PrCommandOutcome,
  type SettlePrCommand,
} from './domain/fleet-pr-command.domain';
import { PrCommandAuthorizer, type OpenPrResult } from './pr-command-authorizer';
import { PrCommandReplier } from './pr-command-replier';
import { ReviewDispatchLimiter } from './review-dispatch-limiter';
import { parsePrCommand, type AcceptedPrCommand, type PrCommandDelivery } from './pr-command';

/**
 * What one step of the order decided: the outcome to settle, whether the comment is owed a reply, and the
 * job the dispatch created (US-018).
 */
interface CommandDecision {
  outcome: PrCommandOutcome;
  reply: boolean;
  jobId?: string;
}

/** Every reply is rendered in this language: a webhook has no request, so it has no request language. */
const REPLY_LANG = 'en';

/**
 * The repo is not accepting commands (any more): it has not switched them on, or its enabler lost the key
 * the dispatch needs. Both settle the same outcome; only the gate's refusal is answered on the PR.
 */
const NOT_ENABLED = 'refused:not_enabled';

/**
 * PR comment commands, spec §"API behaviour: comment commands" — the acceptance seam and, after it, the
 * ordered checks that settle a command and answer it.
 *
 * `accept` is awaited inside the webhook request, and it is the whole redelivery guard: one
 * `FleetPrCommand` row per `(repoId, commentId)`, so a GitHub retry or a GitLab note edit does nothing.
 * A database error therefore escapes and the webhook answers 5xx, which is what makes the provider retry
 * (`.nax/rules/api-webhooks.md`); only the work after acceptance runs in the background.
 *
 * `process` is that background work, and it never throws: a background failure has no caller to answer, so
 * it is logged and the command keeps whatever outcome it reached. The order is the spec's, and the first
 * step that decides ends it — the commenter is a writer, the enabler still has the switch, the PR is open
 * and ours, and the shared dispatch window has room. Only a refusal that the commenter can act on is
 * answered on the PR: a stranger on a public PR gets no reply, and neither does a forge lookup that failed.
 *
 * The service is the system writer of `system.pr-command.dispatch`: the whole of `process` runs as that
 * writer, so every write it makes (the gate's turn-off audit, the settle) is attributed to `pr-command`,
 * and the ledger insert of `accept` is bookkeeping under `fleet.pr-command-bookkeeping` because a row a
 * later request settles is not an audited domain write on its own.
 *
 * Its `jobs` collaborator dispatches each accepted comment command for its named PR; the dispatch step runs
 * as this system writer on behalf of the repo's enabler.
 */
@Injectable()
@SystemWriter('system.pr-command.dispatch')
export class PrCommandService {
  private readonly logger = new Logger(PrCommandService.name);

  constructor(
    @Inject(FLEET_PR_COMMAND_REPOSITORY) private readonly commands: IFleetPrCommandRepository,
    private readonly repos: FleetReposService,
    private readonly authorizer: PrCommandAuthorizer,
    private readonly gate: CommentCommandEnablerGate,
    private readonly limiter: ReviewDispatchLimiter,
    private readonly jobs: FleetJobsService,
    private readonly replier: PrCommandReplier,
    private readonly i18n: I18nWrapper,
  ) {}

  /**
   * Steps 1-4 of the acceptance rule. Null is "nothing to do", for all four reasons at once: no command
   * in the comment, a bot author, a repo that is gone or has comment commands switched off, or a
   * redelivery of a comment already accepted. Only a comment that became a ledger row is accepted.
   */
  async accept(delivery: PrCommandDelivery): Promise<AcceptedPrCommand | null> {
    const command = parsePrCommand(delivery.body);
    if (command === null || delivery.authorIsBot) return null;

    const repo = await this.repos.findCommentCommandRepo(delivery.repoId);
    if (repo === null) return null;

    const row = await bookkeeping('fleet.pr-command-bookkeeping', () =>
      this.commands.insertCommand({
        repoId: delivery.repoId,
        prNumber: delivery.prNumber,
        commentId: delivery.commentId,
        command,
        authorLogin: delivery.authorLogin,
      }),
    );
    if (row === null) return null;

    return { delivery, command, commandId: row.id };
  }

  /**
   * The background half of an accepted command: it decides the outcome, answers the commenter when the
   * decision says so, and settles the ledger row. It resolves on every path — a reply or a bookkeeping
   * failure is logged and the outcome stands.
   */
  async process(accepted: AcceptedPrCommand): Promise<void> {
    try {
      await runAsSystemWriter(this, () => this.decide(accepted));
    } catch (error) {
      // Nobody is waiting on this: the webhook has already answered. Logged, never rethrown — the ledger row
      // keeps whatever outcome it reached, which is the spec's stated answer for an interrupted command.
      this.logger.warn(
        `PR comment command ${accepted.commandId} could not be processed: ${error instanceof Error ? error.name : 'UnknownError'}`,
      );
    }
  }

  /** The deciding steps, in the spec's order: the first one that answers ends the command. */
  private async decide(accepted: AcceptedPrCommand): Promise<void> {
    const repo = await this.repos.findCommentCommandRepo(accepted.delivery.repoId);
    // The repo is gone, its project was soft-deleted, or the switch went off between accept and here.
    // Nobody opted in, so nobody is answered — the command is settled and the comment stays quiet.
    if (repo === null) {
      await this.settle(accepted, NOT_ENABLED);
      return;
    }

    const decision = await this.inspect(repo, accepted);
    // Step 6 runs last, but the reply is written first: a reply that fails must not lose the outcome, so
    // `answer` swallows its own failure and the ledger row is settled either way.
    if (decision.reply) await this.answer(repo, accepted, decision.outcome, decision.jobId);
    await this.settle(accepted, decision.outcome, decision.jobId);
  }

  /** Steps 1-5. Each one either decides the command or hands it to the next. */
  private async inspect(repo: FleetRepoRecord, accepted: AcceptedPrCommand): Promise<CommandDecision> {
    // Step 1: the commenter must be a writer on the repo. Before the gate, so somebody without write
    // access never learns anything about the repo's switch — and never sees a reply.
    let writer: boolean;
    try {
      writer = await this.authorizer.isWriter(repo, accepted.delivery.authorLogin);
    } catch (error) {
      this.logger.warn(`PR comment command ${accepted.commandId}: collaborator check failed (${error instanceof Error ? error.name : 'UnknownError'})`);
      return { outcome: 'failed:forge_lookup', reply: false };
    }
    if (!writer) return { outcome: 'refused:not_allowed', reply: false };

    // Step 2: the principal that enabled comment commands still holds the key the dispatch needs. The gate
    // turns the repo's switch off when it does not, and that audited write runs in this writer's context.
    const enabler = await this.gate.check(repo);
    if (enabler === null) return { outcome: NOT_ENABLED, reply: true };

    // Step 3: the PR the comment names must be open and in this repo — a fork PR is never reviewed from
    // its own comment.
    let opened: OpenPrResult;
    try {
      opened = await this.authorizer.openPr(repo, accepted.delivery.prNumber);
    } catch (error) {
      this.logger.warn(`PR comment command ${accepted.commandId}: PR lookup failed (${error instanceof Error ? error.name : 'UnknownError'})`);
      return { outcome: 'failed:forge_lookup', reply: false };
    }
    if (opened.kind === 'not_open') return { outcome: 'refused:not_open', reply: true };
    if (opened.kind === 'fork') return { outcome: 'refused:fork', reply: true };

    // Step 4: one attempt from the same rolling window the poller and the review webhooks spend.
    if (!this.limiter.record(new Date())) return { outcome: 'refused:busy', reply: true };

    // Step 5: the dispatch, on the enabler's behalf.
    return this.dispatchCommand(enabler, repo, accepted);
  }

  /** Step 5: dispatch exactly the PR from the command comment, attributed to its enabler. */
  private async dispatchCommand(enabler: PrincipalRef, repo: FleetRepoRecord, accepted: AcceptedPrCommand): Promise<CommandDecision> {
    try {
      const result = await runAsSystemWriter(this, () => this.jobs.dispatch(
        enabler.id,
        repo.projectId,
        {
          command: accepted.command.toUpperCase() as 'REVIEW' | 'FIX',
          repoId: repo.id,
          prNumber: accepted.delivery.prNumber,
          profiles: repo.autoReviewProfiles,
          maxCostUsd: Number(repo.autoReviewMaxCostUsd),
        },
        { auditKey: 'system.pr-command.dispatch' },
      ), { onBehalfOf: enabler });
      return { outcome: 'dispatched', reply: true, jobId: result.job.id };
    } catch (error) {
      if (error instanceof BudgetPausedException) return { outcome: 'refused:budget_paused', reply: true };
      if (error instanceof ConflictAppException && exceptionResponse(error).prefix === 'fleet.jobs') {
        this.limiter.release();
        return { outcome: 'refused:already_running', reply: true };
      }
      this.logger.warn(`PR comment command ${accepted.commandId}: dispatch failed (${error instanceof Error ? error.constructor.name : 'UnknownError'})`);
      return { outcome: 'failed:dispatch', reply: true };
    }
  }

  /**
   * Posts the outcome's reply — always in `en`, because a webhook has no request language — on the PR the
   * comment was written on. A reply that cannot be posted is logged: the outcome is the record, and the
   * person can comment again.
   */
  private async answer(repo: FleetRepoRecord, accepted: AcceptedPrCommand, outcome: PrCommandOutcome, jobId?: string): Promise<void> {
    try {
      const body = this.i18n.translate(`fleet.prCommands.reply.${outcome}`, {
        lang: REPLY_LANG,
        args: { command: accepted.command, ...(jobId === undefined ? {} : { jobId }) },
      });
      const posted = await this.replier.post(repo, accepted.delivery.prNumber, body);
      if (!posted) this.logger.warn(`PR comment command ${accepted.commandId}: the ${outcome} reply was not accepted`);
    } catch (error) {
      this.logger.warn(`PR comment command ${accepted.commandId}: the ${outcome} reply failed (${error instanceof Error ? error.name : 'UnknownError'})`);
    }
  }

  /** Step 6: the outcome, in the same bookkeeping reason the acceptance insert uses. */
  private async settle(accepted: AcceptedPrCommand, outcome: PrCommandOutcome, jobId?: string): Promise<void> {
    const result: SettlePrCommand = jobId === undefined ? { outcome } : { outcome, jobId };
    await bookkeeping('fleet.pr-command-bookkeeping', () => this.commands.settle(accepted.commandId, result));
  }
}
