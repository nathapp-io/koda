import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { Prisma, type PrismaClient } from '../../generated/prisma/client';
import { GlobalLock, lockGlobal } from '../../common/utils/advisory-lock';
import {
  FLEET_ENVIRONMENTS_MAX,
  type FleetEnvironmentEntry,
  type FleetEnvironmentPatch,
  type FleetEnvironmentRepo,
  type IFleetEnvironmentRepository,
  type NewFleetEnvironment,
} from './domain/fleet-environment.domain';

interface EnvironmentRow {
  id: string;
  repoId: string;
  name: string;
  url: string;
  versionField: string;
  watchedFrom: Date;
  version: string | null;
  readAt: Date | null;
  behindSince: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The repository facts every environment read carries, so one query answers the whole list. */
interface RepoFactsRow {
  projectId: string;
  owner: string;
  name: string;
  releaseWatch: boolean;
  release: { tag: string | null } | null;
}

interface EntryRow extends EnvironmentRow {
  repo: RepoFactsRow;
}

/**
 * The repository facts of an entry: `<owner>/<name>`, the owning project and the release-watch
 * switch with the tag koda last saw. Selected rather than included whole, so a read of the
 * environments never loads the repository's credentials or its rule files.
 */
const ENTRY_INCLUDE = {
  repo: {
    select: {
      projectId: true,
      owner: true,
      name: true,
      releaseWatch: true,
      release: { select: { tag: true } },
    },
  },
} as const;

const toEntry = (row: EntryRow): FleetEnvironmentEntry => ({
  id: row.id,
  repoId: row.repoId,
  name: row.name,
  url: row.url,
  versionField: row.versionField,
  watchedFrom: row.watchedFrom,
  version: row.version,
  readAt: row.readAt,
  behindSince: row.behindSince,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  repoOwner: row.repo.owner,
  repoName: row.repo.name,
  projectId: row.repo.projectId,
  watching: row.repo.releaseWatch,
  releaseTag: row.repo.release?.tag ?? null,
});

/**
 * US-004: the environment rows. Deliberately not an `AbstractPrismaRepository`, like
 * `PrismaHeartbeatRepository`: every method is a filtered read or write over a list of at most
 * `FLEET_ENVIRONMENTS_MAX` rows, and the list needs the repository facts a plain `IRepository`
 * cannot join.
 *
 * The two reads of `FleetRepo` belong to the same store on purpose: an environment is only ever
 * reached through its repository, and the create has to know whether that repository is a GitHub one
 * with an App installation before it writes anything.
 */
@Injectable()
export class PrismaFleetEnvironmentRepository implements IFleetEnvironmentRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private get db() {
    return this.prisma.client;
  }

  async list(): Promise<FleetEnvironmentEntry[]> {
    const rows = await this.db.fleetEnvironment.findMany({
      // A soft-deleted project keeps its rows but nothing it owns may be reported any more.
      where: { repo: { project: { deletedAt: null } } },
      orderBy: [{ repo: { owner: 'asc' } }, { repo: { name: 'asc' } }, { name: 'asc' }],
      include: ENTRY_INCLUDE,
      take: FLEET_ENVIRONMENTS_MAX,
    });
    return rows.map(toEntry);
  }

  async find(id: string): Promise<FleetEnvironmentEntry | null> {
    const row = await this.db.fleetEnvironment.findUnique({ where: { id }, include: ENTRY_INCLUDE });
    return row === null ? null : toEntry(row);
  }

  async lock(id: string): Promise<FleetEnvironmentEntry | null> {
    // The row lock is what a PATCH and the release-watch pass share: the pass reads this same row
    // `FOR UPDATE` before it writes a version, so a change of the address cannot be overwritten by a
    // version read from the old one.
    const rows = await this.db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT env."id" FROM "FleetEnvironment" env WHERE env."id" = ${id} FOR UPDATE
    `);
    if (rows.length === 0) return null;
    return this.find(id);
  }

  async findRepo(repoId: string): Promise<FleetEnvironmentRepo | null> {
    // A repository of a soft-deleted project is not one an environment can be added to: it would be hidden.
    const row = await this.db.fleetRepo.findFirst({
      where: { id: repoId, project: { deletedAt: null } },
      select: {
        id: true,
        projectId: true,
        owner: true,
        name: true,
        provider: true,
        githubInstallationId: true,
        releaseWatch: true,
        release: { select: { tag: true } },
      },
    });
    if (row === null) return null;
    return {
      id: row.id,
      projectId: row.projectId,
      owner: row.owner,
      name: row.name,
      provider: row.provider,
      githubInstallationId: row.githubInstallationId,
      releaseWatch: row.releaseWatch,
      releaseTag: row.release?.tag ?? null,
    };
  }

  /** Counts what `list` shows: an environment nobody can see or delete must not use up the quota. */
  count(): Promise<number> {
    return this.db.fleetEnvironment.count({ where: { repo: { project: { deletedAt: null } } } });
  }

  /** Serializes the `FLEET_ENVIRONMENTS_MAX` quota. Call inside `txManager.run` only. */
  async lockQuota(): Promise<void> {
    await lockGlobal(this.db, GlobalLock.ENVIRONMENT_QUOTA);
  }

  async create(data: NewFleetEnvironment): Promise<FleetEnvironmentEntry> {
    const row = await this.db.fleetEnvironment.create({
      data: {
        repoId: data.repoId,
        name: data.name,
        url: data.url,
        versionField: data.versionField,
        watchedFrom: data.watchedFrom,
      },
      include: ENTRY_INCLUDE,
    });
    return toEntry(row);
  }

  async update(id: string, patch: FleetEnvironmentPatch): Promise<FleetEnvironmentEntry | null> {
    // `update` throws P2025 on a missing row; the caller wants null, so write through `updateMany`
    // and read the row back with the repository facts its answer carries.
    const written = await this.db.fleetEnvironment.updateMany({ where: { id }, data: patch });
    if (written.count === 0) return null;
    return this.find(id);
  }

  async delete(id: string): Promise<boolean> {
    const result = await this.db.fleetEnvironment.deleteMany({ where: { id } });
    return result.count > 0;
  }
}
