import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { Prisma, PrismaClient, type FleetCiRun as CiRunRow } from '../../generated/prisma/client';
import {
  FIRST_OPEN_ROWS_PAGE,
  FIRST_WATCHED_REPO_PAGE,
  type CiRunBlockedBy,
  type CiRunRecord,
  type CiRerunOutcomeRow,
  type CiRerunRow,
  type CiRunSeenPatch,
  type CiRunSeenUpdate,
  type CiTimeout,
  type ICiRunRepository,
  type NewCiRun,
  type OpenRowsPage,
  type WatchedCiRepo,
  type WatchedRepoPage,
} from './ci-run.domain';

/**
 * Rows per statement of a batched write. A pass over a repository with at least a hundred open pull
 * requests stays a bounded number of statements: never one per row, however many rows the pass saw.
 */
const WRITE_CHUNK = 200;

/** Splits a list into chunks of at most `size`, in order. */
function* chunks<T>(items: readonly T[], size: number): Generator<T[]> {
  for (let start = 0; start < items.length; start += size) yield items.slice(start, start + size);
}

/** What a watched repository's row answers; the installation is filtered non-null in the query. */
interface WatchedRepoRow {
  id: string;
  projectId: string;
  owner: string;
  name: string;
  githubInstallationId: bigint | null;
  ciRerunEnabledAt: Date | null;
  ciCheckedAt: Date | null;
}

const toWatchedRepo = (row: WatchedRepoRow): WatchedCiRepo | null => {
  if (row.githubInstallationId === null) return null;
  return {
    id: row.id,
    projectId: row.projectId,
    owner: row.owner,
    name: row.name,
    githubInstallationId: row.githubInstallationId,
    enabledAt: row.ciRerunEnabledAt,
    checkedAt: row.ciCheckedAt,
  };
};

const toCiRunRecord = (row: CiRunRow): CiRunRecord => ({
  id: row.id,
  repoId: row.repoId,
  runId: row.runId,
  workflow: row.workflow,
  prNumber: row.prNumber,
  headSha: row.headSha,
  url: row.url,
  timedOutJobs: row.timedOutJobs,
  blockedBy: row.blockedBy as CiRunBlockedBy | null,
  endedAt: row.endedAt,
  attempt: row.attempt,
  status: row.status,
  conclusion: row.conclusion,
  rerunRequestedAt: row.rerunRequestedAt,
  clearedAt: row.clearedAt,
  createdAt: row.createdAt,
});

/**
 * US-006: one row of the timeout read. `endedAt` is compared with its repository's `ciRerunEnabledAt`,
 * which Prisma's `where` cannot express across two tables, so the read is one raw statement.
 */
interface TimeoutRow {
  id: string;
  workflow: string;
  prNumber: number;
  url: string;
  timedOutJobs: string[];
  blockedBy: string | null;
  endedAt: Date;
  attempt: number;
  status: string;
  conclusion: string | null;
  projectId: string;
  owner: string;
  name: string;
  projectSlug: string;
}

/**
 * US-007: one row of the rerun read — the stored run beside the repository data a rerun needs. The locks
 * are raw statements, because a typed read cannot say `FOR UPDATE`.
 */
interface RerunRowRaw {
  id: string;
  runId: string;
  workflow: string;
  prNumber: number;
  headSha: string;
  url: string;
  timedOutJobs: string[];
  blockedBy: string | null;
  attempt: number;
  endedAt: Date;
  rerunRequestedAt: Date | null;
  clearedAt: Date | null;
  projectId: string;
  owner: string;
  name: string;
  githubInstallationId: bigint | null;
  ciRerun: boolean;
  ciRerunEnabledAt: Date | null;
  projectDeleted: boolean;
}

const toCiRerunRow = (row: RerunRowRaw): CiRerunRow => ({
  id: row.id,
  projectId: row.projectId,
  owner: row.owner,
  name: row.name,
  githubInstallationId: row.githubInstallationId,
  ciRerun: row.ciRerun,
  ciRerunEnabledAt: row.ciRerunEnabledAt,
  projectDeleted: row.projectDeleted,
  runId: row.runId,
  workflow: row.workflow,
  prNumber: row.prNumber,
  headSha: row.headSha,
  url: row.url,
  timedOutJobs: row.timedOutJobs,
  blockedBy: row.blockedBy as CiRunBlockedBy | null,
  attempt: row.attempt,
  endedAt: row.endedAt,
  rerunRequestedAt: row.rerunRequestedAt,
  clearedAt: row.clearedAt,
});

