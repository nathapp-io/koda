import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import type { IReleaseWatchRepository, ReleaseRepoPage, RepoReleaseRecord, WatchedReleaseRepo } from './release-watch.domain';

type WatchedRow = Omit<WatchedReleaseRepo, 'enabledAt' | 'githubInstallationId'> & {
  releaseWatchEnabledAt: Date | null;
  githubInstallationId: bigint | null;
};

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

  async storeRelease(record: RepoReleaseRecord): Promise<void> {
    const { repoId, ...facts } = record;
    await this.prisma.client.fleetRepoRelease.upsert({
      where: { repoId }, create: { repoId, ...facts }, update: facts,
    });
  }
}
