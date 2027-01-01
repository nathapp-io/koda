import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { gitlabTokenStatus } from '../../git-broker/gitlab-repo-credentials';
import type { ReviewTrigger } from '../../reviews/review-timing';
import { REVIEW_INTERVAL_MAX_MINUTES, REVIEW_INTERVAL_MIN_MINUTES, REVIEW_TRIGGERS } from '../domain/fleet-review-setting.domain';
import { RELEASE_WATCH_DAYS_DEFAULT } from '../domain/release-watch';
import type { FleetRepoRecord, FleetRepoRuleOverrideRecord, GitLabCredentialView } from '../domain/fleet-repo.domain';

/** One rule file of a repo's override: its path under the rules directory and its body. */
export class RuleOverrideFileDto {
  @ApiProperty({ description: 'Rule file path, relative to the job rules directory' })
  declare path: string;
  @ApiProperty({ description: 'The rule file body' })
  declare content: string;
}

/** The project context a repo's override adds to (or replaces) the project's own. */
export class RuleOverrideContextDto {
  @ApiProperty({ description: 'The context body' })
  declare content: string;
  @ApiProperty({ enum: ['append', 'replace'], description: 'Whether the context is appended to the project context or replaces it' })
  declare mode: 'append' | 'replace';
}

/**
 * The override's facts without its bodies: what a repo listing carries, so listing repos never
 * loads the rule files.
 */
export class RuleOverrideSummaryDto {
  @ApiProperty({ description: 'SHA-256 of the validated override' })
  declare sha256: string;
  @ApiProperty({ description: 'How many rule files the override carries' })
  declare ruleFiles: number;
  @ApiProperty({ enum: ['merge', 'replace'], description: 'Whether the rules merge with the repo rules or replace them' })
  declare rulesMode: 'merge' | 'replace';
  @ApiPropertyOptional({ enum: ['append', 'replace'], nullable: true, description: 'Whether the context is appended to the project context or replaces it' })
  declare contextMode: 'append' | 'replace' | null;
  @ApiProperty({ description: 'When the override was last written (ISO 8601)' })
  declare updatedAt: string;
}

/** The full override of one repo: its rule bodies, its modes and its hash. */
export class RuleOverrideDto {
  @ApiProperty({ type: () => RuleOverrideFileDto, isArray: true })
  declare rules: RuleOverrideFileDto[];
  @ApiProperty({ enum: ['merge', 'replace'] })
  declare rulesMode: 'merge' | 'replace';
  @ApiPropertyOptional({ type: () => RuleOverrideContextDto, nullable: true })
  declare context: RuleOverrideContextDto | null;
  @ApiProperty({ description: 'SHA-256 of the validated override' })
  declare sha256: string;
  @ApiProperty({ description: 'When the override was last written (ISO 8601)' })
  declare updatedAt: string;

  static from(record: FleetRepoRuleOverrideRecord): RuleOverrideDto {
    return Object.assign(new RuleOverrideDto(), {
      rules: record.rules.map((rule) => Object.assign(new RuleOverrideFileDto(), rule)),
      rulesMode: record.rulesMode,
      context: record.context === null ? null : Object.assign(new RuleOverrideContextDto(), record.context),
      sha256: record.sha256,
      updatedAt: record.updatedAt.toISOString(),
    });
  }
}

/**
 * One stored GitLab token, without the token: who it belongs to, when it runs out and whether it
 * still works.
 */
export class GitLabTokenSummaryDto {
  @ApiProperty({ description: 'The GitLab username the token belongs to' })
  declare username: string;
  @ApiPropertyOptional({ nullable: true, description: 'When the token expires (ISO 8601)' })
  declare expiresAt: string | null;
  @ApiProperty({ enum: ['ok', 'invalid', 'expiring'], description: 'The health of the token' })
  declare status: 'ok' | 'invalid' | 'expiring';
}

/** The write token's summary, with the flag that says whether it belongs to a bot account. */
export class GitLabWriteTokenSummaryDto extends GitLabTokenSummaryDto {
  @ApiProperty({ description: 'Whether the write token belongs to a bot account' })
  declare isBot: boolean;
}

/**
 * The GitLab connection of a repo: its numeric project id, the health of its two tokens and the
 * warnings the admin has to see. A GitHub repo, and a GitLab repo without tokens, carry none of it.
 */
