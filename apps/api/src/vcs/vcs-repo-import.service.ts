import { Inject, Injectable, Logger } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { AuditRecorder } from '../audit/audit-recorder.service';
import { committedEffect } from '../common/committed-effects';
import { ConflictAppException } from '../common/exceptions/conflict-app.exception';
import { isUniqueViolation } from '../common/utils/prisma-errors';
import { VCS_CFG, type IVcsConfig } from '../config/vcs.config';
import { AfterCommitService } from '../permissions/after-commit.service';
import type { VcsBoundRepoDomain, VcsConnectionDomain, VcsSyncLogDomain } from './domain/vcs.domain';
import {
  IVcsRepository,
  VCS_REPOSITORY,
  type CreateVcsConnectionData,
  type UpdateVcsConnectionData,
} from './domain/vcs.repository';
import type { RepoImportDto, RepoImportSettingsDto, RepoImportSyncMode } from './dto/repo-import.dto';
import { VcsPollingService } from './vcs-polling.service';

/** A record of a repository: `fleetRepoId` is set (the legacy record of a project has none). */
type RepoBoundRecord = VcsConnectionDomain & { fleetRepoId: string };

/**
 * US-006: the per-repo issue-import records of a project — list and create. US-007 adds update,
 * delete and the polling-schedule effects.
 *
 * A repo-bound record is a `VcsConnection` with `fleetRepoId` set; it names no token, so nothing here
 * reads or writes the deployment's encryption key. Every `/:repoId` entry point resolves its target
 * through this service, so a record of another project is never read or written through a project's
 * routes (`requireRepo`, `requireRecord`, `assertNoRecord`).
 */
@Injectable()
export class VcsRepoImportService {
  private readonly logger = new Logger(VcsRepoImportService.name);

  constructor(
    @Inject(VCS_REPOSITORY) private readonly vcsRepo: IVcsRepository,
    @Inject(VCS_CFG) private readonly vcsConfig: IVcsConfig,
    private readonly audit: AuditRecorder,
    private readonly vcsPollingService: VcsPollingService,
    private readonly afterCommit: AfterCommitService,
  ) {}

  /**
   * The project's repo-bound records, ordered by creation (the repository's own order). Not paged: one
   * entry per repository of the project, so the answer is bounded by the project's repo count.
   */
  async list(projectId: string): Promise<RepoImportDto[]> {
    const records = (await this.vcsRepo.findVcsConnectionsByProjectId(projectId))
      .filter((record): record is RepoBoundRecord => record.fleetRepoId !== null);
    if (records.length === 0) return [];

    // One query for every record's newest log, instead of one per record.
    const latest = await this.vcsRepo.findLatestSyncLogs(records.map((record) => record.id));
    const byConnection = new Map(latest.map((log) => [log.vcsConnectionId, log]));
    return records.map((record) => this.toDto(record, record.fleetRepoId, byConnection.get(record.id) ?? null));
  }

  /** The `FleetRepo` of THIS project, or 404 — the preflight every `/:repoId` route runs. */
  async requireRepo(projectId: string, repoId: string): Promise<VcsBoundRepoDomain> {
    const repo = await this.vcsRepo.findProjectRepo(projectId, repoId);
    if (repo === null) throw new NotFoundAppException({}, 'vcs');
    return repo;
  }

  /** 409 when the repo already has a record: `VcsConnection.fleetRepoId` is unique. */
  async assertNoRecord(repoId: string): Promise<void> {
    if (await this.vcsRepo.findVcsConnectionByRepoId(repoId)) throw this.alreadyExists();
  }

  /**
   * US-007: the repo-bound record of `repoId` **of this project**, or 404.
   *
   * The lookup is by the unique `fleetRepoId`, so the project comparison is what keeps another
   * project's record out of this project's routes. Every `PATCH`, `DELETE` and sync reads its target
   * through here — the controller before the approval gate, the command again when it executes.
   */
  async requireRecord(projectId: string, repoId: string): Promise<RepoBoundRecord> {
    const record = await this.vcsRepo.findVcsConnectionByRepoId(repoId);
    if (record === null || record.fleetRepoId === null || record.projectId !== projectId) {
      throw new NotFoundAppException({}, 'vcs');
    }
    return record as RepoBoundRecord;
  }

