import { Injectable, Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import { Paginate, PrismaService } from '@nathapp/nestjs-prisma';
import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { ACTIVE_STATES, TERMINAL_STATES } from '../jobs/job-state';
import type { FleetReviewSettingValue } from '../reviews/review-timing';
import type { RuleOverrideInput } from './rule-override';
import type {
  AutoReviewPatch,
  CiRerunPatch,
  CommentCommandPatch,
  FleetRepoRecord,
  FleetRepoRuleOverrideRecord,
  GithubComIdentity,
  GitLabCredentialView,
  FleetRepoProjectView,
  GitLabRemoteIdentity,
  IFleetRepoRepository,
  RuleOverrideActor,
  RuleOverrideSummary,
} from './domain/fleet-repo.domain';
import type { ReleaseWatchPatch } from './domain/release-watch';

/**
 * The rule-override columns a repo row carries in its summary: the hash, the file count and the
 * modes. The rule bodies stay in the `rules` column and are never read for a listing.
 */
const RULE_OVERRIDE_SUMMARY_SELECT = {
  sha256: true, ruleFiles: true, rulesMode: true, contextMode: true, updatedAt: true,
} as const;

/**
 * The GitLab credential columns a repo row carries: the connection's health, never its secrets.
 * The encrypted tokens stay in the table, where only the credential store reads them; the webhook
 * secret is read as the one boolean that says whether it exists (US-002), so a listing can offer
 * "Regenerate" without a route that hands the ciphertext out.
 */
const GITLAB_CREDENTIAL_SELECT = {
  gitlabProjectId: true,
  readTokenUsername: true,
  writeTokenUsername: true,
  writeTokenIsBot: true,
  readTokenExpiresAt: true,
  writeTokenExpiresAt: true,
  readTokenInvalidAt: true,
  writeTokenInvalidAt: true,
  encryptedWebhookSecret: true,
} as const;

/**
 * The relations a repo write answers with: the rule-override summary and the GitLab connection's
 * health, never their secrets.
 *
 * A write that answered with the bare row would drop both, and the caller (the admin repos page)
 * replaces its whole row with the answer: the connected GitLab repo would look disconnected and
 * every switch the row holds would disappear until the next reload.
 */
const REPO_WRITE_INCLUDE = {
  ruleOverride: { select: RULE_OVERRIDE_SUMMARY_SELECT },
  gitlabCredential: { select: GITLAB_CREDENTIAL_SELECT },
  // R3-36: the listing names each repo's project without a second read the caller may not be allowed.
  project: { select: { slug: true, name: true, deletedAt: true } },
} as const;

/**
 * The bound of a GitLab remote lookup (US-003): the read never takes more rows than this, so it never
 * scans the whole table (the API data rule). The bound applies to the rows that already carry the
 * identity the lookup asked for, so it can never hide a registered repo behind same-named rows.
 */
export const MAX_GITLAB_REMOTE_CANDIDATES = 500;

/**
 * US-002: the page size of the GitHub identity projection. The projection is read in pages of this
 * size, keyed on `(createdAt, id)`, so it is complete however many rows an installation has
 * registered — a truncated projection would mark a registered repo as free.
 */
export const GITHUB_COM_IDENTITY_PAGE = 1000;

/**
 * US-002: the hard page bound of the identity projection (100 pages, 100 000 rows). A bounded loop
 * needs one (the API data rule); reaching it means the projection cannot be answered completely, so
 * the read fails instead of returning a set that would mislabel a registered repo.
 */
export const MAX_GITHUB_COM_IDENTITY_PAGES = 100;

/**
 * US-009: the bound of one capture page. A repository delete copies the cleanup targets of its terminal jobs
 * in pages of this size, so a long job history is read in bounded statements and still captured completely.
 */
export const CLEANUP_CAPTURE_PAGE = 200;

/** The rule-override summary columns as a repo row carries them. */
interface RuleOverrideSummaryRow {
  sha256: string;
  ruleFiles: number;
  rulesMode: string;
  contextMode: string | null;
  updatedAt: Date;
}

/** A repo row with the rule-override summary relation, when the query asked for it. */
type FleetRepoRow = Prisma.FleetRepoGetPayload<object> & {
  ruleOverride?: RuleOverrideSummaryRow | null;
  gitlabCredential?: GitLabCredentialRow | null;
  project?: { slug: string; name: string; deletedAt: Date | null } | null;
};

/**
 * The GitLab credential columns a repo read asks for: the health of the connection plus the source of
 * the "has a webhook secret" boolean. The encrypted secret is read here and dropped by
 * {@link toCredentialView}, so the domain record carries the answer and never the ciphertext.
 */
type GitLabCredentialRow = Omit<GitLabCredentialView, 'webhookSecretSet'> & { encryptedWebhookSecret: string | null };

/** The GitLab connection of a repo without its secrets: the webhook secret becomes its presence. */
function toCredentialView(row: GitLabCredentialRow): GitLabCredentialView {
  const { encryptedWebhookSecret, ...health } = row;
  return { ...health, webhookSecretSet: encryptedWebhookSecret !== null };
}

/** The summary a stored override row answers, or null when the repo has none. */
function toSummary(row: RuleOverrideSummaryRow | null | undefined): RuleOverrideSummary | null {
  if (row === null || row === undefined) return null;
  return {
    sha256: row.sha256,
    ruleFiles: row.ruleFiles,
    rulesMode: row.rulesMode === 'replace' ? 'replace' : 'merge',
    contextMode: row.contextMode === 'replace' ? 'replace' : row.contextMode === 'append' ? 'append' : null,
    updatedAt: row.updatedAt,
  };
}

/** The rule files of a stored override, read defensively: a row koda did not write is not trusted. */
function readRules(value: Prisma.JsonValue): { path: string; content: string }[] {
  if (!Array.isArray(value)) return [];
  const rules: { path: string; content: string }[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.path !== 'string' || typeof record.content !== 'string') continue;
    rules.push({ path: record.path, content: record.content });
  }
  return rules;
}

