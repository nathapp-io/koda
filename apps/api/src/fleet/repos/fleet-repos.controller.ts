import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiResponse, ApiTags, type SchemaObject } from '@nestjs/swagger';
import { JsonResponse } from '@nathapp/nestjs-common';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import { ApprovalRedeemHeader } from '../../approvals/route/approval-redeem-header.decorator';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { FLEET_REPO_ROUTE_VARIANTS } from './fleet-repo-route.commands';
import { parseQuery, toPageResult } from '../../common/dto/koda-page.query';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { FleetReposService } from './fleet-repos.service';
import { CreateFleetRepoDto } from './dto/create-fleet-repo.dto';
import { FleetRepoDto, RuleOverrideDto } from './dto/fleet-repo.dto';
import { ListFleetReposQuery } from './dto/list-fleet-repos.query';
import { RepoCheckResultDto } from './dto/repo-check-result.dto';
import { UpdateAutoReviewDto } from './dto/update-auto-review.dto';
import { UpdateCommentCommandsDto } from './dto/update-comment-commands.dto';
import { UpdateFixChecksDto } from './dto/update-fix-checks.dto';
import { UpdateFixUnprotectedDto } from './dto/update-fix-unprotected.dto';
import { UpdateMissionMergeDto } from './dto/update-mission-merge.dto';
import { UpdateCiRerunDto } from './dto/update-ci-rerun.dto';
import { UpdateReleaseWatchDto } from './dto/update-release-watch.dto';
import { assertRotationGiven, UpdateGitlabCredentialsDto } from './dto/update-gitlab-credentials.dto';
import { GitlabWebhookSecretDto } from './dto/gitlab-webhook-secret.dto';
import { validateRuleOverride } from './rule-override';

/**
 * The body of `PUT /fleet/repos/:id/rule-override`. It is documented rather than declared as a
 * DTO class, because the body is not validated by the pipe: the pure validator owns it, so the
 * rules it refuses are the ones the route and the service both answer.
 */
const RULE_OVERRIDE_BODY: SchemaObject = {
  type: 'object',
  required: ['rules'],
  properties: {
    rules: {
      type: 'array',
      items: {
        type: 'object',
        required: ['path', 'content'],
        properties: { path: { type: 'string' }, content: { type: 'string' } },
      },
    },
    rulesMode: { type: 'string', enum: ['merge', 'replace'] },
    context: {
      type: 'object',
      nullable: true,
      required: ['content'],
      properties: { content: { type: 'string' }, mode: { type: 'string', enum: ['append', 'replace'] } },
    },
  },
};

/**
 * Fleet S1: the repo admin routes, migrated onto permission keys by permissions P1d (US-008). Each key
 * is a global one, checked with no project, so only a global grant passes — which is what
 * `@RequiredPermission('ADMIN')` meant here.
 */
@ApiTags('fleet')
@ApiBearerAuth()
@Controller('fleet/repos')
export class FleetReposController {
  constructor(
    private readonly repos: FleetReposService,
    private readonly routeGate: ApprovalRouteGate,
  ) {}

  @Get()
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.read')
  @ApiOperation({ summary: 'List fleet repos (fleet.repo.read, global)' })
  @ApiResponse({ status: 200, description: 'Page of FleetRepoDto' })
  @ApiResponse({ status: 403, description: 'fleet.repo.read is missing globally' })
  async list(@Query() rawQuery: ListFleetReposQuery) {
    const { current, size } = parseQuery(ListFleetReposQuery, rawQuery);
    return JsonResponse.Ok(toPageResult(await this.repos.list({}, { current, size })));
  }

