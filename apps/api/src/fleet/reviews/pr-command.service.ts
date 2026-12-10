import { Inject, Injectable } from '@nestjs/common';
import { bookkeeping } from '../../action-context/audit-coverage';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { FleetReposService } from '../repos/fleet-repos.service';
import { FLEET_PR_COMMAND_REPOSITORY, type IFleetPrCommandRepository } from './domain/fleet-pr-command.domain';
import { parsePrCommand, type AcceptedPrCommand, type PrCommandDelivery } from './pr-command';

/**
 * PR comment commands, spec §"API behaviour: comment commands" — the acceptance seam.
 *
 * `accept` is awaited inside the webhook request, and it is the whole redelivery guard: one
 * `FleetPrCommand` row per `(repoId, commentId)`, so a GitHub retry or a GitLab note edit does nothing.
 * A database error therefore escapes and the webhook answers 5xx, which is what makes the provider retry
 * (`.nax/rules/api-webhooks.md`); only the work after acceptance runs in the background.
 *
 * The service is the system writer of `system.pr-command.dispatch`: the ledger insert is one of its
 * writes, made inside `bookkeeping('fleet.pr-command-bookkeeping', ...)` because a row a later request
 * settles is not an audited domain write on its own.
 */
@Injectable()
@SystemWriter('system.pr-command.dispatch')
export class PrCommandService {
  constructor(
    @Inject(FLEET_PR_COMMAND_REPOSITORY) private readonly commands: IFleetPrCommandRepository,
    private readonly repos: FleetReposService,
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
}
