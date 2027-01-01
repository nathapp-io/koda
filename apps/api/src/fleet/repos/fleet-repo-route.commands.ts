import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import { parseBody } from '../../approvals/route/parse-body';
import { parseRouteInput } from '../../approvals/route/parse-route-input';
import { redactSecret } from '../../approvals/route/redact-secret';
import { routeCommand } from '../../approvals/route/route-command';
import { ActorPrincipalLoader } from '../../auth/principal/actor-principal.loader';
import { FleetReposService } from './fleet-repos.service';
import { FleetReviewSettingsService } from './fleet-review-settings.service';
import { CreateFleetRepoDto } from './dto/create-fleet-repo.dto';
import { FleetRepoDto } from './dto/fleet-repo.dto';
import { FleetReviewSettingsDto, UpdateReviewSettingsDto } from './dto/review-settings.dto';
import { RepoCheckResultDto } from './dto/repo-check-result.dto';
import { UpdateAutoReviewDto } from './dto/update-auto-review.dto';
import { UpdateCommentCommandsDto } from './dto/update-comment-commands.dto';
import { UpdateFixChecksDto } from './dto/update-fix-checks.dto';
import { UpdateFixUnprotectedDto } from './dto/update-fix-unprotected.dto';
import { UpdateMissionMergeDto } from './dto/update-mission-merge.dto';
import { UpdateCiRerunDto } from './dto/update-ci-rerun.dto';
import { UpdateReleaseWatchDto } from './dto/update-release-watch.dto';
import { UpdateGitlabCredentialsDto } from './dto/update-gitlab-credentials.dto';
import { GitlabWebhookSecretDto } from './dto/gitlab-webhook-secret.dto';
import { validateRuleOverride } from './rule-override';

export const FLEET_REPO_ROUTE_VARIANTS = {
  create: 'rest:fleet-repos.create',
  delete: 'rest:fleet-repos.delete',
  check: 'rest:fleet-repos.check',
  autoReview: 'rest:fleet-repos.auto-review',
  /** US-002 (PR comment commands): the repo's own comment-command switch. */
  commentCommands: 'rest:fleet-repos.comment-commands',
  fixChecks: 'rest:fleet-repos.fix-checks',
  fixUnprotected: 'rest:fleet-repos.fix-unprotected',
  /** US-002 (missions merge): the repo's mission-merge switch, under its own critical key. */
  missionMerge: 'rest:fleet-repos.mission-merge',
  /** US-002 (operator-ci-rerun): the repo's automatic CI rerun switch, its own critical key. */
  ciRerun: 'rest:fleet-repos.ci-rerun',
  /** US-003 (operator-release-watch): the repo's release-watch switch and the days it waits. */
  releaseWatch: 'rest:fleet-repos.release-watch',
  gitlabCredentials: 'rest:fleet-repos.gitlab-credentials',
  /** US-006: the GitLab webhook secret, whose redemption is the one answer that carries it. */
  gitlabWebhookSecret: 'rest:fleet-repos.gitlab-webhook-secret',
  ruleOverrideSet: 'rest:fleet-repos.rule-override.set',
  ruleOverrideClear: 'rest:fleet-repos.rule-override.clear',
  /** US-002: the instance-wide review timing, whose route has no id at all. */
  reviewSettings: 'rest:fleet-repos.review-settings',
} as const;

/**
 * US-002: the review-settings route's frozen input. The body is handed over as `{ settings }`, the
 * way the instance-security routes hand theirs over, so the command owns its validation and a body
 * the pipe would refuse is refused here too.
 */
interface ReviewSettingsInput {
  settings: UpdateReviewSettingsDto;
}

/** The `{ id, patch }` input the auto-review route freezes: an id-addressed write with a body. */
interface AutoReviewInput {
  id: string;
  patch: UpdateAutoReviewDto;
}

/** The same `{ id, patch }` shape for the comment-command switch (PR comment commands US-002). */
interface CommentCommandsInput {
  id: string;
  patch: UpdateCommentCommandsDto;
}

/** The same `{ id, patch }` shape for the fix-checks route (fleet FIX US-001). */
interface FixChecksInput {
  id: string;
  patch: UpdateFixChecksDto;
}

/** The same `{ id, patch }` shape for the fix-unprotected override route. */
interface FixUnprotectedInput {
  id: string;
  patch: UpdateFixUnprotectedDto;
}

