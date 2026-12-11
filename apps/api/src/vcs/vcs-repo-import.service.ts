import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { AuditRecorder } from '../audit/audit-recorder.service';
import { ConflictAppException } from '../common/exceptions/conflict-app.exception';
import { isUniqueViolation } from '../common/utils/prisma-errors';
import { VCS_CFG, type IVcsConfig } from '../config/vcs.config';
import type { VcsBoundRepoDomain, VcsConnectionDomain, VcsSyncLogDomain } from './domain/vcs.domain';
import { IVcsRepository, VCS_REPOSITORY, type CreateVcsConnectionData } from './domain/vcs.repository';
import type { RepoImportDto, RepoImportSettingsDto, RepoImportSyncMode } from './dto/repo-import.dto';

/** A record of a repository: `fleetRepoId` is set (the legacy record of a project has none). */
type RepoBoundRecord = VcsConnectionDomain & { fleetRepoId: string };

/**
 * US-006: the per-repo issue-import records of a project — list and create.
 *
 * A repo-bound record is a `VcsConnection` with `fleetRepoId` set; it names no token, so nothing here
 * reads or writes the deployment's encryption key. Every `/:repoId` entry point resolves its target
 * through this service, so a record of another project is never read or written through a project's
 * routes (`requireRepo`, `assertNoRecord`).
 */
@Injectable()
export class VcsRepoImportService {
  constructor(
    @Inject(VCS_REPOSITORY) private readonly vcsRepo: IVcsRepository,
    @Inject(VCS_CFG) private readonly vcsConfig: IVcsConfig,
    private readonly audit: AuditRecorder,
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
      return this.toDto(record, repoId, null);
    } catch (error) {
      // A record created between `assertNoRecord` and this insert loses the race on the unique
      // `fleetRepoId` index, which is the same 409 the pre-check answers (never a 500).
      if (isUniqueViolation(error, 'fleetRepoId')) throw this.alreadyExists();
      throw error;
    }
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
