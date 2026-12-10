import { Test, type TestingModule } from '@nestjs/testing';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { REVIEW_EVENTS_INGESTED } from '../common/review-events';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { FleetModule } from '../fleet.module';
import { FleetReposModule } from '../repos/fleet-repos.module';
import { FleetReposService } from '../repos/fleet-repos.service';
import { FLEET_REPO_REPOSITORY } from '../repos/domain/fleet-repo.domain';
import { EnablerGate } from './enabler-gate';
import { CommentCommandEnablerGate } from './comment-command-enabler-gate';
import { FLEET_PR_REVIEW_REPOSITORY, type IFleetPrReviewRepository } from './domain/fleet-pr-review.domain';
import { FleetPrReviewPass } from './fleet-pr-review.pass';
import { FleetPrReviewPoller } from './fleet-pr-review.poller';
import { FleetReviewsModule } from './fleet-reviews.module';
import { FixFollowUpSubscriber } from './fix-follow-up.subscriber';
import { FleetReviewClaimService } from './fleet-review-claim.service';
import { FleetReviewEventsService } from './fleet-review-events.service';
import { ReviewHeadDispatcher } from './review-head-dispatcher';
import { ReviewEventMinter } from './review-event.minter';
import { FLEET_REVIEW_EVENT_REPOSITORY } from './domain/fleet-review-event.domain';
import { ReviewDecisionWriter } from '../../memory/review-decision.writer';
import { REVIEW_SLEEP, ReviewDispatchLimiter, type ReviewSleep } from './review-dispatch-limiter';
import { ReviewRepoScheduler } from './review-repo-scheduler';
import { PrCommandService } from './pr-command.service';
import { PrCommandAuthorizer } from './pr-command-authorizer';
import { FLEET_PR_COMMAND_REPOSITORY, type IFleetPrCommandRepository } from './domain/fleet-pr-command.domain';
import { FleetGithubReviewWebhookController } from './fleet-github-review-webhook.controller';
import { FleetGitlabReviewWebhookController } from './fleet-gitlab-review-webhook.controller';

/**
 * US-009 — the wiring of the auto-review module, without a database.
 *
 * The pass, the gate and the dispatcher have no route that would fail loudly if they were left out of
 * the application: an unregistered pass simply never polls. So this spec pins the registration, and
 * that the two modules the feature joins (`FleetModule`, `FleetReposModule`) name what it needs.
 *
 * `GlobalStubsModule` stands in for the global Prisma/Cache/permission/config providers, the same
 * harness `fleet.module.spec.ts` uses, so the real module compiles with no Postgres.
 */