/** The same `{ id, patch }` shape for the mission-merge route (missions merge US-002). */
interface MissionMergeInput {
  id: string;
  patch: UpdateMissionMergeDto;
}

/** The same `{ id, patch }` shape for the automatic CI rerun switch (operator-ci-rerun US-002). */
interface CiRerunInput {
  id: string;
  patch: UpdateCiRerunDto;
}

/** The same `{ id, patch }` shape for the release-watch switch (operator-release-watch US-003). */
interface ReleaseWatchInput {
  id: string;
  patch: UpdateReleaseWatchDto;
}

/** The same `{ id, patch }` shape for the GitLab credential rotation (US-005). */
interface GitlabCredentialsInput {
  id: string;
  patch: UpdateGitlabCredentialsDto;
}

/**
 * The rule-override set route's frozen input (#370): the repo id and the raw body. The body is
 * validated by the pure validator, both here (so a frozen input that cannot run is refused
 * before it does) and again in the service when the approved request runs.
 */
interface RuleOverrideSetInput {
  id: string;
  body: unknown;
}

@Injectable()
export class FleetRepoRouteCommands implements OnModuleInit {
  constructor(
    private readonly commands: ApprovalCommandRegistry,
    private readonly repos: FleetReposService,
    private readonly loader: ActorPrincipalLoader,
    /** US-002: the instance-wide review timing behind the settings route. */
    private readonly settings: FleetReviewSettingsService,
  ) {}