/** The stored override of one repo, mapped to the domain record. */
function toOverrideRecord(row: {
  repoId: string;
  rules: Prisma.JsonValue;
  rulesMode: string;
  contextContent: string | null;
  contextMode: string | null;
  sha256: string;
  ruleFiles: number;
  updatedAt: Date;
}): FleetRepoRuleOverrideRecord {
  return {
    repoId: row.repoId,
    rules: readRules(row.rules),
    rulesMode: row.rulesMode === 'replace' ? 'replace' : 'merge',
    context: row.contextContent === null
      ? null
      : { content: row.contextContent, mode: row.contextMode === 'replace' ? 'replace' : 'append' },
    sha256: row.sha256,
    ruleFiles: row.ruleFiles,
    updatedAt: row.updatedAt,
  };
}

@Injectable()
export class PrismaFleetRepoRepository implements IFleetRepoRepository {
  private readonly logger = new Logger(PrismaFleetRepoRepository.name);

  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private get db() {
    return this.prisma.client;
  }

  findProject(slug: string) {
    return this.db.project.findFirst({ where: { slug, deletedAt: null }, select: { id: true, slug: true } });
  }

  private toDomain(row: FleetRepoRow): FleetRepoRecord {
    return { ...row, autoReviewTrigger: row.autoReviewTrigger ?? null, autoReviewIntervalMinutes: row.autoReviewIntervalMinutes ?? null,
      autoReviewLastPolledAt: row.autoReviewLastPolledAt ?? null, autoReviewMaxCostUsd: row.autoReviewMaxCostUsd.toFixed(4),
      autoReviewEnabledByType: row.autoReviewEnabledByType === 'USER' || row.autoReviewEnabledByType === 'AGENT' ? row.autoReviewEnabledByType : null,
      // US-002: the switch is a boolean and its attribution is either a real principal type or nothing,
      // so a row written by hand cannot leak a third value into the answer.
      commentCommands: row.commentCommands === true,
      // Operator CI rerun (US-002): the same rule for the CI rerun switch and its two moments.
      ciRerun: row.ciRerun === true,
      ciRerunEnabledAt: row.ciRerunEnabledAt ?? null,
      ciCheckedAt: row.ciCheckedAt ?? null,
      // Operator release watch (US-003): the switch, how many days it waits and the moment it was
      // switched on. A row written before the columns reads as off, 7 days and nothing.
      releaseWatch: row.releaseWatch === true,
      releaseWatchDays: row.releaseWatchDays,
      releaseWatchEnabledAt: row.releaseWatchEnabledAt ?? null,
      commentCommandsEnabledById: row.commentCommandsEnabledById ?? null,
      commentCommandsEnabledByType: row.commentCommandsEnabledByType === 'USER' || row.commentCommandsEnabledByType === 'AGENT' ? row.commentCommandsEnabledByType : null,
      commentCommandsEnabledAt: row.commentCommandsEnabledAt ?? null,
      ruleOverride: toSummary(row.ruleOverride),
      gitlabCredential: row.gitlabCredential === undefined || row.gitlabCredential === null ? null : toCredentialView(row.gitlabCredential),
      project: row.project
        ? { slug: row.project.slug, name: row.project.name, deleted: row.project.deletedAt !== null }
        : null };
  }

