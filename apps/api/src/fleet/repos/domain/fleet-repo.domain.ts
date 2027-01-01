import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';
import type { FleetReviewSettingValue } from '../../reviews/review-timing';
import type { ReleaseWatchPatch } from './release-watch';
import type { RuleOverrideInput } from '../rule-override';

export const FLEET_REPO_REPOSITORY = Symbol('FLEET_REPO_REPOSITORY');

/**
 * The rule-override facts a repo listing carries: the hash, the file count and the modes, but never
 * the rule bodies. Read from the row's scalar columns, so listing repos does not load rule files.
 */
export interface RuleOverrideSummary {
  sha256: string;
  ruleFiles: number;
  rulesMode: 'merge' | 'replace';
  contextMode: 'append' | 'replace' | null;
  updatedAt: Date;
}

/** The stored override of one repo: its rule files, its optional context and its hash. */
export interface FleetRepoRuleOverrideRecord {
  repoId: string;
  rules: { path: string; content: string }[];
  rulesMode: 'merge' | 'replace';
  context: { content: string; mode: 'append' | 'replace' } | null;
  sha256: string;
  ruleFiles: number;
  updatedAt: Date;
}

/** Who wrote an override: the principal the write is attributed to. */
export interface RuleOverrideActor {
  id: string;
  type: 'USER' | 'AGENT';
}

/**
 * The health of a repo's GitLab connection, without its secrets: the numeric GitLab project id,
 * the identity each token belongs to and when each token runs out or was refused. The encrypted
 * tokens themselves never leave the store.
 */
export interface GitLabCredentialView {
  gitlabProjectId: number;
  readTokenUsername: string;
  writeTokenUsername: string;
  writeTokenIsBot: boolean;
  readTokenExpiresAt: Date | null;
  writeTokenExpiresAt: Date | null;
  readTokenInvalidAt: Date | null;
  writeTokenInvalidAt: Date | null;
  /**
   * US-002: whether the connection carries a stored GitLab webhook secret, so the admin page can offer
   * "Regenerate" instead of "Create". The encrypted secret itself never leaves the store, so this is a
   * projection of `encryptedWebhookSecret !== null` and not the column.
   */
  webhookSecretSet: boolean;
}