  onModuleInit(): void {
    // US-004: the create body carries the two tokens when it names a GitLab repo, so `redeem.redact`
    // replaces them with the marker: neither the approval request row nor the hash a redemption
    // compares against ever holds a token. The request redeems only when the redaction removed
    // something, so a GitHub body — which carries no token at all — keeps the ordinary flow: an
    // approved request registers the repo, as it always did.
    this.commands.register(routeCommand<CreateFleetRepoDto, FleetRepoDto>({
      key: 'fleet.repo.create', variant: FLEET_REPO_ROUTE_VARIANTS.create,
      parse: (input) => parseBody(CreateFleetRepoDto, input),
      redeem: { redact: (input) => redactGitLabTokens(input), onlyWhenRedacted: true },
      prepare: (principal, input) => this.repos.prepareCreate(principal.id, input),
      run: (principal, input) => this.repos.create(principal.id, input),
      toResult: (result) => result,
    }, this.loader));
    this.commands.register(routeCommand<{ id: string }, null>({
      key: 'fleet.repo.delete', variant: FLEET_REPO_ROUTE_VARIANTS.delete,
      parse: (input) => parseRouteInput(input, ['id']),
      run: async (principal, input) => {
        await this.repos.remove(principal.id, input.id);
        return null;
      },
    }, this.loader));
    this.commands.register(routeCommand<{ id: string }, RepoCheckResultDto>({
      key: 'fleet.repo.check', variant: FLEET_REPO_ROUTE_VARIANTS.check,
      parse: (input) => parseRouteInput(input, ['id']),
      prepare: (_principal, input) => this.repos.prepareCheck(input.id),
      run: (_principal, input) => this.repos.check(input.id),
      toResult: (result) => result,
    }, this.loader));
    this.commands.register(routeCommand<AutoReviewInput, FleetRepoDto>({
      key: 'fleet.repo.review.configure', variant: FLEET_REPO_ROUTE_VARIANTS.autoReview,
      parse: (input) => {
        const { id } = parseRouteInput(input, ['id']);
        return { id, patch: parseBody(UpdateAutoReviewDto, (input as { patch?: unknown }).patch) };
      },
      run: (principal, input) => this.repos.configureAutoReview(principal, input.id, input.patch),
      toResult: (result) => result,
    }, this.loader));
    // PR comment commands US-002: the repo's own comment-command switch. It holds the same key as the
    // auto-review write — the permission that configures review for a repo configures its comment
    // commands too — under its own variant, so an approval frozen for one never runs the other.
    this.commands.register(routeCommand<CommentCommandsInput, FleetRepoDto>({
      key: 'fleet.repo.review.configure', variant: FLEET_REPO_ROUTE_VARIANTS.commentCommands,
      parse: (input) => {
        const { id } = parseRouteInput(input, ['id']);
        return { id, patch: parseBody(UpdateCommentCommandsDto, (input as { patch?: unknown }).patch) };
      },
      run: (principal, input) => this.repos.configureCommentCommands(principal, input.id, input.patch),
      toResult: (result) => result,
    }, this.loader));
    this.commands.register(routeCommand<FixChecksInput, FleetRepoDto>({
      key: 'fleet.repo.review.configure', variant: FLEET_REPO_ROUTE_VARIANTS.fixChecks,
      parse: (input) => {
        const { id } = parseRouteInput(input, ['id']);
        return { id, patch: parseBody(UpdateFixChecksDto, (input as { patch?: unknown }).patch) };
      },
      run: (principal, input) => this.repos.configureFixChecks(principal, input.id, input.patch),
      toResult: (result) => result,
    }, this.loader));
    this.commands.register(routeCommand<FixUnprotectedInput, FleetRepoDto>({
      key: 'fleet.repo.fix.unprotected', variant: FLEET_REPO_ROUTE_VARIANTS.fixUnprotected,
      parse: (input) => {
        const { id } = parseRouteInput(input, ['id']);
        return { id, patch: parseBody(UpdateFixUnprotectedDto, (input as { patch?: unknown }).patch) };
      },
      run: (principal, input) => this.repos.configureFixUnprotected(principal, input.id, input.patch),
      toResult: (result) => result,
    }, this.loader));
    // US-002 (missions merge): the repo's mission-merge switch. It holds its own critical key — no
    // grant or policy for the other repo toggles can reach it — under its own variant, so an approval
    // frozen for one repo write never runs another.
    this.commands.register(routeCommand<MissionMergeInput, FleetRepoDto>({
      key: 'fleet.repo.mission.merge', variant: FLEET_REPO_ROUTE_VARIANTS.missionMerge,
      parse: (input) => {
        const { id } = parseRouteInput(input, ['id']);
        return { id, patch: parseBody(UpdateMissionMergeDto, (input as { patch?: unknown }).patch) };
      },
      run: (principal, input) => this.repos.configureMissionMerge(principal, input.id, input.patch),
      toResult: (result) => result,
    }, this.loader));
    // Operator CI rerun US-002: the repo's automatic CI rerun switch. It holds its own critical key
    // — no grant or policy for the other repo toggles can reach it — under its own variant, so an
    // approval frozen for one repo write never runs another. The permission probe (a rerun token
    // minted and dropped) runs in `prepare`, outside the transaction the approval engine owns; the
    // locked re-check, the write and its audit are the callback.
    this.commands.register(routeCommand<CiRerunInput, FleetRepoDto>({
      key: 'fleet.repo.ci.rerun', variant: FLEET_REPO_ROUTE_VARIANTS.ciRerun,
      parse: (input) => {
        const { id } = parseRouteInput(input, ['id']);
        return { id, patch: parseBody(UpdateCiRerunDto, (input as { patch?: unknown }).patch) };
      },
      prepare: (principal, input) => this.repos.prepareCiRerun(principal, input.id, input.patch),
      run: (principal, input) => this.repos.configureCiRerun(principal, input.id, input.patch),
      toResult: (result) => result,
    }, this.loader));
    // Operator release watch US-003: the repo's release-watch switch and the days its checks wait.
    // Its own key under its own variant, so an approval frozen for one repo write never runs another.
    // Nothing is proved at the forge, so the whole write is the command's run (`configureReleaseWatch`
    // locks the row, writes and audits in one transaction).
    this.commands.register(routeCommand<ReleaseWatchInput, FleetRepoDto>({
      key: 'fleet.repo.release.watch', variant: FLEET_REPO_ROUTE_VARIANTS.releaseWatch,
      parse: (input) => {
        const { id } = parseRouteInput(input, ['id']);
        return { id, patch: parseBody(UpdateReleaseWatchDto, (input as { patch?: unknown }).patch) };
      },
      run: (principal, input) => this.repos.configureReleaseWatch(principal, input.id, input.patch),
      toResult: (result) => result,
    }, this.loader));
    this.commands.register(routeCommand<RuleOverrideSetInput, FleetRepoDto>({
      key: 'fleet.repo.rules.configure', variant: FLEET_REPO_ROUTE_VARIANTS.ruleOverrideSet,
      parse: (input) => {
        const { id } = parseRouteInput(input, ['id']);
        const body = (input as { body?: unknown }).body;
        // The frozen body must be one the validator accepts, so a request that cannot run is
        // refused here rather than at execution.
        validateRuleOverride(body);
        return { id, body };
      },
      run: (principal, input) => this.repos.setRuleOverride(principal, input.id, input.body),
      toResult: (result) => result,
    }, this.loader));
    this.commands.register(routeCommand<GitlabCredentialsInput, FleetRepoDto>({
      key: 'fleet.repo.credentials.update', variant: FLEET_REPO_ROUTE_VARIANTS.gitlabCredentials,
      parse: (input) => {
        const { id } = parseRouteInput(input, ['id']);
        return { id, patch: parseBody(UpdateGitlabCredentialsDto, (input as { patch?: unknown }).patch) };
      },
      // US-005: the body carries tokens, so `redeem.redact` replaces them with the marker: neither the
      // approval request row nor the hash a redemption compares against ever holds a token. Approving
      // such a request runs nothing; the requester redeems it by repeating the call with the token it
      // actually wants stored, and that body is what lands.
      redeem: { redact: ({ id, patch }) => ({ id, patch: redactGitlabCredentialTokens(patch) }) },
      // The forge verification runs in `prepare`, outside the approval execution's transaction; the write
      // and the deferred cache eviction run in the transaction the engine owns.
      prepare: (_principal, input) => this.repos.prepareRotateGitlabCredentials(input.id, input.patch),
      run: (_principal, input) => this.repos.rotateGitlabCredentials(input.id, input.patch),
      toResult: (result) => result,
    }, this.loader));
    // US-006: the GitLab webhook secret. The stored input carries the repo id alone — there is no
    // secret in the request — so the empty `redeem` is what makes an approval only release the
    // request instead of running it, and the missing `toResult` is what keeps the secret out of the
    // row: the request stores a null result and the requester's redemption is the only answer that
    // ever carries the plaintext.
    this.commands.register(routeCommand<{ id: string }, GitlabWebhookSecretDto>({
      key: 'fleet.repo.credentials.update', variant: FLEET_REPO_ROUTE_VARIANTS.gitlabWebhookSecret,
      parse: (input) => parseRouteInput(input, ['id']),
      redeem: {},
      run: (_principal, input) => this.repos.regenerateGitlabWebhookSecret(input.id),
    }, this.loader));
    this.commands.register(routeCommand<{ id: string }, FleetRepoDto>({
      key: 'fleet.repo.rules.configure', variant: FLEET_REPO_ROUTE_VARIANTS.ruleOverrideClear,
      parse: (input) => parseRouteInput(input, ['id']),
      run: (principal, input) => this.repos.clearRuleOverride(principal, input.id),
      toResult: (result) => result,
    }, this.loader));
    // US-002: the instance review timing. It holds the same key as the repo writes — the same
    // permission configures when auto-review runs, for a repo or for the whole instance — but its own
    // variant, so an approval frozen for a repo never runs the instance setting and vice versa.
    this.commands.register(routeCommand<ReviewSettingsInput, FleetReviewSettingsDto>({
      key: 'fleet.repo.review.configure', variant: FLEET_REPO_ROUTE_VARIANTS.reviewSettings,
      parse: (input) => {
        parseRouteInput(input, []);
        const source = input as Record<string, unknown>;
        // The route hands the body over as `{ settings }`, so a frozen input without that key is not
        // one this command can run: it would otherwise update the instance with an empty body.
        return { settings: parseBody(UpdateReviewSettingsDto, source['settings']) };
      },
      run: (principal, input) => this.settings.update(principal, input.settings),
      toResult: (result) => result,
    }, this.loader));
  }
}

/**
 * US-004: the stored form of a create body. The two tokens become the redaction marker and every
 * other field is unchanged; an absent token stays absent, because a body without a token has
 * nothing to redact.
 */
function redactGitLabTokens(input: CreateFleetRepoDto): Record<string, unknown> {
  const { readToken, writeToken, ...rest } = input;
  return {
    ...rest,
    ...(readToken === undefined ? {} : { readToken: redactSecret(readToken) }),
    ...(writeToken === undefined ? {} : { writeToken: redactSecret(writeToken) }),
  };
}

/**
 * US-005: the stored form of a rotation body. Each token the body carries becomes the redaction
 * marker and every other field is unchanged; a token the body does not carry stays absent, because a
 * partial rotation has nothing to redact for the token it keeps.
 */
function redactGitlabCredentialTokens(patch: UpdateGitlabCredentialsDto): Record<string, unknown> {
  const { readToken, writeToken, ...rest } = patch;
  return {
    ...rest,
    ...(readToken === undefined ? {} : { readToken: redactSecret(readToken) }),
    ...(writeToken === undefined ? {} : { writeToken: redactSecret(writeToken) }),
  };
}
