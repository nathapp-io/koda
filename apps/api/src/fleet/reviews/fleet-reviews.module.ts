import { Module } from '@nestjs/common';
import { MemoryModule } from '../../memory/memory.module';
import { OutboxModule } from '../../outbox/outbox.module';
import { ReviewEventMinter } from './review-event.minter';
import { ReviewEventMintPoller } from './review-event-mint.poller';
import { FleetJobsModule } from '../jobs/fleet-jobs.module';
import { GitBrokerModule } from '../git-broker/git-broker.module';
import { FleetReposModule } from '../repos/fleet-repos.module';
import { EnablerGate } from './enabler-gate';
import { CommentCommandEnablerGate } from './comment-command-enabler-gate';
import { FLEET_PR_REVIEW_REPOSITORY } from './domain/fleet-pr-review.domain';
import { FleetPrReviewPass } from './fleet-pr-review.pass';
import { FleetPrReviewPoller } from './fleet-pr-review.poller';
import { PrismaFleetPrReviewRepository } from './prisma-fleet-pr-review.repository';
import { ReviewHeadDispatcher } from './review-head-dispatcher';
import { FleetReviewEventsService } from './fleet-review-events.service';
import { FleetReviewEventRepository } from './fleet-review-event.repository';
import { FLEET_REVIEW_EVENT_REPOSITORY } from './domain/fleet-review-event.domain';
import { FixFollowUpSubscriber } from './fix-follow-up.subscriber';
import { FleetReviewClaimService } from './fleet-review-claim.service';
import { PrDispatchAccessService } from './pr-dispatch-access.service';
import { ReviewDispatchLimiter, REVIEW_SLEEP, reviewSleep } from './review-dispatch-limiter';
import { ReviewRepoScheduler } from './review-repo-scheduler';
import { FleetGithubReviewWebhookController } from './fleet-github-review-webhook.controller';
import { FleetGitlabReviewWebhookController } from './fleet-gitlab-review-webhook.controller';
import { PrCommandService } from './pr-command.service';
import { PrCommandAuthorizer } from './pr-command-authorizer';
import { PrCommandReplier } from './pr-command-replier';
import { FLEET_PR_COMMAND_REPOSITORY } from './domain/fleet-pr-command.domain';
import { PrismaFleetPrCommandRepository } from './prisma-fleet-pr-command.repository';

/**
 * Fleet auto-review (spec §"The pass and the poller"): the polling pass, the enabler gate, the
 * per-head dispatcher and the claim repository, behind the enabler gate the settings route writes.
 *
 * Also the home of `FixFollowUpSubscriber` (K3-B1), which reuses the claim repository to settle the
 * head a pushed `FIX` left behind; `OutboxModule` gives it the `FanOutPublisher` it registers on.
 * Exports the review-event service for bundle ingestion; repositories stay module-private.
 *
 * US-004 adds the two pieces the instant path shares with the poller: the per-repo single flight
 * (`ReviewRepoScheduler`, which the pass binds its own `runRepo` to at module init) and the rolling
 * dispatch budget (`ReviewDispatchLimiter`), plus the injected sleep a webhook's one re-list awaits.
 *
 * US-005 adds the instant trigger's intake (`FleetGithubReviewWebhookController`), which hands a
 * delivery to that same per-repo scheduler. It lives here because the scheduler does: the poller and
 * the webhook must share one single flight per repo, so a second module would own a second one.
 * US-006 adds the GitLab intake (`FleetGitlabReviewWebhookController`) beside it, for the same reason:
 * a GitLab delivery and a GitHub delivery for one repo must share that single flight too.
 */
@Module({
  imports: [MemoryModule, FleetReposModule, FleetJobsModule, GitBrokerModule, OutboxModule],
  controllers: [FleetGithubReviewWebhookController, FleetGitlabReviewWebhookController],
  providers: [
    PrismaFleetPrReviewRepository,
    { provide: FLEET_PR_REVIEW_REPOSITORY, useExisting: PrismaFleetPrReviewRepository },
    EnablerGate,
    CommentCommandEnablerGate,
    ReviewHeadDispatcher,
    FleetPrReviewPass,
    FleetPrReviewPoller,
    ReviewRepoScheduler,
    ReviewDispatchLimiter,
    { provide: REVIEW_SLEEP, useValue: reviewSleep },
    FleetReviewEventRepository,
    { provide: FLEET_REVIEW_EVENT_REPOSITORY, useExisting: FleetReviewEventRepository },
    FleetReviewEventsService,
    ReviewEventMinter,
    ReviewEventMintPoller,
    FixFollowUpSubscriber,
    FleetReviewClaimService,
    // thread-publish-pr US-005: the access check the thread PR review listener asks before it dispatches.
    PrDispatchAccessService,
    // pr-commands-and-review-fixes US-004: PR comment commands. The acceptance seam, the forge checks the
    // command runs after it, and the ledger behind its own token (the dedup insert is the redelivery
    // guard). The ledger stays module-private: the webhooks and the process path are both here.
    PrismaFleetPrCommandRepository,
    { provide: FLEET_PR_COMMAND_REPOSITORY, useExisting: PrismaFleetPrCommandRepository },
    PrCommandAuthorizer,
    // US-006: where a comment command's reply goes — the App's installation token on GitHub, the repo's own
    // write credential on GitLab. The sentence itself is rendered by the service from API i18n.
    PrCommandReplier,
    PrCommandService,
  ],
  exports: [FleetReviewEventsService, FleetReviewClaimService, PrDispatchAccessService],
})
export class FleetReviewsModule {}
