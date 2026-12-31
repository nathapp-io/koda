import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { Prisma, PrismaClient, type FleetCiRun as CiRunRow } from '../../generated/prisma/client';
import {
  type CiRunBlockedBy,
  type CiRunRecord,
  type CiRerunOutcomeRow,
  type CiRerunRow,
  type CiRunSeenPatch,
  type CiTimeout,
  type ICiRunRepository,
  type NewCiRun,
  type WatchedCiRepo,
} from './ci-run.domain';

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
 * US-007: one row of the rerun read — the stored run beside the repository data a rerun needs. The lock
 * is one raw statement, because a typed read cannot say `FOR UPDATE`.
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
  rerunRequestedAt: Date | null;
  clearedAt: Date | null;
  projectId: string;
  owner: string;
  name: string;
  githubInstallationId: bigint | null;
  ciRerun: boolean;
}

const toCiRerunRow = (row: RerunRowRaw): CiRerunRow => ({
  id: row.id,
  projectId: row.projectId,
  owner: row.owner,
  name: row.name,
  githubInstallationId: row.githubInstallationId,
  ciRerun: row.ciRerun,
  runId: row.runId,
  workflow: row.workflow,
  prNumber: row.prNumber,
  headSha: row.headSha,
  url: row.url,
  timedOutJobs: row.timedOutJobs,
  blockedBy: row.blockedBy as CiRunBlockedBy | null,
  attempt: row.attempt,
  rerunRequestedAt: row.rerunRequestedAt,
  clearedAt: row.clearedAt,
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

  async listWatchedRepos(): Promise<WatchedCiRepo[]> {
    const rows = await this.db.fleetRepo.findMany({
      where: {
        ciRerun: true,
        provider: 'github',
        githubInstallationId: { not: null },
        project: { deletedAt: null },
      },
      select: {
        id: true, projectId: true, owner: true, name: true,
        githubInstallationId: true, ciRerunEnabledAt: true, ciCheckedAt: true,
      },
      orderBy: { id: 'asc' },
    });
    return rows.flatMap((row) => {
      const watched = toWatchedRepo(row);
      return watched === null ? [] : [watched];
    });
  }

  async findOpen(repoId: string): Promise<CiRunRecord[]> {
    const rows = await this.db.fleetCiRun.findMany({
      where: { repoId, clearedAt: null },
      orderBy: [{ endedAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toCiRunRecord);
  }

  async knownRunIds(repoId: string, runIds: readonly string[]): Promise<string[]> {
    if (runIds.length === 0) return [];
    const rows = await this.db.fleetCiRun.findMany({
      where: { repoId, runId: { in: [...runIds] } },
      select: { runId: true },
    });
    return rows.map((row) => row.runId);
  }

  async insert(data: NewCiRun): Promise<boolean> {
    // `skipDuplicates` keeps a second row for the same run from aborting the caller's transaction: the unique
    // index on (repoId, runId) skips the insert and no row answers.
    const rows = await this.db.fleetCiRun.createManyAndReturn({
      data: [{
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
      }],
      skipDuplicates: true,
      select: { id: true },
    });
    return rows.length > 0;
  }

  async updateSeen(id: string, seen: CiRunSeenPatch): Promise<void> {
    await this.db.fleetCiRun.updateMany({
      where: { id },
      data: { attempt: seen.attempt, status: seen.status, conclusion: seen.conclusion },
    });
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
        timedOutJobs: true, blockedBy: true, attempt: true, rerunRequestedAt: true, clearedAt: true,
        repo: {
          select: { projectId: true, owner: true, name: true, githubInstallationId: true, ciRerun: true },
        },
      },
    });
    if (row === null) return null;
    const { repo, ...run } = row;
    return toCiRerunRow({ ...run, ...repo });
  }

  async lockRerunRow(id: string): Promise<CiRerunRow | null> {
    // The lock only means anything inside the caller's transaction, so it is a raw read while the write it
    // guards (`markRerunRequested`) stays typed. `FOR UPDATE OF run` takes the run row alone: the repository
    // row is read here, not reserved, so no second lock order appears beside the caller's own.
    const rows = await this.db.$queryRaw<RerunRowRaw[]>(Prisma.sql`
      SELECT run."id", run."runId", run."workflow", run."prNumber", run."headSha", run."url",
             run."timedOutJobs", run."blockedBy", run."attempt", run."rerunRequestedAt", run."clearedAt",
             repo."projectId", repo."owner", repo."name", repo."githubInstallationId", repo."ciRerun"
      FROM "FleetCiRun" run
      JOIN "FleetRepo" repo ON repo."id" = run."repoId"
      WHERE run."id" = ${id}
      FOR UPDATE OF run
    `);
    const row = rows[0];
    return row === undefined ? null : toCiRerunRow(row);
  }

  async markRerunRequested(id: string, now: Date): Promise<void> {
    await this.db.fleetCiRun.updateMany({ where: { id }, data: { rerunRequestedAt: now } });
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