  async create(data: Omit<FleetRepoRecord, 'id' | 'createdAt' | 'autoReview' | 'autoReviewProfiles' | 'autoReviewMaxCostUsd' | 'autoReviewEnabledById' | 'autoReviewEnabledByType' | 'autoReviewEnabledAt' | 'fixTrustDetectedChecks' | 'fixAllowUnprotected' | 'missionMerge' | 'ciRerun' | 'ciRerunEnabledAt' | 'ciCheckedAt' | 'releaseWatch' | 'releaseWatchDays' | 'releaseWatchEnabledAt' | 'ruleOverride' | 'gitlabCredential' | 'project'>): Promise<FleetRepoRecord> {
    try {
      return this.toDomain(await this.db.fleetRepo.create({ data }));
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictAppException({}, 'fleet.repos');
      }
      throw error;
    }
  }

  async updateAutoReview(id: string, patch: AutoReviewPatch): Promise<FleetRepoRecord> {
    return this.toDomain(await this.db.fleetRepo.update({ where: { id }, data: patch, include: REPO_WRITE_INCLUDE }));
  }

  /** Fleet FIX US-001: the one-column write behind `PATCH /fleet/repos/:id/fix-checks`. */
  async updateFixChecks(id: string, value: boolean): Promise<FleetRepoRecord> {
    return this.toDomain(await this.db.fleetRepo.update({ where: { id }, data: { fixTrustDetectedChecks: value }, include: REPO_WRITE_INCLUDE }));
  }

  /** The one-column write behind `PATCH /fleet/repos/:id/fix-unprotected`. */
  async updateFixUnprotected(id: string, value: boolean): Promise<FleetRepoRecord> {
    return this.toDomain(await this.db.fleetRepo.update({ where: { id }, data: { fixAllowUnprotected: value }, include: REPO_WRITE_INCLUDE }));
  }

  /** US-002 (missions merge): the one-column write behind `PATCH /fleet/repos/:id/mission-merge`. */
  async updateMissionMerge(id: string, value: boolean): Promise<FleetRepoRecord> {
    return this.toDomain(await this.db.fleetRepo.update({ where: { id }, data: { missionMerge: value }, include: REPO_WRITE_INCLUDE }));
  }

  /**
   * Operator CI rerun (US-002): the switch and the moment it was turned on, behind
   * `PATCH /fleet/repos/:id/ci-rerun`. `ciCheckedAt` is cleared in the same statement: the runs the
   * repo stores were read under the settings the switch has just moved.
   */
  async updateCiRerun(id: string, patch: CiRerunPatch): Promise<FleetRepoRecord> {
    return this.toDomain(await this.db.fleetRepo.update({
      where: { id },
      data: { ciRerun: patch.ciRerun, ciRerunEnabledAt: patch.ciRerunEnabledAt, ciCheckedAt: null },
      include: REPO_WRITE_INCLUDE,
    }));
  }

  /**
   * Operator release watch (US-003): the switch, its number of days and the moment it was turned on,
   * behind `PATCH /fleet/repos/:id/release-watch`. `forgetRelease` is the switch-on's sweep: the
   * repository's stored release goes, and the version, read time and behind-since of its environments
   * are cleared, so nothing the watch saw before the switch is reported after it. It runs in the same
   * transaction as the row write (the caller holds it), so a switch that fails leaves nothing swept.
   */
  async updateReleaseWatch(id: string, patch: ReleaseWatchPatch): Promise<FleetRepoRecord> {
    if (patch.forgetRelease) {
      await this.db.fleetRepoRelease.deleteMany({ where: { repoId: id } });
      await this.db.fleetEnvironment.updateMany({
        where: { repoId: id },
        data: { version: null, readAt: null, behindSince: null },
      });
    }
    return this.toDomain(await this.db.fleetRepo.update({
      where: { id },
      data: {
        releaseWatch: patch.releaseWatch,
        releaseWatchDays: patch.releaseWatchDays,
        releaseWatchEnabledAt: patch.releaseWatchEnabledAt,
      },
      include: REPO_WRITE_INCLUDE,
    }));
  }

  /**
   * US-002: the comment-command switch and its attribution in one write. The include is the repo
   * write's, so the answer carries the connection summary the admin repos page keeps in place of
   * the row it replaces.
   */
  async updateCommentCommands(id: string, patch: CommentCommandPatch): Promise<FleetRepoRecord> {
    return this.toDomain(await this.db.fleetRepo.update({ where: { id }, data: patch, include: REPO_WRITE_INCLUDE }));
  }

  async findById(id: string): Promise<FleetRepoRecord | null> {
    const row = await this.db.fleetRepo.findUnique({ where: { id }, include: REPO_WRITE_INCLUDE });
    return row ? this.toDomain(row) : null;
  }

  /**
   * US-002: the repo joined to its project, so a repo whose project was soft-deleted is not found.
   * One statement (the project's `deletedAt` is a predicate, not a post-filter) with the include every
   * repo read carries, so the caller gets the whole record — and the connection health — as well.
   */
  async findByIdWithLiveProject(id: string): Promise<FleetRepoRecord | null> {
    const row = await this.db.fleetRepo.findFirst({
      where: { id, project: { deletedAt: null } },
      include: REPO_WRITE_INCLUDE,
    });
    return row ? this.toDomain(row) : null;
  }

  /** The nax flow entry's remote URL: owner and name compare case-insensitively. */
  async findByIdentity(provider: string, owner: string, name: string): Promise<FleetRepoRecord | null> {
    const row = await this.db.fleetRepo.findFirst({
      where: { provider, owner: { equals: owner, mode: 'insensitive' }, name: { equals: name, mode: 'insensitive' } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return row ? this.toDomain(row) : null;
  }

  /**
   * US-005: the GitHub repo a review delivery names by its `repository.full_name` (`owner/name`). The
   * two segments compare case-insensitively — a forge's event and a registered row do not agree on
   * case — and only rows of GitHub's own host are matched: a delivery signed with the instance's App
   * secret comes from github.com, so a GitLab row (or a GitHub Enterprise one) that happens to carry
   * the same owner and name is not the repo it names.
   *
   * The comparison is literal case-insensitive equality (`LOWER(a) = LOWER(b)`) and never Prisma's
   * `mode: 'insensitive'`, which compiles to `ILIKE`: there a `_` in a repo name such as `foo_bar` is
   * a wildcard that also matches `fooXbar`, so a delivery could resolve to a repo it did not name.
   * One row is read (the oldest, `id` as the tiebreak), so a name that repeats cannot scan the table.
   */
  async findGithubByFullName(owner: string, name: string): Promise<FleetRepoRecord | null> {
    const ids = await this.db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id" FROM "FleetRepo"
      WHERE "provider" = 'github'
        AND (LOWER("host") = LOWER('https://github.com'::text) OR LOWER("host") = LOWER('https://github.com/'::text))
        AND LOWER("owner") = LOWER(${owner}::text)
        AND LOWER("name") = LOWER(${name}::text)
      ORDER BY "createdAt" ASC, "id" ASC
      LIMIT 1
    `);
    const id = ids[0]?.id;
    if (id === undefined) return null;
    const row = await this.db.fleetRepo.findUnique({ where: { id } });
    return row ? this.toDomain(row) : null;
  }

  /**
   * GitLab repos carrying one of the given canonical identities, in deterministic registration order.
   *
   * The identity is the row's whole identity — host, namespace and name — so the filter is the
   * lookup's answer and not a page of candidates the caller has to match afterwards: a name that
   * repeats on other hosts or namespaces cannot push the registered repo out of the bounded page.
   *
   * The comparison is literal case-insensitive equality (`LOWER(a) = LOWER(b)`) and never Prisma's
   * `mode: 'insensitive'`, which compiles to `ILIKE`: there a `_` in a namespace such as `grp_one`
   * is a wildcard that also matches `grpXone`, so the noncanonical rows it admits would consume the
   * bound and the lookup's first row could be the wrong repository.
   */
  async findGitLabByRemote(identities: readonly GitLabRemoteIdentity[]): Promise<FleetRepoRecord[]> {
    if (identities.length === 0) return [];
    const branches = identities.flatMap(({ host, owner, name }) => [
      Prisma.sql`(LOWER("host") = LOWER(${host}::text) AND LOWER("owner") = LOWER(${owner}::text) AND LOWER("name") = LOWER(${name}::text))`,
      // A stored host is canonical (no trailing slash); a row written by hand may still carry one,
      // and it names the same host.
      Prisma.sql`(LOWER("host") = LOWER(${`${host}/`}::text) AND LOWER("owner") = LOWER(${owner}::text) AND LOWER("name") = LOWER(${name}::text))`,
    ]);
    const ids = await this.db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id" FROM "FleetRepo"
      WHERE "provider" = 'gitlab' AND (${Prisma.join(branches, ' OR ')})
      ORDER BY "createdAt" ASC, "id" ASC
      LIMIT ${MAX_GITLAB_REMOTE_CANDIDATES}
    `);
    if (ids.length === 0) return [];
    const rows = await this.db.fleetRepo.findMany({
      where: { id: { in: ids.map((row) => row.id) } },
      take: MAX_GITLAB_REMOTE_CANDIDATES,
    });
    // The filter's order is the answer's order (registration order, id as the tiebreak), so the
    // rows are replayed from it rather than in whatever order the hydration read returned them.
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.flatMap(({ id }) => {
      const row = byId.get(id);
      return row === undefined ? [] : [this.toDomain(row)];
    });
  }

  /**
   * US-002: the identity set an available-repos listing marks against — **every** GitHub repo of
   * github.com, oldest first (`id` as the tiebreak), with the project that owns it.
   *
   * The host comparison is literal case-insensitive equality and never Prisma's `mode: 'insensitive'`
   * (which compiles to `ILIKE`, where `_` is a wildcard): the stored host is either
   * `https://github.com` or a hand-written `https://github.com/`, and both name the same host. GitHub
   * Enterprise rows are another host, so they are not part of the answer.
   *
   * A project's soft delete does not filter its rows out: the row still holds the unique identity, so
   * the listing must answer "registered, in a deleted project" rather than "free".
   *
   * The projection is **complete**: it is read in pages of `GITHUB_COM_IDENTITY_PAGE` keyed on
   * `(createdAt, id)` until a short page ends it, so a repo registered in a later page still marks its
   * listed repo as registered instead of being offered as free (registering it would answer 409). The
   * page bound `MAX_GITHUB_COM_IDENTITY_PAGES` is the loop's safety net, not a truncation point: when
   * it is reached the read fails rather than answer an incomplete set, because an incomplete set is
   * exactly what would mislabel a registered repo.
   *
   * Every page is one bounded statement, and each is hydrated before the next one is read, so the
   * answer is assembled in registration order without holding the whole table in one query.
   */
  async listGithubComIdentities(): Promise<GithubComIdentity[]> {
    const identities: GithubComIdentity[] = [];
    let after: { createdAt: Date; id: string } | null = null;

    for (let page = 1; page <= MAX_GITHUB_COM_IDENTITY_PAGES; page += 1) {
      const rows = await this.githubIdentityPage(after);
      if (rows.length === 0) return identities;
      identities.push(...await this.hydrateIdentities(rows.map((row) => row.id)));
      if (rows.length < GITHUB_COM_IDENTITY_PAGE) return identities;
      const last = rows[rows.length - 1];
      after = { createdAt: last.createdAt, id: last.id };
    }

    const message = `GitHub identity projection stopped at ${MAX_GITHUB_COM_IDENTITY_PAGES} pages of ${GITHUB_COM_IDENTITY_PAGE} rows: `
      + 'the available-repos listing cannot be marked from an incomplete set';
    this.logger.error(message);
    throw new Error(message);
  }

  /** One page of the identity projection, in registration order, after the last row of the previous one. */
  private githubIdentityPage(after: { createdAt: Date; id: string } | null): Promise<Array<{ id: string; createdAt: Date }>> {
    // Row-value comparison on `(createdAt, id)`: `id` is unique, so the tuple is too and no row is
    // skipped or repeated across pages, however many rows share a registration instant.
    const cursor = after === null
      ? Prisma.empty
      : Prisma.sql`AND ("createdAt", "id") > (${after.createdAt}::timestamptz, ${after.id}::text)`;
    return this.db.$queryRaw<Array<{ id: string; createdAt: Date }>>(Prisma.sql`
      SELECT "id", "createdAt" FROM "FleetRepo"
      WHERE "provider" = 'github'
        AND (LOWER("host") = LOWER('https://github.com'::text) OR LOWER("host") = LOWER('https://github.com/'::text))
        ${cursor}
      ORDER BY "createdAt" ASC, "id" ASC
      LIMIT ${GITHUB_COM_IDENTITY_PAGE}
    `);
  }

  /** The identities of one page's rows, in the given order (the SQL order survives the hydration). */
  private async hydrateIdentities(ids: readonly string[]): Promise<GithubComIdentity[]> {
    if (ids.length === 0) return [];
    const rows = await this.db.fleetRepo.findMany({
      where: { id: { in: [...ids] } },
      take: GITHUB_COM_IDENTITY_PAGE,
      select: { id: true, owner: true, name: true, project: { select: { slug: true, name: true, deletedAt: true } } },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      if (row === undefined) return [];
      return [{
        id: row.id,
        owner: row.owner,
        name: row.name,
        project: { slug: row.project.slug, name: row.project.name, deleted: row.project.deletedAt !== null },
      }];
    });
  }

  /** SELECT ... FOR UPDATE on the repo row (the nax flow entry's creation lock). */
  async lockById(id: string): Promise<FleetRepoRecord | null> {
    const rows = await this.db.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "FleetRepo" WHERE "id" = ${id} FOR UPDATE`;
    if (rows.length === 0) return null;
    return this.findById(id);
  }

  /** The project's anchor repo (S5b-R13): oldest `createdAt`, ties by smallest `id`. */
  async findAnchor(projectId: string): Promise<FleetRepoRecord | null> {
    const row = await this.db.fleetRepo.findFirst({ where: { projectId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    return row ? this.toDomain(row) : null;
  }

  /**
   * US-003: the repos due for an auto-review pass at `now`, in the order the pass should take them.
   *
   * The due rule is one statement, because it is the answer and not a page the caller filters: the
   * eligible rows of today's provider/credential filter whose last poll is null or at least their
   * backup interval old. `backupIntervalMinutes` mirrors `effectiveReviewTiming` in SQL — the repo's
   * own minutes while its effective trigger is `interval`, else the instance minutes — so a repo on
   * `instant` (or with no per-repo timing) falls back to the instance interval.
   *
   * The order is last-polled ascending with nulls first, then id: the longest-waiting repo goes first,
   * so repos past the page limit cannot starve behind rows that keep coming due. Rows are replayed in
   * that order after hydration, so the SQL order survives the second read.
   */
  async findDueAutoReviewPage(now: Date, setting: FleetReviewSettingValue, limit: number): Promise<FleetRepoRecord[]> {
    const effectiveTrigger = Prisma.sql`CASE WHEN r."autoReviewTrigger" IN ('instant', 'interval') THEN r."autoReviewTrigger" ELSE ${setting.trigger}::text END`;
    const backupMinutes = Prisma.sql`CASE WHEN (${effectiveTrigger}) = 'interval' AND r."autoReviewIntervalMinutes" IS NOT NULL
      THEN r."autoReviewIntervalMinutes" ELSE ${setting.intervalMinutes}::int END`;
    const ids = await this.db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT r."id" AS "id"
      FROM "FleetRepo" AS r
      JOIN "Project" AS p ON p."id" = r."projectId"
      LEFT JOIN "FleetRepoGitlabCredential" AS c ON c."repoId" = r."id"
      WHERE r."autoReview" = TRUE
        AND p."deletedAt" IS NULL
        AND (
          (r."provider" = 'github' AND r."githubInstallationId" IS NOT NULL)
          OR (r."provider" = 'gitlab' AND c."repoId" IS NOT NULL)
        )
        AND (
          r."autoReviewLastPolledAt" IS NULL
          OR r."autoReviewLastPolledAt" <= (${now.toISOString()}::timestamptz AT TIME ZONE 'UTC') - ((${backupMinutes}) * INTERVAL '1 minute')
        )
      ORDER BY r."autoReviewLastPolledAt" ASC NULLS FIRST, r."id" ASC
      LIMIT ${limit}
    `);
    if (ids.length === 0) return [];
    const rows = await this.db.fleetRepo.findMany({ where: { id: { in: ids.map((row) => row.id) } }, take: limit });
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.flatMap(({ id }) => {
      const row = byId.get(id);
      return row === undefined ? [] : [this.toDomain(row)];
    });
  }

  /** US-003: stamps the repo as polled at `at`, so the due rule waits one backup interval before taking it again. */
  async markAutoReviewPolled(id: string, at: Date): Promise<void> {
    await this.db.fleetRepo.update({ where: { id }, data: { autoReviewLastPolledAt: at } });
  }

  async findPage(filters: { projectId?: string }, page: IPageOption): Promise<IPageResult<FleetRepoRecord>> {
    const where: Prisma.FleetRepoWhereInput = filters.projectId ? { projectId: filters.projectId } : {};
    const rows = await Paginate(this.db.fleetRepo, page, { where, orderBy: [{ owner: 'asc' }, { name: 'asc' }, { id: 'asc' }], include: REPO_WRITE_INCLUDE });
    return rows.remap((m) => this.toDomain(m));
  }

  /** The repo's stored rule override (#370), with its rule bodies. */
  async findRuleOverride(repoId: string): Promise<FleetRepoRuleOverrideRecord | null> {
    const row = await this.db.fleetRepoRuleOverride.findUnique({ where: { repoId } });
    return row ? toOverrideRecord(row) : null;
  }

  /** Stores the repo's rule override, replacing an earlier one. */
  async upsertRuleOverride(
    repoId: string,
    input: RuleOverrideInput,
    sha256: string,
    actor: RuleOverrideActor,
  ): Promise<FleetRepoRuleOverrideRecord> {
    const data = {
      rules: input.rules,
      rulesMode: input.rulesMode,
      contextContent: input.context?.content ?? null,
      contextMode: input.context?.mode ?? null,
      ruleFiles: input.rules.length,
      sha256,
      updatedById: actor.id,
      updatedByType: actor.type,
    };
    const row = await this.db.fleetRepoRuleOverride.upsert({
      where: { repoId },
      create: { repoId, ...data },
      update: data,
    });
    return toOverrideRecord(row);
  }

  /** Removes the repo's rule override; false when there was none. */
  async deleteRuleOverride(repoId: string): Promise<boolean> {
    const removed = await this.db.fleetRepoRuleOverride.deleteMany({ where: { repoId } });
    return removed.count > 0;
  }

  async delete(id: string): Promise<void> {
    await this.db.fleetRepo.delete({ where: { id } });
  }

  /**
   * US-009 (finding 5): the file cleanup work of the repo's terminal jobs, copied out of the rows the delete
   * cascade is about to erase. Every page is bounded (the API data rule); the id cursor makes the read both
   * complete for a repo with a long history and stable while rows are already gone.
   *
   * A job without a finish time is not captured: the retention pass decides eligibility by `finishedAt`
   * against its cutoff, so such a job has nothing to compare and the existing pass never expires it either.
   */
  async captureCleanupTargets(repoId: string): Promise<number> {
    let after: string | null = null;
    let captured = 0;
    for (;;) {
      const jobs = await this.db.fleetJob.findMany({
        where: {
          repoId,
          state: { in: [...TERMINAL_STATES] },
          finishedAt: { not: null },
          ...(after === null ? {} : { id: { gt: after } }),
        },
        orderBy: { id: 'asc' },
        take: CLEANUP_CAPTURE_PAGE,
        select: {
          id: true,
          leaseEpoch: true,
          finishedAt: true,
          artifacts: { select: { storageKey: true }, orderBy: { leaseEpoch: 'asc' } },
        },
      });
      if (jobs.length > 0) {
        // One record per job (unique jobId), so a capture that is retried in a second transaction adds
        // nothing rather than doubling the work.
        await this.db.fleetRetiredJobCleanup.createMany({
          data: jobs.map((job) => ({
            jobId: job.id,
            leaseEpoch: job.leaseEpoch,
            finishedAt: job.finishedAt as Date,
            bundleKeys: job.artifacts.map((artifact) => artifact.storageKey),
          })),
          skipDuplicates: true,
        });
        captured += jobs.length;
      }
      if (jobs.length < CLEANUP_CAPTURE_PAGE) return captured;
      after = jobs[jobs.length - 1].id;
    }
  }

  /**
   * The compare-and-set turn-off (auto-review spec, call 4). One statement, so a pass that read a stale repo
   * list cannot turn off a repo someone else has just re-enabled: the `autoReviewEnabledById` predicate fails
   * on the re-enabled row. Profiles and cost stay, so a later re-enable keeps the enabler's settings.
   */
  async disableAutoReviewIf(id: string, expectedEnablerId: string): Promise<boolean> {
    const changed = await this.db.fleetRepo.updateMany({
      where: { id, autoReview: true, autoReviewEnabledById: expectedEnablerId },
      data: { autoReview: false, autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null },
    });
    return changed.count === 1;
  }

  /** Clears comment-command enablement only while the expected principal is still the enabler. */
  async disableCommentCommandsIf(id: string, expectedEnablerId: string): Promise<boolean> {
    const changed = await this.db.fleetRepo.updateMany({
      where: { id, commentCommands: true, commentCommandsEnabledById: expectedEnablerId },
      data: {
        commentCommands: false, commentCommandsEnabledById: null,
        commentCommandsEnabledByType: null, commentCommandsEnabledAt: null,
      },
    });
    return changed.count === 1;
  }

  countUnfinishedJobs(repoId: string): Promise<number> {
    return this.db.fleetJob.count({ where: { repoId, state: { in: [...ACTIVE_STATES] } } });
  }

  async lockForDelete(id: string): Promise<void> {
    await this.db.$queryRaw`SELECT "id" FROM "FleetRepo" WHERE "id" = ${id} FOR UPDATE`;
  }
}