export class GitLabCredentialDto {
  @ApiProperty({ description: 'The numeric GitLab project id' })
  declare projectId: number;
  @ApiProperty({ type: () => GitLabTokenSummaryDto })
  declare readToken: GitLabTokenSummaryDto;
  @ApiProperty({ type: () => GitLabWriteTokenSummaryDto })
  declare writeToken: GitLabWriteTokenSummaryDto;
  @ApiProperty({ type: [String], description: 'The warnings about this connection' })
  declare warnings: string[];
}

/** The host a repo without one lives on: GitHub's. */
const DEFAULT_REPO_HOST = 'https://github.com';

/** The GitLab connection of a repo row, projected without its secrets. */
function toGitLabCredential(credential: GitLabCredentialView, now: Date): GitLabCredentialDto {
  return Object.assign(new GitLabCredentialDto(), {
    projectId: credential.gitlabProjectId,
    readToken: Object.assign(new GitLabTokenSummaryDto(), {
      username: credential.readTokenUsername,
      expiresAt: credential.readTokenExpiresAt?.toISOString() ?? null,
      status: gitlabTokenStatus(credential.readTokenExpiresAt, credential.readTokenInvalidAt, now),
    }),
    writeToken: Object.assign(new GitLabWriteTokenSummaryDto(), {
      username: credential.writeTokenUsername,
      expiresAt: credential.writeTokenExpiresAt?.toISOString() ?? null,
      status: gitlabTokenStatus(credential.writeTokenExpiresAt, credential.writeTokenInvalidAt, now),
      isBot: credential.writeTokenIsBot,
    }),
    warnings: credential.writeTokenIsBot ? [] : ['write_token_human'],
  });
}

/** R3-36: the owning project's label fields. */
export class FleetRepoProjectDto {
  @ApiProperty() declare slug: string;
  @ApiProperty() declare name: string;
}