describe('FleetReviewsModule', () => {
  let module: TestingModule | undefined;

  afterEach(async () => {
    await module?.close();
    module = undefined;
  });

  it('AC-3: event emitter discovery invokes the registered minter', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, EventEmitterModule.forRoot(), FleetReviewsModule] })
      .overrideProvider(FLEET_REVIEW_EVENT_REPOSITORY).useValue({ claimPending: vi.fn().mockResolvedValue([]) })
      .compile();
    await module.init();
    const minter = module.get(ReviewEventMinter);
    const run = vi.spyOn(minter, 'run').mockResolvedValue(undefined);
    module.get(EventEmitter2).emit(REVIEW_EVENTS_INGESTED, { jobId: 'job-1' });
    expect(run).toHaveBeenCalledExactlyOnceWith();
  });

  it('US-005 AC-13: resolves the minter and the exported memory writer', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, FleetReviewsModule] })
      .overrideProvider(FLEET_REVIEW_EVENT_REPOSITORY).useValue({ claimPending: vi.fn().mockResolvedValue([]) })
      .compile();
    expect(module.get(ReviewEventMinter)).toBeInstanceOf(ReviewEventMinter);
    expect(module.get(ReviewDecisionWriter)).toBeInstanceOf(ReviewDecisionWriter);
    await expect(module.get(ReviewEventMinter).run()).resolves.toBeUndefined();
  });

  it('US-011 AC-10/11: exports claim service and preserves review events service', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, FleetReviewsModule] }).compile();

    expect(module.get(FleetReviewClaimService)).toBeInstanceOf(FleetReviewClaimService);
    expect(module.get(FleetReviewEventsService)).toBeInstanceOf(FleetReviewEventsService);
  });

  it('AC-8: compiles with FleetPrReviewPoller resolvable', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, FleetReviewsModule] }).compile();

    expect(module.get(FleetPrReviewPoller)).toBeInstanceOf(FleetPrReviewPoller);
  });

  it('US-005 AC-9: compiles with CommentCommandEnablerGate resolvable', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, FleetReviewsModule] }).compile();

    expect(module.get(CommentCommandEnablerGate)).toBeInstanceOf(CommentCommandEnablerGate);
    expect(module.get(EnablerGate)).toBeInstanceOf(EnablerGate);
    expect(module.get(FleetPrReviewPass)).toBeInstanceOf(FleetPrReviewPass);
    expect(module.get(ReviewHeadDispatcher)).toBeInstanceOf(ReviewHeadDispatcher);
    expect(module.get<IFleetPrReviewRepository>(FLEET_PR_REVIEW_REPOSITORY)).toBeDefined();
  });

  it('AC-13: compiles with the pass, the gate, the dispatcher and the review repository resolvable', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, FleetReviewsModule] }).compile();

    expect(module.get(FleetPrReviewPass)).toBeInstanceOf(FleetPrReviewPass);
    expect(module.get(EnablerGate)).toBeInstanceOf(EnablerGate);
    expect(module.get(ReviewHeadDispatcher)).toBeInstanceOf(ReviewHeadDispatcher);
    expect(module.get<IFleetPrReviewRepository>(FLEET_PR_REVIEW_REPOSITORY)).toBeDefined();
  });

  it('US-002 AC-12: the module provides the fix follow-up subscriber', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, FleetReviewsModule] }).compile();

    expect(module.get(FixFollowUpSubscriber)).toBeInstanceOf(FixFollowUpSubscriber);
  });

  it('US-004: resolves the per-repo scheduler and the shared dispatch limiter', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, FleetReviewsModule] }).compile();

    expect(module.get(ReviewRepoScheduler)).toBeInstanceOf(ReviewRepoScheduler);
    expect(module.get(ReviewDispatchLimiter)).toBeInstanceOf(ReviewDispatchLimiter);
    // The injected sleep is the production one: a promise that settles after the given delay.
    expect(typeof module.get<ReviewSleep>(REVIEW_SLEEP)).toBe('function');
  });

  it('US-005: registers the GitHub review webhook controller with its collaborators', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, FleetReviewsModule] }).compile();

    // The route has no service of its own: an unregistered controller would be a webhook GitHub posts
    // to and gets a 404 from, so the registration is what this pins.
    expect(module.get(FleetGithubReviewWebhookController)).toBeInstanceOf(FleetGithubReviewWebhookController);
  });

  it('US-006: registers the GitLab review webhook controller in the same module as the scheduler', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, FleetReviewsModule] }).compile();

    // The GitLab intake shares the poller's per-repo single flight, so it must live in this module: a
    // controller registered anywhere else would hand its deliveries to a scheduler nobody else uses.
    expect(module.get(FleetGitlabReviewWebhookController)).toBeInstanceOf(FleetGitlabReviewWebhookController);
    expect(module.get(ReviewRepoScheduler)).toBeInstanceOf(ReviewRepoScheduler);
  });

  it('US-004: the initialized pass binds its own per-repo run to the scheduler', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, FleetReviewsModule] }).compile();
    const scheduler = module.get(ReviewRepoScheduler);
    const bind = vi.spyOn(scheduler, 'bind');

    module.get(FleetPrReviewPass).onModuleInit();

    expect(bind).toHaveBeenCalledTimes(1);
  });

  it('US-004 AC-11: resolves the command service, its authorizer and the command ledger repository', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, FleetReviewsModule] }).compile();

    // The acceptance seam the comment webhooks (US-007/US-008) call. An unregistered service would not
    // fail anywhere else until a delivery arrived, and the ledger repository behind its own token is what
    // the dedup insert needs, so both are pinned here.
    expect(module.get(PrCommandService)).toBeInstanceOf(PrCommandService);
    expect(module.get(PrCommandAuthorizer)).toBeInstanceOf(PrCommandAuthorizer);
    expect(module.get<IFleetPrCommandRepository>(FLEET_PR_COMMAND_REPOSITORY)).toBeDefined();
  });

  it('AC-14: FleetModule imports FleetReviewsModule', () => {
    const imports = Reflect.getMetadata('imports', FleetModule) as unknown[];

    expect(imports).toContain(FleetReviewsModule);
  });

  it('AC-15: FleetReposModule still exports its repository token and now exports FleetReposService', () => {
    const exports = Reflect.getMetadata('exports', FleetReposModule) as unknown[];

    expect(exports).toContain(FLEET_REPO_REPOSITORY);
    expect(exports).toContain(FleetReposService);
  });
});