/** The columns of one stored run as the insert writes them. */
const toInsertData = (data: NewCiRun) => ({
  repoId: data.repoId,
  runId: data.runId,
  workflow: data.workflow,
  prNumber: data.prNumber,
  headSha: data.headSha,
  url: data.url,
  timedOutJobs: [...data.timedOutJobs],
  blockedBy: data.blockedBy,
  endedAt: data.endedAt,
  attempt: data.attempt,
  status: data.status,
  conclusion: data.conclusion,
  clearedAt: data.clearedAt,
});

const toCiTimeout = (row: TimeoutRow): CiTimeout => ({
  id: row.id,
  projectId: row.projectId,
  projectSlug: row.projectSlug,
  repo: `${row.owner}/${row.name}`,
  workflow: row.workflow,
  prNumber: row.prNumber,
  url: row.url,
  jobs: row.timedOutJobs,
  blockedBy: row.blockedBy as CiRunBlockedBy | null,
  endedAt: row.endedAt,
  attempt: row.attempt,
  status: row.status,
  conclusion: row.conclusion,
});

/**
 * US-003: the stored CI runs of the repositories that opted in. Transaction-scoped inside `txManager.run`
 * (nestjs-prisma ALS proxy), like `PrismaOperatorActionRepository`. Not an `AbstractPrismaRepository`: every
 * method is a filtered read, a conditional insert or a bookkeeping write.
 */
