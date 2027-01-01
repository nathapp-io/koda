import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import { FLEET_ENVIRONMENTS_MAX } from '../environments/domain/fleet-environment.domain';
import type {
  EnvironmentVersion,
  IReleaseWatchRepository,
  ReleaseRepoPage,
  RepoReleaseRecord,
  StoredEnvironment,
  StoredRelease,
  UndeployedRelease,
  UndeployedState,
  UnreleasedWork,
  WatchedEnvironment,
  WatchedReleaseRepo,
} from './release-watch.domain';

type WatchedRow = Omit<WatchedReleaseRepo, 'enabledAt' | 'githubInstallationId'> & {
  releaseWatchEnabledAt: Date | null;
  githubInstallationId: bigint | null;
};

/** One `FleetEnvironment` row as the raw read answers it. */
interface EnvironmentRow {
  id: string;
  url: string;
  versionField: string;
  behindSince: Date | null;
}

/** US-008: one repository waiting for a release, as the raw read answers it. */
interface UnreleasedRow {
  repoId: string;
  owner: string;
  name: string;
  defaultBranch: string;
  projectSlug: string;
  tag: string;
  commits: number;
  oldestUnreleasedAt: Date;
}

/** US-008: one environment waiting to be read or to catch up, as the raw read answers it. */
interface UndeployedRow {
  environmentId: string;
  environmentName: string;
  repoId: string;
  owner: string;
  name: string;
  projectSlug: string;
  state: UndeployedState;
  version: string | null;
  tag: string | null;
  since: Date;
}

function watched(row: WatchedRow): WatchedReleaseRepo | null {
  if (row.githubInstallationId === null) return null;
  return {
    id: row.id, owner: row.owner, name: row.name, defaultBranch: row.defaultBranch,
    githubInstallationId: row.githubInstallationId, enabledAt: row.releaseWatchEnabledAt,
  };
}

/**
 * FleetRepoRelease is keyed by repoId, not id: the generic repository base assumes id, so this store
 * implements its narrow domain interface directly (the same exception as the CI run store).
 */
