import { Controller, Headers, HttpCode, HttpStatus, Inject, Post, Req, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '@nathapp/nestjs-auth';
import { AuthException, JsonResponse, NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { runAsSystem } from '../../action-context/action-context';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { InboundWebhookRequest, signedBytesOf } from '../../webhook-security/inbound-webhook-request';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import { FleetReposService } from '../repos/fleet-repos.service';
import { FleetReviewSettingsService } from '../repos/fleet-review-settings.service';
import { PrCommandService } from './pr-command.service';
import type { PrCommandDelivery } from './pr-command';
import { ReviewRepoScheduler, type ReviewRunHint } from './review-repo-scheduler';
import { effectiveReviewTiming } from './review-timing';
import { verifyHubSignature } from './review-webhook-signature';

/** The `pull_request` actions that mean "there may be a new head to review" (spec §"Webhook intake"). */
const REVIEWED_ACTIONS: ReadonlySet<string> = new Set(['opened', 'reopened', 'synchronize', 'ready_for_review']);

/** The system component id: the second segment of `system.pr-review.dispatch` (action-context rule). */
const COMPONENT = 'pr-review';

/** GitHub PR numbers are positive and FleetPrCommand.prNumber is a PostgreSQL/Prisma Int. */
const MAX_PR_NUMBER = 2_147_483_647;

/** The ack of an accepted delivery. */
interface WebhookAck {
  received: boolean;
}

/** `JsonResponse.Ok` types its payload as `T | T[]`, so the ack answers one object of that union. */
type WebhookAckResponse = JsonResponse<WebhookAck | WebhookAck[]>;

/** What every accepted delivery answers, whatever was done with it. */
const accepted = (): WebhookAckResponse => JsonResponse.Ok<WebhookAck>({ received: true });

/**
 * A JSON object, or null for anything else. The body is whatever the sender posted and the route reads
 * it field by field: a signature proves who sent it, never that it has the shape this route expects.
 */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** `repository.full_name` as the sender wrote it, or null when the delivery carries no such string. */
function fullNameOf(payload: Record<string, unknown>): string | null {
  const fullName = asRecord(payload.repository)?.['full_name'];
  return typeof fullName === 'string' && fullName.length > 0 ? fullName : null;
}

/**
 * The fields needed to accept a comment command, or null when the signed payload is malformed.
 */
function prCommandDeliveryOf(payload: Record<string, unknown>, repoId: string): PrCommandDelivery | null {
  const issue = asRecord(payload['issue']);
  const comment = asRecord(payload['comment']);
  const user = asRecord(comment?.['user']);
  const number = issue?.['number'];
  const commentId = comment?.['id'];
  const body = comment?.['body'];
  const authorLogin = user?.['login'];
  if (asRecord(issue?.['pull_request']) === null) return null;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1 || number > MAX_PR_NUMBER) return null;
  if (typeof commentId !== 'number' || !Number.isSafeInteger(commentId)) return null;
  if (typeof body !== 'string' || body.length === 0) return null;
  if (typeof authorLogin !== 'string' || authorLogin.length === 0) return null;
  return {
    repoId,
    prNumber: number,
    commentId: String(commentId),
    body,
    authorLogin,
    authorIsBot: asRecord(payload['sender'])?.['type'] === 'Bot',
  };
}

/** The PR/head the delivery names, or null when either hint field has an invalid type. */
function reviewHintOf(payload: Record<string, unknown>): ReviewRunHint | null {
  const pullRequest = asRecord(payload.pull_request);
  const number = pullRequest?.['number'];
  const sha = asRecord(pullRequest?.['head'])?.['sha'];
  if (typeof number !== 'number' || !Number.isSafeInteger(number)) return null;
  if (typeof sha !== 'string' || sha.length === 0) return null;
  return { prNumber: number, headSha: sha };
}

/** Whether the delivery came from the App installation the repo row holds. */
function fromStoredInstallation(payload: Record<string, unknown>, repo: FleetRepoRecord): boolean {
  const installationId = asRecord(payload.installation)?.['id'];
  if (typeof installationId !== 'number' || !Number.isSafeInteger(installationId)) return false;
  return repo.githubInstallationId !== null && repo.githubInstallationId === BigInt(installationId);
}

/**
 * US-005 (auto-review-trigger): the GitHub review webhook — the instant trigger's intake.
 *
 * A delivery is GitHub's `pull_request` event for a repo koda registered, signed with the App's
 * webhook secret. The route does one thing with an accepted delivery: it hands the repo to
 * `ReviewRepoScheduler.request`, the same per-repo `runRepo` step the poller takes, and answers 202.
 * Nothing about the pass — what to review, whether the budget allows it, what to claim — is decided
 * here, and nothing is awaited, so GitHub never waits for a review.
 *
 * The order of the answers is the order of what they protect:
 *
 * 1. no `GITHUB_APP_WEBHOOK_SECRET` — 404, the route does not exist in this deployment;
 * 2. a bad `X-Hub-Signature-256` over the signed bytes — 401, before anything about the event;
 * 3. no `X-GitHub-Event` header — 400, an event this route cannot classify;
 * 4. the kill switches (`prReviewEnabled`, `sweepEnabled`) off — 202, nothing done;
 * 5. another event, or another action — 202, nothing done;
 * 6. no repo, another installation, auto-review off, or an `interval` trigger — 202, nothing done;
 * 7. otherwise the hand-off — 202.
 *
 * Everything from step 4 on answers 202 with the same envelope: GitHub retries a non-2xx delivery, and
 * none of these is a delivery GitHub should send again.
 */
@ApiTags('fleet')
@Controller('fleet/webhooks')
export class FleetGithubReviewWebhookController {
  constructor(
    @Inject(FLEET_CFG)
    private readonly fleet: Pick<IFleetConfig, 'githubAppWebhookSecret' | 'prReviewEnabled' | 'sweepEnabled'>,
    private readonly repos: FleetReposService,
    private readonly settings: FleetReviewSettingsService,
    private readonly scheduler: ReviewRepoScheduler,
    private readonly commands: PrCommandService,
  ) {}

  @Post('github')
  @HttpCode(HttpStatus.ACCEPTED)
  @Public()
  @UseGuards(RequiresGuard)
  @Requires('fleet.webhook.ingest')
  @ApiOperation({
    summary: 'Accept a GitHub pull-request delivery and schedule the repo\'s review pass (fleet.webhook.ingest, public)',
  })
  @ApiHeader({
    name: 'x-hub-signature-256',
    required: true,
    description: '`sha256=<hex HMAC-SHA256>` over the raw body, keyed by GITHUB_APP_WEBHOOK_SECRET.',
  })
  @ApiHeader({
    name: 'x-github-event',
    required: true,
    description: 'The GitHub event name; only `pull_request` deliveries with a reviewed action are acted on.',
  })
  @ApiResponse({ status: 202, description: 'Delivery accepted — a review scheduled, or nothing to do for it' })
  @ApiResponse({ status: 400, description: 'No X-GitHub-Event header (checked only after a valid signature)' })
  @ApiResponse({ status: 401, description: 'Invalid or missing X-Hub-Signature-256' })
  @ApiResponse({ status: 404, description: 'GITHUB_APP_WEBHOOK_SECRET is not configured, so this deployment takes no deliveries' })
  handle(
    @Req() request: InboundWebhookRequest,
    @Headers('x-hub-signature-256') signature?: string,
    @Headers('x-github-event') event?: string,
  ): Promise<WebhookAckResponse> {
    return runAsSystem(COMPONENT, () => this.acceptDelivery(request, signature, event));
  }

  private async acceptDelivery(
    request: InboundWebhookRequest,
    signature: string | undefined,
    event: string | undefined,
  ): Promise<WebhookAckResponse> {
    const secret = this.fleet.githubAppWebhookSecret;
    if (secret === null || secret === '') throw new NotFoundAppException({}, 'fleet.webhook');
    // The captured body, never a re-serialization: the signature covers the bytes on the wire.
    if (!verifyHubSignature(signedBytesOf(request), signature, secret)) {
      throw new AuthException({}, 'fleet.webhook');
    }
    // After the signature, so an unsigned caller learns nothing about how this deployment is wired.
    if (event === undefined || event.trim() === '') throw new ValidationAppException({ header: 'x-github-event' }, 'fleet.webhook');

    if (!this.fleet.prReviewEnabled || !this.fleet.sweepEnabled) return accepted();
    const payload = asRecord(request.body);
    if (payload === null) return accepted();

    if (event === 'issue_comment') {
      if (payload['action'] !== 'created') return accepted();
      const fullName = fullNameOf(payload);
      if (fullName === null) return accepted();
      const repo = await this.repos.findGithubRepoByFullName(fullName);
      if (repo === null || !fromStoredInstallation(payload, repo)) return accepted();
      const delivery = prCommandDeliveryOf(payload, repo.id);
      if (delivery === null) return accepted();
      const command = await this.commands.accept(delivery);
      if (command !== null) void this.commands.process(command);
      return accepted();
    }

    if (event !== 'pull_request') return accepted();
    const action = payload['action'];
    if (typeof action !== 'string' || !REVIEWED_ACTIONS.has(action)) return accepted();

    const fullName = fullNameOf(payload);
    if (fullName === null) return accepted();
    const repo = await this.repos.findGithubRepoByFullName(fullName);
    // An unknown repo and a repo with auto-review off are both "nothing to do": this route is the
    // intake of the auto-review feature and nothing else, so it never dispatches on a repo's behalf.
    if (repo === null || !repo.autoReview) return accepted();
    // A second App sharing the secret cannot act on a repo registered to another installation.
    if (!fromStoredInstallation(payload, repo)) return accepted();
    const hint = reviewHintOf(payload);
    if (hint === null) return accepted();
    // The trigger is decided by the repo's own timing and the instance default, by the same function
    // the poller's due rule mirrors: an `interval` repo is left to its next due tick.
    const timing = effectiveReviewTiming(repo, await this.settings.get());
    if (timing.trigger !== 'instant') return accepted();

    // Deliberately not awaited: `request` is the single-flight the poller shares, it never rejects, and
    // GitHub's delivery is answered now rather than after a review.
    void this.scheduler.request(repo.id, hint);
    return accepted();
  }
}