export interface FleetRepoRecord {
  id: string;
  projectId: string;
  provider: string;
  owner: string;
  name: string;
  defaultBranch: string;
  /**
   * The forge host the repo lives on. Optional so a fixture written before the column stays valid;
   * absent means `https://github.com` for a GitHub row.
   */
  host?: string;
  githubInstallationId: bigint | null;
  createdById: string;
  createdAt: Date;
  autoReview: boolean;
  /** Optional for old fixtures; absent database values are null. */
  autoReviewTrigger?: string | null;
  autoReviewIntervalMinutes?: number | null;
  autoReviewLastPolledAt?: Date | null;
  autoReviewProfiles: string[];
  autoReviewMaxCostUsd: string;
  autoReviewEnabledById: string | null;
  autoReviewEnabledByType: 'USER' | 'AGENT' | null;
  autoReviewEnabledAt: Date | null;
  /**
   * Fleet FIX (fix detected checks): allow `nax bot fix` to run the checks it detects for a base
   * branch with no nax check commands. Optional so a fixture written before the column stays valid;
   * absent means `false` (the migration default).
   */
  fixTrustDetectedChecks?: boolean;
  /**
   * FIX override: a FIX may mint write credentials although the default branch is unprotected. Optional so
   * older fixtures stay valid; absent means `false` (the migration default).
   */
  fixAllowUnprotected?: boolean;
  /**
   * Missions merge (US-002): whether koda may merge a mission's checkpoint for this repo. Optional so
   * older fixtures stay valid; absent means `false` (the migration default). It is read again for
   * every merge, so switching it off stops merges at once.
   */
  missionMerge?: boolean;
  /**
   * Operator CI rerun (US-002): whether koda may rerun the failed jobs of this repo's timed-out
   * pull-request CI runs. Optional so older fixtures stay valid; absent means `false` (the
   * migration default).
   */
  ciRerun?: boolean;
  /** Operator CI rerun (US-002): when the switch was turned on; null while it is off. */
  ciRerunEnabledAt?: Date | null;
  /**
   * Operator CI rerun: when a CI run of this repo was last looked at. Written null by every change
   * of the switch, so a run that was read under the old settings is read again.
   */
  ciCheckedAt?: Date | null;
  /**
   * Operator release watch (US-003): whether koda reports this repo's unreleased work and the
   * environments that run an older release. Optional so a fixture written before the column stays
   * valid; absent means `false` (the migration default). Only a GitHub repo with an App installation
   * may be switched on.
   */
  releaseWatch?: boolean;
  /**
   * Operator release watch (US-003): how many days work waits for a release before it is reported,
   * 1 to 90. Optional so older fixtures stay valid; absent means 7 (the migration default).
   */
  releaseWatchDays?: number;
  /** Operator release watch (US-003): when the switch was turned on; null while it is off. */
  releaseWatchEnabledAt?: Date | null;
  /**
   * US-002 (PR comment commands): whether this repo accepts `/koda review` and `/koda fix` in its PR
   * comments. Optional so a fixture written before the column stays valid; absent means `false` (the
   * migration default). It is its own switch — never derived from `autoReview`.
   */
  commentCommands?: boolean;
  /**
   * US-002: the principal a comment command runs on behalf of, stored when the switch is turned on and
   * cleared when it is turned off. `type` is the principal's real type, so an agent's enablement is
   * distinguishable from a human's.
   */
  commentCommandsEnabledById?: string | null;
  commentCommandsEnabledByType?: 'USER' | 'AGENT' | null;
  /** US-002: when the switch was turned on; null while it is off. */
  commentCommandsEnabledAt?: Date | null;
  /**
   * The repo's rule override summary (#370), when it has one. Optional so a fixture written before
   * the relation stays valid; absent means none.
   */
  ruleOverride?: RuleOverrideSummary | null;
  /**
   * The repo's GitLab connection health, when it has one. Optional so a fixture written before the
   * relation stays valid; absent means the repo has no credential record.
   */
  gitlabCredential?: GitLabCredentialView | null;
  /**
   * R3-36: the owning project's slug and name, so a listing names the project even when the caller
   * cannot open it. Optional so a fixture written before the relation stays valid; absent means unknown.
   */
  project?: FleetRepoProjectView | null;
}

/** The owning project's label fields carried on a repo read (R3-36). */
export interface FleetRepoProjectView {
  slug: string;
  name: string;
  /** The project is soft-deleted. Absent means unknown. */
  deleted?: boolean;
}

/**
 * The identity of a GitLab repo, as a registered row stores it: the host it lives on (the origin
 * plus an optional path prefix), its namespace and its name. The whole identity is what a remote
 * URL names, so a lookup matches on all of it and not on the name alone.
 */
export interface GitLabRemoteIdentity {
  host: string;
  owner: string;
  name: string;
}

/**
 * US-002: one registered GitHub repo of github.com, as the available-repos listing matches it — the
 * identity the forge lists, the row that holds it and the project that owns the row.
 *
 * `project.deleted` is the owning project's soft delete: the row still holds the identity, so
 * registering the same repo again would answer 409 even though nothing dispatches into it any more.
 */
export interface GithubComIdentity {
  id: string;
  owner: string;
  name: string;
  project: { slug: string; name: string; deleted: boolean };
}

export type AutoReviewPatch = Partial<Pick<FleetRepoRecord,
  'autoReview' | 'autoReviewProfiles' | 'autoReviewMaxCostUsd' | 'autoReviewEnabledById' | 'autoReviewEnabledByType' | 'autoReviewEnabledAt'
  | 'autoReviewTrigger' | 'autoReviewIntervalMinutes'
>>;

/**
 * Operator CI rerun (US-002): the two columns one switch write stores. `ciCheckedAt` is not part of
 * it — every change of the switch clears it, so the repository does that itself and a caller cannot
 * forget it.
 */
export interface CiRerunPatch {
  ciRerun: boolean;
  ciRerunEnabledAt: Date | null;
}

/**
 * US-002: the comment-command columns one write changes together — the switch and, in the same
 * statement, who turned it on and when (all four on enable, the switch alone plus three nulls on
 * disable), so a reader never sees an enabled row without its enabler.
 */