@Injectable()
export class PrismaReleaseWatchRepository implements IReleaseWatchRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  async listWatchedRepos(page: ReleaseRepoPage): Promise<WatchedReleaseRepo[]> {
    const rows = await this.prisma.client.fleetRepo.findMany({
      where: {
        releaseWatch: true, provider: 'github', githubInstallationId: { not: null },
        project: { deletedAt: null },
        ...(page.afterId === null ? {} : { id: { gt: page.afterId } }),
      },
      select: {
        id: true, owner: true, name: true, defaultBranch: true,
        githubInstallationId: true, releaseWatchEnabledAt: true,
      },
      orderBy: { id: 'asc' },
      take: page.take,
    });
    return rows.flatMap((row) => {
      const repo = watched(row);
      return repo === null ? [] : [repo];
    });
  }

  async lockWatchedRepo(repoId: string): Promise<WatchedReleaseRepo | null> {
    // The setting writer locks this same row. The lock is held until the caller's transaction commits,
    // and the predicates and enablement timestamp fence observations of an earlier watch period.
    const rows = await this.prisma.client.$queryRaw<WatchedRow[]>(Prisma.sql`
      SELECT repo."id", repo."owner", repo."name", repo."defaultBranch",
             repo."githubInstallationId", repo."releaseWatchEnabledAt"
      FROM "FleetRepo" repo
      JOIN "Project" project ON project."id" = repo."projectId"
      WHERE repo."id" = ${repoId}
        AND repo."releaseWatch" = true
        AND repo."provider" = 'github'
        AND repo."githubInstallationId" IS NOT NULL
        AND project."deletedAt" IS NULL
      FOR UPDATE OF repo
    `);
    return rows[0] === undefined ? null : watched(rows[0]);
  }

  async readWatchedRepo(repoId: string): Promise<WatchedReleaseRepo | null> {
    // The same predicates as `listWatchedRepos`, without the lock: this read only decides whether
    // the pass may still send a request to an environment's address.
    const row = await this.prisma.client.fleetRepo.findFirst({
      where: {
        id: repoId, releaseWatch: true, provider: 'github', githubInstallationId: { not: null },
        project: { deletedAt: null },
      },
      select: {
        id: true, owner: true, name: true, defaultBranch: true,
        githubInstallationId: true, releaseWatchEnabledAt: true,
      },
    });
    return row === null ? null : watched(row);
  }

  async storeRelease(record: RepoReleaseRecord): Promise<void> {
    const { repoId, ...facts } = record;
    await this.prisma.client.fleetRepoRelease.upsert({
      where: { repoId }, create: { repoId, ...facts }, update: facts,
    });
  }

  async listEnvironments(repoId: string): Promise<WatchedEnvironment[]> {
    return this.prisma.client.fleetEnvironment.findMany({
      where: { repoId },
      select: { id: true, url: true, versionField: true },
      orderBy: { name: 'asc' },
      // An installation keeps at most FLEET_ENVIRONMENTS_MAX environments, so this is every one.
      take: FLEET_ENVIRONMENTS_MAX,
    });
  }

  async readEnvironment(id: string): Promise<StoredEnvironment | null> {
    // The row lock fences a change of the address: the writer of a new `url` or `versionField`
    // locks this same row, so the read below sees a committed change and the write is skipped.
    const rows = await this.prisma.client.$queryRaw<EnvironmentRow[]>(Prisma.sql`
      SELECT env."id", env."url", env."versionField", env."behindSince"
      FROM "FleetEnvironment" env
      WHERE env."id" = ${id}
      FOR UPDATE
    `);
    const row = rows[0];
    if (row === undefined) return null;
    return {
      id: row.id, url: row.url, versionField: row.versionField, behindSince: row.behindSince,
    };
  }

  async readRelease(repoId: string): Promise<StoredRelease | null> {
    return this.prisma.client.fleetRepoRelease.findUnique({
      where: { repoId },
      select: { tag: true, taggedAt: true },
    });
  }

  async storeEnvironmentVersion(id: string, version: EnvironmentVersion): Promise<void> {
    await this.prisma.client.fleetEnvironment.update({ where: { id }, data: version });
  }

  async listUnreleased(projectId: string | null, now: Date, limit: number): Promise<UnreleasedWork[]> {
    const inProject = projectId === null ? Prisma.empty : Prisma.sql`AND repo."projectId" = ${projectId}`;
    // `oldestUnreleasedAt` is a timestamp without time zone, so the bound instant is turned into the
    // same kind of value in UTC first: comparing it with a timestamptz expression would read the
    // stored timestamp in the session's time zone, and the interval subtraction would count calendar
    // days across a DST boundary. All three waiting thresholds below use this bound.
    const boundNow = Prisma.sql`(${now.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
    // A watched repository is the one `listWatchedRepos` names: the switch is on, on GitHub, with an
    // installation and a project that is not deleted. The days are the repository's own.
    return this.prisma.client.$queryRaw<UnreleasedRow[]>(Prisma.sql`
      SELECT repo."id" AS "repoId", repo."owner", repo."name", repo."defaultBranch",
             project."slug" AS "projectSlug", release."tag",
             release."unreleasedCommits" AS "commits", release."oldestUnreleasedAt"
      FROM "FleetRepoRelease" release
      JOIN "FleetRepo" repo ON repo."id" = release."repoId"
      JOIN "Project" project ON project."id" = repo."projectId"
      WHERE repo."releaseWatch" = true
        AND repo."provider" = 'github'
        AND repo."githubInstallationId" IS NOT NULL
        AND project."deletedAt" IS NULL
        AND release."tag" IS NOT NULL
        AND release."unreleasedCommits" > 0
        AND release."oldestUnreleasedAt" IS NOT NULL
        AND release."oldestUnreleasedAt" <= ${boundNow} - (repo."releaseWatchDays" * INTERVAL '1 day')
        ${inProject}
      ORDER BY release."oldestUnreleasedAt" ASC, repo."id" ASC
      LIMIT ${limit}
    `);
  }

  async listUndeployed(projectId: string | null, now: Date, limit: number): Promise<UndeployedRelease[]> {
    const inProject = projectId === null ? Prisma.empty : Prisma.sql`AND repo."projectId" = ${projectId}`;
    // The same UTC timestamp without time zone as `listUnreleased`: `watchedFrom`, `readAt` and
    // `behindSince` are timestamps without time zone too.
    const boundNow = Prisma.sql`(${now.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
    const dayAgo = Prisma.sql`${boundNow} - INTERVAL '24 hours'`;
    // An environment is unread when the latest of its read, its addition and the switch's moment is 24
    // hours ago (`GREATEST` ignores the nulls); being behind is read from the release koda stored.
    return this.prisma.client.$queryRaw<UndeployedRow[]>(Prisma.sql`
      SELECT waiting."environmentId", waiting."environmentName", waiting."repoId", waiting."owner",
             waiting."name", waiting."projectSlug", waiting."version", waiting."tag",
             CASE WHEN waiting."quietSince" <= ${dayAgo}
                  THEN 'unread' ELSE 'behind' END AS "state",
             CASE WHEN waiting."quietSince" <= ${dayAgo}
                  THEN waiting."quietSince" ELSE waiting."behindSince" END AS "since"
      FROM (
        SELECT env."id" AS "environmentId", env."name" AS "environmentName", repo."id" AS "repoId",
               repo."owner", repo."name", project."slug" AS "projectSlug", env."version", release."tag",
               env."behindSince", repo."releaseWatchDays" AS "days",
               GREATEST(env."watchedFrom", env."readAt", repo."releaseWatchEnabledAt") AS "quietSince"
        FROM "FleetEnvironment" env
        JOIN "FleetRepo" repo ON repo."id" = env."repoId"
        JOIN "Project" project ON project."id" = repo."projectId"
        LEFT JOIN "FleetRepoRelease" release ON release."repoId" = repo."id"
        WHERE repo."releaseWatch" = true
          AND repo."provider" = 'github'
          AND repo."githubInstallationId" IS NOT NULL
          AND project."deletedAt" IS NULL
          ${inProject}
      ) waiting
      WHERE waiting."quietSince" <= ${dayAgo}
         OR (waiting."behindSince" IS NOT NULL
             AND waiting."behindSince" <= ${boundNow} - (waiting."days" * INTERVAL '1 day')
             AND waiting."tag" IS NOT NULL)
      ORDER BY CASE WHEN waiting."quietSince" <= ${dayAgo}
                    THEN waiting."quietSince" ELSE waiting."behindSince" END ASC,
               waiting."environmentId" ASC
      LIMIT ${limit}
    `);
  }

  async staleWatchedRepoExists(projectId: string | null, staleBefore: Date): Promise<boolean> {
    // One bounded read with the project predicate in the query: a project dashboard never loads the
    // whole fleet's watched repositories to find out whether it is behind.
    const rows = await this.prisma.client.fleetRepo.findMany({
      where: {
        releaseWatch: true,
        provider: 'github',
        githubInstallationId: { not: null },
        project: { deletedAt: null, ...(projectId === null ? {} : { id: projectId }) },
        // Without a stored row the watch is late from the moment its switch was turned on; a repository
        // with neither a row nor a moment has never been watched and is not late. Both bounds are
        // inclusive: three whole intervals without a check is already late, so a read at exactly that
        // moment is partial and closes no finding of either waiting check.
        OR: [
          { release: { is: null }, releaseWatchEnabledAt: { lte: staleBefore } },
          { release: { is: { checkedAt: { lte: staleBefore } } } },
        ],
      },
      select: { id: true },
      take: 1,
    });
    return rows.length > 0;
  }
}