@Injectable()
export class PrismaCiRunRepository implements ICiRunRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private get db() {
    return this.prisma.client;
  }

  async listWatchedRepos(page: WatchedRepoPage = FIRST_WATCHED_REPO_PAGE): Promise<WatchedCiRepo[]> {
    const rows = await this.db.fleetRepo.findMany({
      where: {
        ciRerun: true,
        provider: 'github',
        githubInstallationId: { not: null },
        project: { deletedAt: null },
        ...(page.afterId === null ? {} : { id: { gt: page.afterId } }),
      },
      select: {
        id: true, projectId: true, owner: true, name: true,
        githubInstallationId: true, ciRerunEnabledAt: true, ciCheckedAt: true,
      },
      orderBy: { id: 'asc' },
      take: page.take,
    });
    return rows.flatMap((row) => {
      const watched = toWatchedRepo(row);
      return watched === null ? [] : [watched];
    });
  }

  async staleWatchedRepoExists(projectId: string | null, checkedBefore: Date): Promise<boolean> {
    // One bounded read with the project predicate in the query: a project dashboard never loads the whole
    // fleet's watched repositories to find out whether it is behind.
    const rows = await this.db.fleetRepo.findMany({
      where: {
        ciRerun: true,
        provider: 'github',
        githubInstallationId: { not: null },
        project: { deletedAt: null, ...(projectId === null ? {} : { id: projectId }) },
        // A null `ciCheckedAt` falls back to the enablement moment; a repository with neither is not late.
        OR: [
          { ciCheckedAt: { lt: checkedBefore } },
          { ciCheckedAt: null, ciRerunEnabledAt: { lt: checkedBefore } },
        ],
      },
      select: { id: true },
      take: 1,
    });
    return rows.length > 0;
  }

  async lockWatchedRepo(repoId: string): Promise<WatchedCiRepo | null> {
    // The repository row is what the switch write locks: holding it until the pass commits keeps a disable
    // from landing under the pass, and reading it here re-checks that the pass still belongs to this switch
    // period. A repository that is not watched any more answers nothing, so the pass is discarded.
    const rows = await this.db.$queryRaw<WatchedRepoRow[]>(Prisma.sql`
      SELECT repo."id", repo."projectId", repo."owner", repo."name", repo."githubInstallationId",
             repo."ciRerunEnabledAt", repo."ciCheckedAt"
      FROM "FleetRepo" repo
      JOIN "Project" project ON project."id" = repo."projectId"
      WHERE repo."id" = ${repoId}
        AND repo."ciRerun" = true
        AND repo."provider" = 'github'
        AND repo."githubInstallationId" IS NOT NULL
        AND project."deletedAt" IS NULL
      FOR UPDATE OF repo
    `);
    const row = rows[0];
    return row === undefined ? null : toWatchedRepo(row);
  }

  async findOpen(repoId: string, page: OpenRowsPage = FIRST_OPEN_ROWS_PAGE): Promise<CiRunRecord[]> {
    const rows = await this.db.fleetCiRun.findMany({
      where: {
        repoId,
        clearedAt: null,
        ...(page.after === null ? {} : {
          OR: [
            { endedAt: { gt: page.after.endedAt } },
            { endedAt: page.after.endedAt, id: { gt: page.after.id } },
          ],
        }),
      },
      orderBy: [{ endedAt: 'asc' }, { id: 'asc' }],
      take: page.take,
    });
    return rows.map(toCiRunRecord);
  }

  async knownRunIds(repoId: string, runIds: readonly string[]): Promise<string[]> {
    const unique = [...new Set(runIds)];
    if (unique.length === 0) return [];
    const known: string[] = [];
    // The ids come from a page of open pull requests, so the `in` list is chunked and every read is bounded.
    for (const chunk of chunks(unique, WRITE_CHUNK)) {
      const rows = await this.db.fleetCiRun.findMany({
        where: { repoId, runId: { in: chunk } },
        select: { runId: true },
        take: chunk.length,
      });
      known.push(...rows.map((row) => row.runId));
    }
    return known;
  }

  async insert(data: NewCiRun): Promise<boolean> {
    // `skipDuplicates` keeps a second row for the same run from aborting the caller's transaction: the unique
    // index on (repoId, runId) skips the insert and no row answers.
    const rows = await this.db.fleetCiRun.createManyAndReturn({
      data: [toInsertData(data)],
      skipDuplicates: true,
      select: { id: true },
    });
    return rows.length > 0;
  }

  async insertMany(rows: readonly NewCiRun[]): Promise<void> {
    if (rows.length === 0) return;
    for (const chunk of chunks(rows, WRITE_CHUNK)) {
      await this.db.fleetCiRun.createMany({ data: chunk.map(toInsertData), skipDuplicates: true });
    }
  }

  async updateSeen(id: string, seen: CiRunSeenPatch): Promise<void> {
    await this.db.fleetCiRun.updateMany({
      where: { id },
      data: { attempt: seen.attempt, status: seen.status, conclusion: seen.conclusion },
    });
  }

  async updateSeenMany(updates: readonly CiRunSeenUpdate[]): Promise<void> {
    if (updates.length === 0) return;
    // Rows that saw the same thing share one statement, so the number of statements follows the few
    // (attempt, status, conclusion) combinations a pass saw, not the number of open rows.
    const groups = new Map<string, { patch: CiRunSeenPatch; ids: string[] }>();
    for (const { id, attempt, status, conclusion } of updates) {
      const key = JSON.stringify([attempt, status, conclusion]);
      const group = groups.get(key) ?? { patch: { attempt, status, conclusion }, ids: [] };
      group.ids.push(id);
      groups.set(key, group);
    }
    for (const { patch, ids } of groups.values()) {
      for (const chunk of chunks(ids, WRITE_CHUNK)) {
        await this.db.fleetCiRun.updateMany({
          where: { id: { in: chunk } },
          data: { attempt: patch.attempt, status: patch.status, conclusion: patch.conclusion },
        });
      }
    }
  }

  async clear(ids: readonly string[], now: Date): Promise<void> {
    if (ids.length === 0) return;
    // Only an open row is stamped: a row that was cleared before keeps the moment it was cleared at.
    await this.db.fleetCiRun.updateMany({
      where: { id: { in: [...ids] }, clearedAt: null },
      data: { clearedAt: now },
    });
  }

  async markChecked(repoId: string, now: Date): Promise<void> {
    await this.db.fleetRepo.updateMany({ where: { id: repoId }, data: { ciCheckedAt: now } });
  }

  async pruneCleared(before: Date): Promise<number> {
    const { count } = await this.db.fleetCiRun.deleteMany({ where: { clearedAt: { lt: before } } });
    return count;
  }

  async listTimeouts(projectId: string | null, limit: number): Promise<CiTimeout[]> {
    const inProject = projectId === null ? Prisma.empty : Prisma.sql`AND repo."projectId" = ${projectId}`;
    const rows = await this.db.$queryRaw<TimeoutRow[]>(Prisma.sql`
      SELECT run."id", run."workflow", run."prNumber", run."url", run."timedOutJobs", run."blockedBy",
             run."endedAt", run."attempt", run."status", run."conclusion",
             repo."projectId", repo."owner", repo."name", project."slug" AS "projectSlug"
      FROM "FleetCiRun" run
      JOIN "FleetRepo" repo ON repo."id" = run."repoId"
      JOIN "Project" project ON project."id" = repo."projectId"
      WHERE run."clearedAt" IS NULL
        AND cardinality(run."timedOutJobs") > 0
        AND repo."ciRerun" = true
        AND run."endedAt" > repo."ciRerunEnabledAt"
        AND project."deletedAt" IS NULL
        ${inProject}
      ORDER BY run."endedAt" ASC, run."id" ASC
      LIMIT ${limit}
    `);
    return rows.map(toCiTimeout);
  }

  async findRerunRow(id: string): Promise<CiRerunRow | null> {
    const row = await this.db.fleetCiRun.findUnique({
      where: { id },
      select: {
        id: true, runId: true, workflow: true, prNumber: true, headSha: true, url: true,
        timedOutJobs: true, blockedBy: true, attempt: true, endedAt: true, rerunRequestedAt: true, clearedAt: true,
        repo: {
          select: {
            projectId: true, owner: true, name: true, githubInstallationId: true, ciRerun: true,
            ciRerunEnabledAt: true, project: { select: { deletedAt: true } },
          },
        },
      },
    });
    if (row === null) return null;
    const { repo, ...run } = row;
    const { project, ...rerunRepo } = repo;
    return toCiRerunRow({ ...run, ...rerunRepo, projectDeleted: project.deletedAt !== null });
  }

  async lockRerunRow(id: string): Promise<CiRerunRow | null> {
    // The lock only means anything inside the caller's transaction, so it is a raw read while the write it
    // guards (`markRerunRequested`) stays typed. The repository row is locked first and the run row second —
    // the same order the switch write (which locks the repository) and a poll pass take — so a concurrent
    // disable is serialised with the claim and cannot commit under it, and the repository values read here
    // are the committed current ones rather than the snapshot `prepare` saw.
    const locked = await this.db.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT repo."id"
      FROM "FleetCiRun" run
      JOIN "FleetRepo" repo ON repo."id" = run."repoId"
      WHERE run."id" = ${id}
      FOR UPDATE OF repo
    `);
    if (locked.length === 0) return null;
    const rows = await this.db.$queryRaw<RerunRowRaw[]>(Prisma.sql`
      SELECT run."id", run."runId", run."workflow", run."prNumber", run."headSha", run."url",
             run."timedOutJobs", run."blockedBy", run."attempt", run."endedAt", run."rerunRequestedAt",
             run."clearedAt", repo."projectId", repo."owner", repo."name", repo."githubInstallationId",
             repo."ciRerun", repo."ciRerunEnabledAt", project."deletedAt" IS NOT NULL AS "projectDeleted"
      FROM "FleetCiRun" run
      JOIN "FleetRepo" repo ON repo."id" = run."repoId"
      JOIN "Project" project ON project."id" = repo."projectId"
      WHERE run."id" = ${id}
      FOR UPDATE OF run
    `);
    const row = rows[0];
    return row === undefined ? null : toCiRerunRow(row);
  }

  async markRerunRequested(id: string, now: Date): Promise<void> {
    await this.db.fleetCiRun.updateMany({ where: { id }, data: { rerunRequestedAt: now } });
  }

  async releaseRerunRequest(id: string, requestedAt: Date): Promise<void> {
    await this.db.fleetCiRun.updateMany({
      where: { id, rerunRequestedAt: requestedAt }, data: { rerunRequestedAt: null },
    });
  }

  async findOutcomeRow(id: string): Promise<CiRerunOutcomeRow | null> {
    const row = await this.db.fleetCiRun.findUnique({
      where: { id },
      select: {
        attempt: true, status: true, conclusion: true, clearedAt: true,
        repo: { select: { ciRerun: true, ciCheckedAt: true, project: { select: { deletedAt: true } } } },
      },
    });
    if (row === null) return null;
    return {
      attempt: row.attempt,
      status: row.status,
      conclusion: row.conclusion,
      clearedAt: row.clearedAt,
      ciRerun: row.repo.ciRerun,
      ciCheckedAt: row.repo.ciCheckedAt,
      projectDeleted: row.repo.project.deletedAt !== null,
    };
  }
}