  /**
   * Create the repo-bound import of `repoId`.
   *
   * Resolves the repo again, because this also runs when an approved request executes: a repo no longer
   * in the project answers 404 and a record created in the meantime 409, so an approval never writes
   * outside the project or beside an existing record. The identity (owner/name) follows the project's
   * legacy record when that record names the same repository, so issues already imported under the
   * legacy casing are not imported a second time.
   */
  async create(projectId: string, repoId: string, settings: RepoImportSettingsDto): Promise<RepoImportDto> {
    const repo = await this.requireRepo(projectId, repoId);
    await this.assertNoRecord(repoId);
    const identity = await this.repoIdentity(projectId, repo);

    const data: CreateVcsConnectionData = {
      projectId,
      provider: repo.provider,
      repoOwner: identity.repoOwner,
      repoName: identity.repoName,
      encryptedToken: null,
      fleetRepoId: repoId,
      syncMode: settings.syncMode ?? 'polling',
      allowedAuthors: JSON.stringify(settings.allowedAuthors ?? []),
      pollingIntervalMs: settings.pollingIntervalMs ?? this.vcsConfig.defaultPollingIntervalMs,
      webhookSecret: null,
      isActive: true,
    };

    try {
      const record = await this.audit.audited(
        () => this.vcsRepo.createVcsConnection(data),
        (created) => ({
          key: 'vcs.connection.create',
          resourceType: 'vcs-connection',
          resourceId: created.id,
          projectId,
          summary: `${created.provider} ${created.repoOwner}/${created.repoName}`,
        }),
      );
      await this.refreshAfterCommit(record.id);
      return this.toDto(record, repoId, null);
    } catch (error) {
      // A record created between `assertNoRecord` and this insert loses the race on the unique
      // `fleetRepoId` index, which is the same 409 the pre-check answers (never a 500).
      if (isUniqueViolation(error, 'fleetRepoId')) throw this.alreadyExists();
      throw error;
    }
  }

  /**
   * US-007: change the settings of the repo's record. Only the fields the patch carries change, so a
   * `PATCH` never touches the token (a repo-bound record has none), the webhook secret or the binding.
   *
   * `connectionId` is the record the request pinned when it was read. Re-reading by `repoId` and
   * comparing ids is what makes a deferred execution safe: a record deleted — or deleted and recreated
   * — between the read and the execution answers 404 instead of writing the replacement. The write
   * itself is scoped by id and project, so a row that vanishes in that last window answers 404 too.
   */
  async update(
    projectId: string,
    repoId: string,
    settings: RepoImportSettingsDto,
    connectionId?: string,
  ): Promise<RepoImportDto> {
    const record = await this.pinnedRecord(projectId, repoId, connectionId);

    const data: UpdateVcsConnectionData = {};
    if (settings.syncMode !== undefined) data.syncMode = settings.syncMode;
    if (settings.allowedAuthors !== undefined) data.allowedAuthors = JSON.stringify(settings.allowedAuthors);
    if (settings.pollingIntervalMs !== undefined) data.pollingIntervalMs = settings.pollingIntervalMs;
    if (Object.keys(data).length === 0) return this.toDto(record, repoId, await this.newestLog(record.id));

    const updated = await this.audit.audited(
      async () => {
        const row = await this.vcsRepo.updateVcsConnectionById(record.id, projectId, data);
        if (row === null) throw new NotFoundAppException({}, 'vcs');
        return row;
      },
      (row) => ({
        key: 'vcs.connection.update',
        resourceType: 'vcs-connection',
        resourceId: row.id,
        projectId,
        summary: `${row.provider} ${row.repoOwner}/${row.repoName}`,
      }),
    );

    await this.refreshAfterCommit(updated.id);
    return this.toDto(updated, repoId, await this.newestLog(updated.id));
  }

  /**
   * US-007: delete the repo's record — only that record, scoped by id and project. The project's
   * legacy record (the one with no `fleetRepoId`) is never the target, so it survives.
   */
  async delete(projectId: string, repoId: string, connectionId?: string): Promise<void> {
    const record = await this.pinnedRecord(projectId, repoId, connectionId);

    await this.audit.audited(
      async () => {
        const removed = await this.vcsRepo.deleteVcsConnectionById(record.id, projectId);
        if (!removed) throw new NotFoundAppException({}, 'vcs');
        return record;
      },
      (deleted) => ({
        key: 'vcs.connection.delete',
        resourceType: 'vcs-connection',
        resourceId: deleted.id,
        projectId,
        summary: `deleted ${deleted.provider} ${deleted.repoOwner}/${deleted.repoName}`,
      }),
    );

    committedEffect(() => this.vcsPollingService.unschedulePolling(record.id));
  }