export type CommentCommandPatch = Partial<Pick<FleetRepoRecord,
  'commentCommands' | 'commentCommandsEnabledById' | 'commentCommandsEnabledByType' | 'commentCommandsEnabledAt'
>>;

export interface IFleetRepoRepository {
  findProject(slug: string): Promise<{ id: string; slug: string } | null>;
  /** Throws ConflictAppException(fleet.repos) on a duplicate (provider, owner, name). */
  create(data: Omit<FleetRepoRecord, 'id' | 'createdAt' | 'autoReview' | 'autoReviewProfiles' | 'autoReviewMaxCostUsd' | 'autoReviewEnabledById' | 'autoReviewEnabledByType' | 'autoReviewEnabledAt' | 'fixTrustDetectedChecks' | 'fixAllowUnprotected' | 'missionMerge' | 'ciRerun' | 'ciRerunEnabledAt' | 'ciCheckedAt' | 'releaseWatch' | 'releaseWatchDays' | 'releaseWatchEnabledAt' | 'commentCommands' | 'commentCommandsEnabledById' | 'commentCommandsEnabledByType' | 'commentCommandsEnabledAt' | 'ruleOverride' | 'gitlabCredential' | 'project'>): Promise<FleetRepoRecord>;
  findById(id: string): Promise<FleetRepoRecord | null>;
  /**
   * US-002: the repo, only while its owning project is live. A repo whose project was soft-deleted
   * answers null — its rows may still exist (the delete is soft) but nothing may dispatch into it.
   */
  findByIdWithLiveProject(id: string): Promise<FleetRepoRecord | null>;
  /**
   * The nax flow entry resolves a remote URL to its repo: the owner and name compare
   * case-insensitively, because a forge's URLs and a registered row do not agree on case.
   */
  findByIdentity(provider: string, owner: string, name: string): Promise<FleetRepoRecord | null>;
  /**
   * US-005: the GitHub repo a review delivery names by its `repository.full_name` — the owner and the
   * name compare case-insensitively, and only rows of `https://github.com` are matched, because a
   * delivery signed with the instance's App secret comes from there. One row (the oldest registered),
   * or null when no GitHub repo carries that identity.
   */
  findGithubByFullName(owner: string, name: string): Promise<FleetRepoRecord | null>;
  /**
   * GitLab rows carrying one of the given canonical identities (host, namespace and name), matched
   * case-insensitively, in stable registration order. The read is bounded (the repository's
   * `MAX_GITLAB_REMOTE_CANDIDATES` rows), and the bound applies to the rows that already carry the
   * identity: a name that repeats on other hosts or namespaces cannot hide the registered repo.
   */
  findGitLabByRemote(identities: readonly GitLabRemoteIdentity[]): Promise<FleetRepoRecord[]>;
  /**
   * US-002: every GitHub repo of github.com, with the project that owns it, in registration order
   * (oldest first, `id` as the tiebreak) — the identity set an available-repos listing marks against.
   *
   * A project's soft delete does not hide its rows: the row still holds the unique identity, so the
   * listing must mark the repo as registered (and its project as deleted) rather than answer that it
   * is free.
   */
  listGithubComIdentities(): Promise<GithubComIdentity[]>;
  /**
   * SELECT ... FOR UPDATE on the repo row, returning the locked record. The nax flow entry
   * serialises creation on it, so two concurrent calls cannot both pass the duplicate check.
   */
  lockById(id: string): Promise<FleetRepoRecord | null>;
  updateAutoReview(id: string, patch: AutoReviewPatch): Promise<FleetRepoRecord>;
  /** The fix-checks setting (fleet FIX US-001): one boolean column, answered as the updated record. */
  updateFixChecks(id: string, value: boolean): Promise<FleetRepoRecord>;
  /** The FIX unprotected-branch override: one boolean column, answered as the updated record. */
  updateFixUnprotected(id: string, value: boolean): Promise<FleetRepoRecord>;
  /** Missions merge (US-002): the mission-merge switch, one boolean column, answered as the updated record. */
  updateMissionMerge(id: string, value: boolean): Promise<FleetRepoRecord>;
  /**
   * Operator CI rerun (US-002): the switch and the moment it was switched on, in one statement. It
   * always clears `ciCheckedAt`, because the runs the repo stores were read under the settings the
   * switch just moved. Answers the hydrated record, the way every other repo write does.
   */
  updateCiRerun(id: string, patch: CiRerunPatch): Promise<FleetRepoRecord>;
  /**
   * Operator release watch (US-003): the switch, the number of days it waits and the moment it was
   * switched on, in one statement. With `forgetRelease` the write also deletes the repository's
   * stored release and clears the version, read time and behind-since of its environments, so a
   * switch-on reports nothing the watch saw before it. Answers the hydrated record, the way every
   * other repo write does.
   */
  updateReleaseWatch(id: string, patch: ReleaseWatchPatch): Promise<FleetRepoRecord>;
  /**
   * US-002: writes the comment-command columns in one statement — the switch together with the
   * enabler's id, type and time on enable, and the switch alone with three nulls on disable — and
   * answers the hydrated row, the way every other repo write does.
   */
  updateCommentCommands(id: string, patch: CommentCommandPatch): Promise<FleetRepoRecord>;
  /**
   * The project's anchor repo (fleet S5b-R13): the smallest `createdAt`, ties broken by the smallest `id`; null when
   * the project has no fleet repo. A PROJECT thread uses it as bookkeeping only — no checkout, no git token.
   */
  findAnchor(projectId: string): Promise<FleetRepoRecord | null>;
  findPage(filters: { projectId?: string }, page: IPageOption): Promise<IPageResult<FleetRepoRecord>>;
  /**
   * US-003: the auto-review repos due at `now`, longest-waiting first (nulls first, then id), bounded
   * by `limit`. The due rule is the repository's SQL, because it compares each row's last poll against
   * that row's own backup interval (the repo's minutes or the instance ones).
   */
  findDueAutoReviewPage(now: Date, setting: FleetReviewSettingValue, limit: number): Promise<FleetRepoRecord[]>;
  /** US-003: stamps the repo's last poll, which starts its next backup interval. */
  markAutoReviewPolled(id: string, at: Date): Promise<void>;
  /**
   * The compare-and-set turn-off (auto-review spec, call 4): clears the flag and its three attribution
   * columns only while `autoReviewEnabledById` is still `expectedEnablerId`, keeping profiles and cost.
   * False when the row was already off or someone else re-enabled it, so a stale pass turns nothing off.
   */
  disableAutoReviewIf(id: string, expectedEnablerId: string): Promise<boolean>;
  /** Conditionally disables comment commands while they are enabled by `expectedEnablerId`. */
  disableCommentCommandsIf(id: string, expectedEnablerId: string): Promise<boolean>;
  delete(id: string): Promise<void>;
  /**
   * US-009 (finding 5): copies the stored-file targets of the repo's terminal jobs — job id, highest lease
   * epoch, finish time and the exact bundle keys — into the independent cleanup records. Must run inside the
   * deletion's own transaction and before the cascade, because the cascade is what erases them. Answers how
   * many jobs were captured.
   */
  captureCleanupTargets(repoId: string): Promise<number>;
  /** Number of the repo's jobs in an active state (plan D15). */
  countUnfinishedJobs(repoId: string): Promise<number>;
  /** SELECT ... FOR UPDATE on the repo row, so the delete decision sees a stable row (review m6). */
  lockForDelete(id: string): Promise<void>;
  /**
   * The repo's stored rule override (#370), with its rule bodies; null when it has none.
   */
  findRuleOverride(repoId: string): Promise<FleetRepoRuleOverrideRecord | null>;
  /**
   * Stores the repo's rule override, replacing an earlier one. The input is the validated one and
   * the hash is the one computed over it, so the stored row and its summary agree.
   */
  upsertRuleOverride(
    repoId: string,
    input: RuleOverrideInput,
    sha256: string,
    actor: RuleOverrideActor,
  ): Promise<FleetRepoRuleOverrideRecord>;
  /**
   * Removes the repo's rule override; false when there was none, so the caller audits only a real
   * removal.
   */
  deleteRuleOverride(repoId: string): Promise<boolean>;
}
