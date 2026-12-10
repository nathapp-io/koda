import { Controller, Headers, HttpCode, HttpStatus, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '@nathapp/nestjs-auth';
import { AuthException, JsonResponse } from '@nathapp/nestjs-common';
import { runAsSystem } from '../../action-context/action-context';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { InboundWebhookRequest } from '../../webhook-security/inbound-webhook-request';
import { GitLabRepoCredentials } from '../git-broker/gitlab-repo-credentials';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import { FleetReposService } from '../repos/fleet-repos.service';
import { FleetReviewSettingsService } from '../repos/fleet-review-settings.service';
import { ReviewRepoScheduler, type ReviewRunHint } from './review-repo-scheduler';
import { PrCommandService } from './pr-command.service';
import type { PrCommandDelivery } from './pr-command';
import { effectiveReviewTiming } from './review-timing';
import { safeEqualSecret } from './review-webhook-signature';

/** FleetPrCommand.prNumber is stored as a PostgreSQL/Prisma Int. */
const MAX_PR_NUMBER = 2_147_483_647;

/** The `merge_request` actions that mean "there may be a new head to review". */
const REVIEWED_ACTIONS: ReadonlySet<string> = new Set(['open', 'reopen']);

/** The system component id: the second segment of `system.pr-review.dispatch` (action-context rule). */
const COMPONENT = 'pr-review';

/**
 * The fixed secret an unauthenticated delivery is compared against (US-009, REVIEW-SEC-1). A repo that does not
 * exist, or is not a GitLab row, cannot offer the secret the delivery claims to carry, so the comparison would
 * otherwise be skipped entirely — and a caller who times the answer could tell "no such repo" from "wrong
 * token". No repo stores this value, so the comparison always refuses; only its cost matters.
 */
const DUMMY_WEBHOOK_SECRET = 'koda-fleet-gitlab-webhook-no-such-secret';

/** The ack of an accepted delivery. */
interface WebhookAck {
  received: boolean;
}

/** `JsonResponse.Ok` types its payload as `T | T[]`, so the ack answers one object of that union. */
type WebhookAckResponse = JsonResponse<WebhookAck | WebhookAck[]>;

/** What every accepted delivery answers, whatever was done with it. */
const accepted = (): WebhookAckResponse => JsonResponse.Ok<WebhookAck>({ received: true });

/**
 * A JSON object, or null for anything else. The token proves who sent the delivery, never that the
 * body has the shape this route expects: a malformed authenticated delivery is accepted and dropped.
 */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Whether the delivery names a merge request whose head should be reviewed — the GitLab equivalent of
 * GitHub's `opened`/`reopened`/`synchronize`/`ready_for_review`:
 *
 * - `open` and `reopen`: the merge request itself is new to the reviewer;
 * - `update` with `oldrev`: new commits were pushed, which is GitLab's `synchronize`;
 * - `update` with `changes.draft` going from draft to ready, which is `ready_for_review`. GitLab puts
 *   that diff on the update object, so both the payload's `changes` and `object_attributes.changes`
 *   are read — a delivery is not rejected for putting it in the other one.
 */
function isReviewedEvent(payload: Record<string, unknown>): boolean {
  const attributes = asRecord(payload['object_attributes']);
  if (attributes === null) return false;
  const action = attributes['action'];
  if (typeof action !== 'string') return false;
  if (REVIEWED_ACTIONS.has(action)) return true;
  if (action !== 'update') return false;
  const oldrev = attributes['oldrev'];
  if (typeof oldrev === 'string' && oldrev.length > 0) return true;
  return leftDraft(payload) || leftDraft(attributes);
}

/** Whether this update's `changes.draft` says the merge request stopped being a draft. */
function leftDraft(source: Record<string, unknown>): boolean {
  const draft = asRecord(asRecord(source['changes'])?.['draft']);
  return draft?.['previous'] === true && draft['current'] === false;
}

/** The fields needed to accept a merge-request note command, or null for a malformed delivery. */
function prCommandDeliveryOf(payload: Record<string, unknown>, repoId: string): PrCommandDelivery | null {
  const attributes = asRecord(payload['object_attributes']);
  const mergeRequest = asRecord(payload['merge_request']);
  const user = asRecord(payload['user']);
  const iid = mergeRequest?.['iid'];
  const commentId = attributes?.['id'];
  const body = attributes?.['note'];
  const authorLogin = user?.['username'];
  if (attributes?.['noteable_type'] !== 'MergeRequest') return null;
  if (typeof iid !== 'number' || !Number.isSafeInteger(iid) || iid < 1 || iid > MAX_PR_NUMBER) return null;
  if (typeof commentId !== 'number' || !Number.isSafeInteger(commentId)) return null;
  if (typeof body !== 'string' || body.length === 0) return null;
  if (typeof authorLogin !== 'string' || authorLogin.length === 0) return null;
  return { repoId, prNumber: iid, commentId: String(commentId), body, authorLogin, authorIsBot: false };
}

/**
 * The merge request the delivery names, or null when it carries nothing to hand off. The hint only
 * makes the pass re-list once for that head, so a delivery without one has nothing to say.
 */
function reviewHintOf(payload: Record<string, unknown>): ReviewRunHint | null {
  const attributes = asRecord(payload['object_attributes']);
  const iid = attributes?.['iid'];
  const sha = asRecord(attributes?.['last_commit'])?.['id'];
  if (typeof iid !== 'number' || !Number.isSafeInteger(iid)) return null;
  if (typeof sha !== 'string' || sha.length === 0) return null;
  return { prNumber: iid, headSha: sha };
}

/**
 * US-006 (auto-review-trigger): the GitLab review webhook — the instant trigger's GitLab intake.
 *
 * A repo's GitLab hook is pasted by hand (koda cannot register one for a repo on an arbitrary
 * instance), so the delivery is authenticated by the secret koda generated for that repo and the admin
 * copied into GitLab's "Secret token" field. GitLab sends it back verbatim in `X-Gitlab-Token`, so the
 * comparison is a constant-time equality rather than an HMAC over the body.
 *
 * The route does one thing with an accepted delivery: it hands the repo to `ReviewRepoScheduler.request`,
 * the same per-repo `runRepo` step the poller takes, and answers 202. Nothing is awaited, so GitLab
 * never waits for a review.
 *
 * The order of the answers is the order of what they protect:
 *
 * 1. anything that cannot authenticate the delivery — an unknown repo id, a row that is not GitLab, no
 *    stored secret, a secret this deployment cannot decrypt, a wrong or absent `X-Gitlab-Token` — is
 *    the same 401, so a caller learns nothing about which repos exist or which of them have a secret;
 * 2. the kill switches (`prReviewEnabled`, `sweepEnabled`) off — 202, nothing done;
 * 3. another `object_kind`, or another action — 202, nothing done;
 * 4. auto-review off, or an `interval` trigger — 202, nothing done;
 * 5. otherwise the hand-off — 202.
 *
 * Everything from step 2 on answers 202 with the same envelope: GitLab retries a non-2xx delivery, and
 * none of these is a delivery GitLab should send again. The `X-Gitlab-Event` header is not read: the
 * body says what the delivery is, and a route that trusted the header would act on a claim.
 */
@ApiTags('fleet')
@Controller('fleet/webhooks')
export class FleetGitlabReviewWebhookController {
  constructor(
    @Inject(FLEET_CFG)
    private readonly fleet: Pick<IFleetConfig, 'prReviewEnabled' | 'sweepEnabled'>,
    private readonly repos: FleetReposService,
    private readonly settings: FleetReviewSettingsService,
    /** The only reader of the stored secret: the ciphertext never leaves the credential store. */
    private readonly credentials: GitLabRepoCredentials,
    private readonly scheduler: ReviewRepoScheduler,
    private readonly commands: PrCommandService,
  ) {}

  @Post('gitlab/:repoId')
  @HttpCode(HttpStatus.ACCEPTED)
  @Public()
  @UseGuards(RequiresGuard)
  @Requires('fleet.webhook.ingest')
  @ApiOperation({
    summary: 'Accept a GitLab merge-request delivery and schedule the repo\'s review pass (fleet.webhook.ingest, public)',
  })
  @ApiParam({ name: 'repoId', required: true, schema: { type: 'string' }, description: 'The fleet repo the hook belongs to' })
  @ApiHeader({
    name: 'x-gitlab-token',
    required: true,
    description: 'The secret token pasted into the repo\'s GitLab hook, compared with the stored webhook secret.',
  })
  @ApiResponse({ status: 202, description: 'Delivery accepted — a review scheduled, or nothing to do for it' })
  @ApiResponse({ status: 401, description: 'The delivery does not authenticate: no such repo, no stored secret, or a wrong X-Gitlab-Token' })
  handle(
    @Req() request: InboundWebhookRequest,
    @Param('repoId') repoId: string,
    @Headers('x-gitlab-token') token?: string,
  ): Promise<WebhookAckResponse> {
    return runAsSystem(COMPONENT, () => this.acceptDelivery(request, repoId, token));
  }

  private async acceptDelivery(
    request: InboundWebhookRequest,
    repoId: string,
    token: string | undefined,
  ): Promise<WebhookAckResponse> {
    const repo = await this.authenticatedRepo(repoId, token);
    if (!this.fleet.prReviewEnabled || !this.fleet.sweepEnabled) return accepted();

    const payload = asRecord(request.body);
    if (payload === null) return accepted();

    if (payload['object_kind'] === 'note') {
      const delivery = prCommandDeliveryOf(payload, repo.id);
      if (delivery === null) return accepted();
      const command = await this.commands.accept(delivery);
      if (command !== null) void this.commands.process(command);
      return accepted();
    }

    if (payload['object_kind'] !== 'merge_request') return accepted();
    if (!isReviewedEvent(payload)) return accepted();

    // An auto-review repo on its own timing or the instance default, by the same function the
    // poller's due rule mirrors: an `interval` repo is left to its next due tick.
    if (!repo.autoReview) return accepted();
    const timing = effectiveReviewTiming(repo, await this.settings.get());
    if (timing.trigger !== 'instant') return accepted();
    const hint = reviewHintOf(payload);
    if (hint === null) return accepted();

    // Deliberately not awaited: `request` is the single-flight the poller shares, it never rejects, and
    // the delivery is answered now rather than after a review.
    void this.scheduler.request(repo.id, hint);
    return accepted();
  }

  /**
   * The repo this delivery belongs to, or a 401. Every way of failing to authenticate is the same answer, in
   * the same order: the row has to be a GitLab one, its stored secret has to decrypt, and the header has to be
   * that secret.
   *
   * US-009 (REVIEW-SEC-1): every refusal also makes one constant-time comparison, against the repo's secret when
   * there is one and against a fixed dummy secret when there is not, so no refusal is measurably cheaper than
   * another. A caller cannot learn which repo ids exist, or which of them are GitLab rows, by timing the 401.
   */
  private async authenticatedRepo(repoId: string, token: string | undefined): Promise<FleetRepoRecord> {
    const repo = await this.repos.findAutoReviewRepo(repoId);
    if (repo === null || repo.provider !== 'gitlab') throw this.refuse(token);
    const secret = await this.credentials.readWebhookSecret(repo.id);
    if (secret === null) throw this.refuse(token);
    // The comparison is made whatever the header holds — an absent one is compared as the empty string — so
    // "no header" and "wrong header" cost the same.
    const matches = safeEqualSecret(secret, token ?? '');
    if (!matches || token === undefined) throw new AuthException({}, 'fleet.gitlabWebhook');
    return repo;
  }

  /** The one 401 of a delivery that does not authenticate, after the comparison every such refusal makes. */
  private refuse(token: string | undefined): AuthException {
    safeEqualSecret(DUMMY_WEBHOOK_SECRET, token ?? '');
    return new AuthException({}, 'fleet.gitlabWebhook');
  }
}