  /** The record a pinned call may write: the repo's record of this project, and the one it read. */
  private async pinnedRecord(projectId: string, repoId: string, connectionId?: string): Promise<RepoBoundRecord> {
    const record = await this.requireRecord(projectId, repoId);
    if (connectionId !== undefined && record.id !== connectionId) throw new NotFoundAppException({}, 'vcs');
    return record;
  }

  private async newestLog(connectionId: string): Promise<VcsSyncLogDomain | null> {
    const logs = await this.vcsRepo.findLatestSyncLogs([connectionId]);
    return logs[0] ?? null;
  }

  /**
   * US-007: schedules the record's polling after the write that produced it committed — the same
   * effect, and the same reasoning, as `VcsConnectionService.refreshAfterCommit`, which is private.
   *
   * Inside an approval redemption the write runs in the engine's transaction, whose scheduler reads
   * the row through its own connection: refreshing before the commit schedules a row nobody can see
   * yet. Outside any scope there is nothing to wait for, so the refresh runs inline and its failure
   * still propagates. The deferred task is warning-only: the record is durable, and a failed schedule
   * refresh must not turn an executed write into a 500.
   */
  private async refreshAfterCommit(connectionId: string): Promise<void> {
    const deferred = this.afterCommit.defer(async () => {
      try {
        await this.vcsPollingService.refreshConnectionSchedule(connectionId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`VCS polling refresh failed for connection ${connectionId}: ${message}`);
      }
    });
    if (!deferred) await this.vcsPollingService.refreshConnectionSchedule(connectionId);
  }

  /**
   * The identity the record imports under: the project's legacy record's spelling when it names this
   * repository (GitHub case-insensitively, GitLab exactly), else the repository's own.
   */
  private async repoIdentity(
    projectId: string,
    repo: VcsBoundRepoDomain,
  ): Promise<{ repoOwner: string; repoName: string }> {
    const legacy = await this.vcsRepo.findVcsConnectionByProjectId(projectId);
    if (legacy !== null && this.namesSameRepo(legacy, repo)) {
      return { repoOwner: legacy.repoOwner, repoName: legacy.repoName };
    }
    return { repoOwner: repo.owner, repoName: repo.name };
  }

  private namesSameRepo(record: VcsConnectionDomain, repo: VcsBoundRepoDomain): boolean {
    if (record.provider.toLowerCase() !== repo.provider.toLowerCase()) return false;
    if (repo.provider.toLowerCase() === 'github') {
      return record.repoOwner.toLowerCase() === repo.owner.toLowerCase()
        && record.repoName.toLowerCase() === repo.name.toLowerCase();
    }
    return record.repoOwner === repo.owner && record.repoName === repo.name;
  }

  private toDto(record: VcsConnectionDomain, fleetRepoId: string, log: VcsSyncLogDomain | null): RepoImportDto {
    return {
      id: record.id,
      fleetRepoId,
      syncMode: repoImportSyncMode(record.syncMode),
      pollingIntervalMs: record.pollingIntervalMs,
      allowedAuthors: parseAllowedAuthors(record.allowedAuthors),
      lastSyncedAt: record.lastSyncedAt?.toISOString() ?? null,
      lastSync: log === null ? null : {
        startedAt: log.startedAt.toISOString(),
        completedAt: log.completedAt?.toISOString() ?? null,
        issuesSynced: log.issuesSynced,
        issuesSkipped: log.issuesSkipped,
        errorMessage: log.errorMessage,
      },
    };
  }

  private alreadyExists(): ConflictAppException {
    return new ConflictAppException({}, 'vcs.connection.alreadyExists');
  }
}

/**
 * A repo-bound record holds `off` or `polling` only — the settings DTO accepts nothing else, and the
 * legacy `webhook` mode is never available to one (feature spec "Out of scope").
 */
function repoImportSyncMode(syncMode: string): RepoImportSyncMode {
  return syncMode === 'polling' ? 'polling' : 'off';
}

/** The stored JSON author filter; '[]' (or anything unreadable) means everyone. */
function parseAllowedAuthors(allowedAuthors: string): string[] {
  try {
    const parsed = JSON.parse(allowedAuthors) as unknown;
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : [];
  } catch {
    return [];
  }
}