export class FleetRepoDto {
  @ApiProperty() declare id: string;
  @ApiProperty() declare projectId: string;
  @ApiProperty({ enum: ['github', 'gitlab'] }) declare provider: 'github' | 'gitlab';
  @ApiProperty() declare owner: string;
  @ApiProperty() declare name: string;
  @ApiProperty({ description: 'The forge host the repo lives on' }) declare host: string;
  @ApiProperty() declare defaultBranch: string;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'GitHub App installation id (BigInt as string)' })
  declare githubInstallationId: string | null;
  @ApiProperty() declare createdAt: string;
  @ApiProperty() declare autoReview: boolean;
  @ApiProperty({ type: [String] }) declare autoReviewProfiles: string[];
  @ApiProperty() declare autoReviewMaxCostUsd: string;
  @ApiPropertyOptional({ nullable: true }) declare autoReviewEnabledById: string | null;
  @ApiPropertyOptional({ enum: ['USER', 'AGENT'], nullable: true }) declare autoReviewEnabledByType: 'USER' | 'AGENT' | null;
  @ApiPropertyOptional({ nullable: true }) declare autoReviewEnabledAt: string | null;
  @ApiPropertyOptional({ enum: REVIEW_TRIGGERS, nullable: true, description: 'This repo\'s review trigger; null follows the instance default' })
  declare autoReviewTrigger: ReviewTrigger | null;
  @ApiPropertyOptional({
    type: Number, nullable: true, minimum: REVIEW_INTERVAL_MIN_MINUTES, maximum: REVIEW_INTERVAL_MAX_MINUTES,
    description: 'This repo\'s backup interval in minutes; null follows the instance default',
  })
  declare autoReviewIntervalMinutes: number | null;
  @ApiPropertyOptional({ nullable: true, description: 'When the backup poller last ran this repo (ISO 8601)' })
  declare autoReviewLastPolledAt: string | null;
  @ApiProperty({ description: 'Whether the repo\'s GitLab connection has a stored webhook secret; always false for a GitHub repo' })
  declare gitlabWebhookSecretSet: boolean;
  @ApiProperty({ description: 'Allow FIX to run the check commands it detects for a base branch without nax check commands' })
  declare fixTrustDetectedChecks: boolean;
  @ApiProperty({ description: 'Allow FIX to push although the default branch is unprotected (override, default off)' })
  declare fixAllowUnprotected: boolean;
  @ApiProperty({
    description: 'Whether koda may merge a mission\'s checkpoint for this repo when the mission\'s other gates are met (default off)',
  })
  declare missionMerge: boolean;
  @ApiProperty({
    description: 'Whether this repo accepts `/koda review` and `/koda fix` in its pull request comments (its own switch, default off)',
  })
  declare commentCommands: boolean;
  @ApiProperty({
    description: 'Whether koda may rerun the timed-out CI runs of this repo\'s pull requests (its own switch, default off)',
  })
  declare ciRerun: boolean;
  @ApiProperty({
    description: 'Whether koda reports this repo\'s unreleased work and the environments behind its latest release (its own switch, default off)',
  })
  declare releaseWatch: boolean;
  @ApiProperty({ description: 'How many days work waits for a release before it is reported, 1 to 90' })
  declare releaseWatchDays: number;
  @ApiPropertyOptional({ nullable: true, description: 'When comment commands were switched on for this repo; null while the switch is off (ISO 8601)' })
  declare commentCommandsEnabledAt: string | null;
  @ApiPropertyOptional({ type: () => RuleOverrideSummaryDto, nullable: true, description: 'The repo rule override summary, when the repo has one' })
  declare ruleOverride: RuleOverrideSummaryDto | null;
  @ApiPropertyOptional({ type: () => GitLabCredentialDto, nullable: true, description: 'The GitLab connection of the repo, when it has one' })
  declare gitlab: GitLabCredentialDto | null;
  @ApiPropertyOptional({ type: () => FleetRepoProjectDto, nullable: true, description: 'The owning project, when the read included it (R3-36)' })
  declare project: FleetRepoProjectDto | null;

  static from(r: FleetRepoRecord, now = new Date()): FleetRepoDto {
    return Object.assign(new FleetRepoDto(), {
      id: r.id, projectId: r.projectId, provider: r.provider as FleetRepoDto['provider'], owner: r.owner, name: r.name,
      host: r.host ?? DEFAULT_REPO_HOST,
      defaultBranch: r.defaultBranch, githubInstallationId: r.githubInstallationId === null ? null : r.githubInstallationId.toString(),
      createdAt: r.createdAt.toISOString(), autoReview: r.autoReview, autoReviewProfiles: r.autoReviewProfiles,
      autoReviewMaxCostUsd: Number(r.autoReviewMaxCostUsd).toFixed(4), autoReviewEnabledById: r.autoReviewEnabledById,
      autoReviewEnabledByType: r.autoReviewEnabledByType,
      autoReviewEnabledAt: r.autoReviewEnabledAt?.toISOString() ?? null,
      autoReviewTrigger: r.autoReviewTrigger === 'interval' || r.autoReviewTrigger === 'instant' ? r.autoReviewTrigger : null,
      autoReviewIntervalMinutes: r.autoReviewIntervalMinutes ?? null,
      autoReviewLastPolledAt: r.autoReviewLastPolledAt?.toISOString() ?? null,
      // A GitHub repo has no GitLab connection at all, so the answer is a plain false rather than null:
      // the admin page renders one boolean either way.
      gitlabWebhookSecretSet: r.gitlabCredential?.webhookSecretSet === true,
      fixTrustDetectedChecks: r.fixTrustDetectedChecks === true,
      fixAllowUnprotected: r.fixAllowUnprotected === true,
      // Missions merge (US-002): the column's default is off, so an absent value reads as off.
      missionMerge: r.missionMerge === true,
      // Operator CI rerun (US-002): the same rule — a record written before the switch reads as off.
      ciRerun: r.ciRerun === true,
      // Operator release watch (US-003): the same rule for the switch, and the number of days — a
      // record written before the column reads as the 7 the migration defaulted it to.
      releaseWatch: r.releaseWatch === true,
      releaseWatchDays: r.releaseWatchDays ?? RELEASE_WATCH_DAYS_DEFAULT,
      // PR comment commands US-002: its own switch, never derived from autoReview, and the moment it was
      // switched on — the answer the admin page renders beside the toggle.
      commentCommands: r.commentCommands === true,
      commentCommandsEnabledAt: r.commentCommandsEnabledAt?.toISOString() ?? null,
      ruleOverride: r.ruleOverride === undefined || r.ruleOverride === null ? null : Object.assign(new RuleOverrideSummaryDto(), {
        sha256: r.ruleOverride.sha256,
        ruleFiles: r.ruleOverride.ruleFiles,
        rulesMode: r.ruleOverride.rulesMode,
        contextMode: r.ruleOverride.contextMode,
        updatedAt: r.ruleOverride.updatedAt.toISOString(),
      }),
      gitlab: r.gitlabCredential === undefined || r.gitlabCredential === null ? null : toGitLabCredential(r.gitlabCredential, now),
      project: r.project === undefined || r.project === null ? null
        : Object.assign(new FleetRepoProjectDto(), { slug: r.project.slug, name: r.project.name }),
    });
  }
}