  @Post()
  @HttpCode(201)
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.create')
  @ApprovalGated({ redeem: true })
  @ApiOperation({ summary: 'Register a repo for fleet dispatch after proving koda can broker git access (fleet.repo.create, global)' })
  @ApiResponse({ status: 201, type: FleetRepoDto })
  @ApiResponse({ status: 400, description: 'The body is not valid: a GitHub repo carries no GitLab field, a GitLab repo needs both tokens' })
  @ApiResponse({ status: 403, description: 'fleet.repo.create is missing globally' })
  @ApiResponse({ status: 409, description: 'Already registered' })
  @ApiResponse({ status: 422, description: 'Forge check failed: { reason }' })
  async create(@Body() dto: CreateFleetRepoDto, @ApprovalRedeemHeader() redeem?: string) {
    const outcome = await this.routeGate.run<FleetRepoDto>({
      key: 'fleet.repo.create',
      variant: FLEET_REPO_ROUTE_VARIANTS.create,
      projectId: null,
      input: dto,
      // US-004: a GitLab body carries the tokens, so its approval request is redeemed by the
      // requester repeating the call with them; a GitHub body has nothing to redeem.
      ...(redeem === undefined ? {} : { redeem }),
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Post(':id/check')
  @HttpCode(200)
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.check')
  @ApprovalGated()
  @ApiOperation({ summary: 'Re-run the forge check for a registered repo (fleet.repo.check, global)' })
  @ApiResponse({ status: 200, type: RepoCheckResultDto })
  @ApiResponse({ status: 403, description: 'fleet.repo.check is missing globally' })
  @ApiResponse({ status: 404, description: 'No such repo' })
  async check(@Param('id') id: string) {
    const outcome = await this.routeGate.run<RepoCheckResultDto>({
      key: 'fleet.repo.check',
      variant: FLEET_REPO_ROUTE_VARIANTS.check,
      projectId: null,
      input: { id },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Patch(':id/auto-review')
  @HttpCode(200)
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.review.configure')
  @ApprovalGated()
  @ApiOperation({ summary: 'Configure auto-review for a registered repo (fleet.repo.review.configure, global)' })
  @ApiResponse({ status: 200, type: FleetRepoDto })
  @ApiResponse({ status: 403, description: 'fleet.repo.review.configure is missing globally' })
  @ApiResponse({ status: 404, description: 'No such repo' })
  @ApiResponse({ status: 422, description: 'Auto-review cannot be configured: { reason }' })
  async configureAutoReview(@Param('id') id: string, @Body() dto: UpdateAutoReviewDto) {
    const outcome = await this.routeGate.run<FleetRepoDto>({
      key: 'fleet.repo.review.configure',
      variant: FLEET_REPO_ROUTE_VARIANTS.autoReview,
      projectId: null,
      input: { id, patch: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  /**
   * PR comment commands US-002: the repo's own comment-command switch — whether `/koda review` and
   * `/koda fix` in a pull request comment are accepted here. Off by default, and its own switch: it
   * never moves `autoReview`. It holds the same key as the auto-review write, because the permission
   * that configures review for a repo configures its comment commands too, and enabling records the
   * caller as the principal the commands will run on behalf of.
   */
  @Patch(':id/comment-commands')
  @HttpCode(200)
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.review.configure')
  @ApprovalGated()
  @ApiOperation({ summary: 'Configure PR comment commands for a registered repo (fleet.repo.review.configure, global)' })
  @ApiResponse({ status: 200, type: FleetRepoDto })
  @ApiResponse({ status: 400, description: 'The body is not valid: { enabled } is required and must be a boolean' })
  @ApiResponse({ status: 403, description: 'fleet.repo.review.configure is missing globally' })
  @ApiResponse({ status: 404, description: 'No such repo' })
  async configureCommentCommands(@Param('id') id: string, @Body() dto: UpdateCommentCommandsDto) {
    const outcome = await this.routeGate.run<FleetRepoDto>({
      key: 'fleet.repo.review.configure',
      variant: FLEET_REPO_ROUTE_VARIANTS.commentCommands,
      projectId: null,
      input: { id, patch: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Patch(':id/fix-checks')
  @HttpCode(200)
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.review.configure')
  @ApprovalGated()
  @ApiOperation({ summary: 'Allow FIX on detected checks for a registered repo (fleet.repo.review.configure, global)' })
  @ApiResponse({ status: 200, type: FleetRepoDto })
  @ApiResponse({ status: 403, description: 'fleet.repo.review.configure is missing globally' })
  @ApiResponse({ status: 404, description: 'No such repo' })
  @ApiResponse({ status: 422, description: 'Detected checks cannot be trusted for this repo: { reason }' })
  async configureFixChecks(@Param('id') id: string, @Body() dto: UpdateFixChecksDto) {
    const outcome = await this.routeGate.run<FleetRepoDto>({
      key: 'fleet.repo.review.configure',
      variant: FLEET_REPO_ROUTE_VARIANTS.fixChecks,
      projectId: null,
      input: { id, patch: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Patch(':id/fix-unprotected')
  @HttpCode(200)
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.fix.unprotected')
  @ApprovalGated()
  @ApiOperation({ summary: 'Allow FIX on an unprotected default branch for a registered repo (fleet.repo.fix.unprotected, global)' })
  @ApiResponse({ status: 200, type: FleetRepoDto })
  @ApiResponse({ status: 403, description: 'fleet.repo.fix.unprotected is missing globally' })
  @ApiResponse({ status: 404, description: 'No such repo' })
  @ApiResponse({ status: 422, description: 'The override cannot be enabled for this repo: { reason }' })
  async configureFixUnprotected(@Param('id') id: string, @Body() dto: UpdateFixUnprotectedDto) {
    const outcome = await this.routeGate.run<FleetRepoDto>({
      key: 'fleet.repo.fix.unprotected',
      variant: FLEET_REPO_ROUTE_VARIANTS.fixUnprotected,
      projectId: null,
      input: { id, patch: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  /**
   * US-002 (missions merge): the repo's mission-merge switch — whether koda may merge a mission's
   * checkpoint when every other gate is met. Off by default and read again for every merge, so
   * switching it off stops merges at once. It holds its own critical key, so an agent's request waits
   * for a person whatever policy the agent has.
   */
  @Patch(':id/mission-merge')
  @HttpCode(200)
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.mission.merge')
  @ApprovalGated()
  @ApiOperation({ summary: 'Allow koda to merge a mission\'s checkpoint for a registered repo (fleet.repo.mission.merge, global)' })
  @ApiResponse({ status: 200, type: FleetRepoDto })
  @ApiResponse({ status: 400, description: 'The body is not valid: { enabled } is required and must be a boolean' })
  @ApiResponse({ status: 403, description: 'fleet.repo.mission.merge is missing globally' })
  @ApiResponse({ status: 404, description: 'No such repo' })
  @ApiResponse({ status: 422, description: 'Mission merging cannot be allowed for this repo: { reason }' })
  async configureMissionMerge(@Param('id') id: string, @Body() dto: UpdateMissionMergeDto) {
    const outcome = await this.routeGate.run<FleetRepoDto>({
      key: 'fleet.repo.mission.merge',
      variant: FLEET_REPO_ROUTE_VARIANTS.missionMerge,
      projectId: null,
      input: { id, patch: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  /**
   * Operator CI rerun (US-002): the repo's automatic CI rerun switch — whether koda may rerun the
   * failed jobs of a pull request's timed-out run. Off by default and read again for every poll, so
   * switching it off stops reruns at once; the runs the repo stores stay. It holds its own critical
   * key, so an agent's request waits for a person whatever policy the agent has.
   */
  @Patch(':id/ci-rerun')
  @HttpCode(200)
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.ci.rerun')
  @ApprovalGated()
  @ApiOperation({ summary: 'Allow koda to rerun timed-out CI runs of a registered repo (fleet.repo.ci.rerun, global)' })
  @ApiResponse({ status: 200, type: FleetRepoDto })
  @ApiResponse({ status: 400, description: 'The body is not valid: { enabled } is required and must be a boolean' })
  @ApiResponse({ status: 403, description: 'fleet.repo.ci.rerun is missing globally' })
  @ApiResponse({ status: 404, description: 'No such repo' })
  @ApiResponse({ status: 422, description: 'CI rerun cannot be allowed for this repo: { reason }' })
  async configureCiRerun(@Param('id') id: string, @Body() dto: UpdateCiRerunDto) {
    const outcome = await this.routeGate.run<FleetRepoDto>({
      key: 'fleet.repo.ci.rerun',
      variant: FLEET_REPO_ROUTE_VARIANTS.ciRerun,
      projectId: null,
      input: { id, patch: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  /**
   * Operator release watch (US-003): the repo's release-watch switch and the number of days its
   * checks wait — whether koda reports the commits that wait too long for a stable release and the
   * environments that run an older one. Off by default and read again for every pass, so switching
   * it off stops the reports at once; koda never releases or deploys anything. It holds its own key,
   * high risk from its `fleet.repo.` prefix, so an agent's request waits for an approval.
   */
  @Patch(':id/release-watch')
  @HttpCode(200)
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.release.watch')
  @ApprovalGated()
  @ApiOperation({ summary: 'Watch the releases of a registered repo (fleet.repo.release.watch, global)' })
  @ApiResponse({ status: 200, type: FleetRepoDto })
  @ApiResponse({ status: 400, description: 'The body is not valid: { enabled } is required and must be a boolean, days is a whole number from 1 to 90' })
  @ApiResponse({ status: 403, description: 'fleet.repo.release.watch is missing globally' })
  @ApiResponse({ status: 404, description: 'No such repo' })
  @ApiResponse({ status: 422, description: 'Release watching cannot be allowed for this repo: { reason }' })
  async configureReleaseWatch(@Param('id') id: string, @Body() dto: UpdateReleaseWatchDto) {
    const outcome = await this.routeGate.run<FleetRepoDto>({
      key: 'fleet.repo.release.watch',
      variant: FLEET_REPO_ROUTE_VARIANTS.releaseWatch,
      projectId: null,
      input: { id, patch: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  /**
   * US-005 (GitLab parity F1): rotate either or both of a repo's stored GitLab tokens.
   *
   * The route is one of the two secret-bearing repo writes, so it is approval-gated *and* redeeming:
   * an approval request never stores a token (`redeem.redact` replaces it), and the requester redeems
   * the approval by repeating the call with the token it actually wants stored.
   *
   * A body that names no token is refused here, before the gate: an approval request for a no-op
   * rotation could only ever be a mistake, so it is never opened. The same goes for a repo that is
   * not there and a repo that is not a GitLab repo.
   */
  @Patch(':id/gitlab-credentials')
  @HttpCode(200)
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.credentials.update')
  @ApprovalGated({ redeem: true })
  @ApiOperation({ summary: 'Rotate the GitLab tokens of a registered repo (fleet.repo.credentials.update, global)' })
  @ApiResponse({ status: 200, type: FleetRepoDto })
  @ApiResponse({ status: 400, description: 'The body names no token, or the repo is not a GitLab repo' })
  @ApiResponse({ status: 403, description: 'fleet.repo.credentials.update is missing globally' })
  @ApiResponse({ status: 404, description: 'No such repo' })
  @ApiResponse({ status: 422, description: 'The new token was refused: { reason }' })
  async rotateGitlabCredentials(
    @Param('id') id: string,
    @Body() dto: UpdateGitlabCredentialsDto,
    @ApprovalRedeemHeader() redeem?: string,
  ) {
    assertRotationGiven(dto);
    await this.repos.assertRotatableGitlabRepo(id);
    const outcome = await this.routeGate.run<FleetRepoDto>({
      key: 'fleet.repo.credentials.update',
      variant: FLEET_REPO_ROUTE_VARIANTS.gitlabCredentials,
      projectId: null,
      input: { id, patch: dto },
      ...(redeem === undefined ? {} : { redeem }),
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  /**
   * US-006 (auto-review-trigger): the GitLab webhook URL and a fresh secret for it.
   *
   * The secret is a redeemable write: an approval request stores no result, so approving releases the
   * request and the requester redeems it by repeating the call — the redemption's answer is the only
   * place the plaintext secret exists. Nothing here calls the forge: a webhook secret is generated
   * locally, so the route's 400s are answered before any request could be opened.
   */
  @Post(':id/gitlab-webhook-secret')
  @HttpCode(200)
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.credentials.update')
  @ApprovalGated({ redeem: true })
  @ApiOperation({ summary: 'Create or replace the GitLab webhook secret of a registered repo (fleet.repo.credentials.update, global)' })
  @ApiResponse({ status: 200, type: GitlabWebhookSecretDto, description: 'The delivery URL and the new secret, which is answered once' })
  @ApiResponse({ status: 400, description: 'The repo is not a GitLab repo, has no stored credential, or no public webhook URL is configured' })
  @ApiResponse({ status: 403, description: 'fleet.repo.credentials.update is missing globally' })
  @ApiResponse({ status: 404, description: 'No such repo' })
  @ApiResponse({ status: 422, description: 'VCS_ENCRYPTION_KEY is not configured, so no secret can be stored' })
  async regenerateGitlabWebhookSecret(@Param('id') id: string, @ApprovalRedeemHeader() redeem?: string) {
    await this.repos.assertGitlabWebhookSecretRoute(id);
    const outcome = await this.routeGate.run<GitlabWebhookSecretDto>({
      key: 'fleet.repo.credentials.update',
      variant: FLEET_REPO_ROUTE_VARIANTS.gitlabWebhookSecret,
      projectId: null,
      input: { id },
      ...(redeem === undefined ? {} : { redeem }),
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  /**
   * The repo's rule override (#370): the rule files and the optional context its jobs run with.
   * The read hands out the rule bodies, so it asks the same key the write does, but it is not
   * approval-gated: an approval releases a write, not a read.
   */
  @Get(':id/rule-override')
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.rules.configure')
  @ApiOperation({ summary: 'Read the rule override of a registered repo (fleet.repo.rules.configure, global)' })
  @ApiResponse({ status: 200, type: RuleOverrideDto })
  @ApiResponse({ status: 403, description: 'fleet.repo.rules.configure is missing globally' })
  @ApiResponse({ status: 404, description: 'No such repo' })
  async getRuleOverride(@Param('id') id: string) {
    return JsonResponse.Ok(await this.repos.getRuleOverride(id));
  }

  /**
   * Stores the repo's rule override. The body is validated before the approval gate, so an
   * invalid body answers 400 and never becomes an approval request; the service validates again
   * when the approved request runs.
   */
  @Put(':id/rule-override')
  @HttpCode(200)
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.rules.configure')
  @ApprovalGated()
  @ApiOperation({ summary: 'Set the rule override of a registered repo (fleet.repo.rules.configure, global)' })
  @ApiBody({ schema: RULE_OVERRIDE_BODY })
  @ApiResponse({ status: 200, type: FleetRepoDto })
  @ApiResponse({ status: 400, description: 'The rule override is not valid: { reason }' })
  @ApiResponse({ status: 403, description: 'fleet.repo.rules.configure is missing globally' })
  @ApiResponse({ status: 404, description: 'No such repo' })
  async setRuleOverride(@Param('id') id: string, @Body() body: unknown) {
    validateRuleOverride(body);
    // The repo has to be there before the gate opens a request for it: a request for a repo that
    // does not exist could only fail when it runs.
    await this.repos.assertRepoExists(id);
    const outcome = await this.routeGate.run<FleetRepoDto>({
      key: 'fleet.repo.rules.configure',
      variant: FLEET_REPO_ROUTE_VARIANTS.ruleOverrideSet,
      projectId: null,
      input: { id, body },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  /** Removes the repo's rule override. */
  @Delete(':id/rule-override')
  @HttpCode(200)
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.rules.configure')
  @ApprovalGated()
  @ApiOperation({ summary: 'Clear the rule override of a registered repo (fleet.repo.rules.configure, global)' })
  @ApiResponse({ status: 200, type: FleetRepoDto })
  @ApiResponse({ status: 403, description: 'fleet.repo.rules.configure is missing globally' })
  @ApiResponse({ status: 404, description: 'No such repo' })
  async clearRuleOverride(@Param('id') id: string) {
    // The repo has to be there before the gate opens a request for it: a request for a repo that
    // does not exist could only fail when it runs.
    await this.repos.assertRepoExists(id);
    const outcome = await this.routeGate.run<FleetRepoDto>({
      key: 'fleet.repo.rules.configure',
      variant: FLEET_REPO_ROUTE_VARIANTS.ruleOverrideClear,
      projectId: null,
      input: { id },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Delete(':id')
  @HttpCode(204)
  @UseGuards(RequiresGuard)
  @Requires('fleet.repo.delete')
  @ApprovalGated()
  @ApiOperation({ summary: 'Unregister a fleet repo (fleet.repo.delete, global)' })
  @ApiResponse({ status: 403, description: 'fleet.repo.delete is missing globally' })
  async remove(@Param('id') id: string): Promise<void> {
    const outcome = await this.routeGate.run<null>({
      key: 'fleet.repo.delete',
      variant: FLEET_REPO_ROUTE_VARIANTS.delete,
      projectId: null,
      input: { id },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return undefined;
  }
}
