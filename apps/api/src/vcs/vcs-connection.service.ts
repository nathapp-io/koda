import { isDeepStrictEqual } from 'node:util';
import { committedEffect } from '../common/committed-effects';
import { bookkeeping } from '../action-context/audit-coverage';
import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import type { VcsConnectionDomain, VcsConnectionWithProjectDomain } from './domain/vcs.domain';
import { generateWebhookSecret } from './webhook-secret';
import { VcsConnectionResponseDto, WebhookSecretResponseDto } from './dto/vcs-connection-response.dto';
import { TestConnectionResultDto } from './dto/test-connection-result.dto';
import { VcsCredentialResolver } from './vcs-credential.resolver';
import type { VcsCredentialPurpose } from './vcs-credential.resolver';
import type { IVcsProvider } from './vcs-provider';
import { repoRefFromExternalVcsId, externalVcsRepoFor } from './external-vcs-id';
import { VcsPollingService } from './vcs-polling.service';
import { IVcsRepository, VCS_REPOSITORY } from './domain/vcs.repository';
import { AuditRecorder } from '../audit/audit-recorder.service';

export function vcsTestTarget(connection: VcsConnectionDomain): Pick<
  VcsConnectionDomain,
  'id' | 'provider' | 'repoOwner' | 'repoName' | 'encryptedToken'
> {
  return {
    id: connection.id,
    provider: connection.provider,
    repoOwner: connection.repoOwner,
    repoName: connection.repoName,
    encryptedToken: connection.encryptedToken,
  };
}

/**
 * What one manual import leaves behind on its record: the counts and start of the pass, and what its fetch
 * learned (B2). `cursor` is the newest issue update the fetch saw, never a completion timestamp.
 */
export interface ManualImportOutcome {
  issuesSynced: number;
  issuesSkipped: number;
  startedAt: Date;
  /** The newest issue update the fetch saw; null when it saw none. */
  cursor: Date | null;
  /** True when the fetch stopped at `MAX_ISSUE_PAGES` with more remaining. */
  capped: boolean;
  /** The per-issue write failures the pass collected. */
  errors: string[];
  /** Why the pass stopped before the last fetched issue (a target-drift refusal), when it did. */
  stopped?: string;
}

/**
 * B2: the only value a manual import may move the polling cursor to.
 *
 * A capped fetch never saw the rest of the repository, a stopped pass left issues unprocessed, and a pass
 * with failed writes did not import every issue it read: in each case the next poll must still start from
 * the old cursor, or the issues it had not reached are skipped for good.
 */
function advanceableCursor(outcome: ManualImportOutcome): Date | null {
  if (outcome.capped || outcome.stopped !== undefined || outcome.errors.length > 0) return null;
  return outcome.cursor;
}

@Injectable()
export class VcsConnectionService {
  constructor(
    @Inject(VCS_REPOSITORY) private readonly vcsRepo: IVcsRepository,
    private readonly vcsPollingService: VcsPollingService,
    private readonly audit: AuditRecorder,
    private readonly credentials: VcsCredentialResolver,
  ) {}

  /**
   * US-003 (repo issue import): the forge client for a connection a caller already chose, read or write.
   * Delegating keeps modules that use this service (the ticket state machine) free of a new dependency.
   */
  providerFor(connection: VcsConnectionDomain, purpose: VcsCredentialPurpose): Promise<IVcsProvider> {
    return this.credentials.providerFor(connection, purpose);
  }

  /**
   * US-005 (repo issue import): the record a ticket's classic auto-PR works on, or null when the project
   * has no unambiguous one — which means no classic PR, never a guess between two repositories.
   *
   * B3: a ticket that carries the identity of its repository (`externalVcsRepo`) resolves exactly that
   * repository's record, so two repositories that share `owner/name` — GitHub beside GitLab, or two GitLab
   * hosts — are told apart even when a record of each exists. A ticket with no identity (imported before
   * one was recorded, or created by a human) keeps the earlier rules: a repo-qualified external id
   * (`owner/repo#N`) answers the record for that repository, an id that names no repository answers the
   * project's only active record, and nothing is guessed when it holds none or several.
   */
  async findForTicket(
    projectId: string,
    externalVcsId: string | null,
    externalVcsRepo: string | null = null,
  ): Promise<VcsConnectionDomain | null> {
    if (externalVcsRepo !== null) {
      const records = await this.vcsRepo.findVcsConnectionsByProjectId(projectId);
      return records.find(
        (record) => record.isActive && externalVcsRepoFor(record) === externalVcsRepo,
      ) ?? null;
    }

    const repo = repoRefFromExternalVcsId(externalVcsId);
    if (repo !== null) return this.findForRepo(projectId, repo.repoOwner, repo.repoName);

    const active = (await this.vcsRepo.findVcsConnectionsByProjectId(projectId)).filter((record) => record.isActive);
    return active.length === 1 ? active[0] : null;
  }

  /** US-005: the project's record for one repository, or null when it holds none. */
  async findForRepo(projectId: string, owner: string, name: string): Promise<VcsConnectionDomain | null> {
    return this.vcsRepo.findVcsConnectionForRepo(projectId, owner, name);
  }

  /**
   * Get VCS connection for a project
   */
  async findByProject(projectId: string): Promise<VcsConnectionResponseDto> {
    const connection = await this.vcsRepo.findVcsConnectionByProjectId(projectId);

    if (!connection) {
      throw new NotFoundAppException({}, 'vcs');
    }

    return this.mapToResponseDto(connection);
  }

  /**
   * Delete VCS connection
   */
  async delete(projectId: string): Promise<void> {
    const connection = await this.vcsRepo.findVcsConnectionByProjectId(projectId);

    if (!connection) {
      throw new NotFoundAppException({}, 'vcs');
    }

    await this.audit.audited(
      () => this.vcsRepo.deleteVcsConnection(projectId),
      () => ({
        key: 'vcs.connection.delete',
        resourceType: 'vcs-connection',
        resourceId: connection.id,
        projectId: connection.projectId,
        summary: `deleted ${connection.provider} ${connection.repoOwner}/${connection.repoName}`,
      }),
    );

    committedEffect(() => this.vcsPollingService.unschedulePolling(connection.id));
  }

  /**
   * M9: replace the inbound webhook secret and return the new one, once.
   * Deliveries signed with the old secret are rejected from now on.
   *
   * `connectionId` pins the rotation to the connection its caller read before the gate: a recreated
   * connection answers a different stored input and is never touched.
   */
  async rotateWebhookSecret(projectId: string, connectionId?: string): Promise<WebhookSecretResponseDto> {
    const connection = await this.vcsRepo.findVcsConnectionByProjectId(projectId);

    if (!connection) {
      throw new NotFoundAppException({}, 'vcs');
    }

    if (connectionId !== undefined && connection.id !== connectionId) {
      throw new NotFoundAppException({}, 'vcs');
    }

    const webhookSecret = generateWebhookSecret();
    await this.audit.audited(
      // F1: the pinned rotation writes the connection it read, atomically — a replacement answers null
      // and the throw takes the (unwritten) audit entry with it.
      async () => {
        const updated = connectionId === undefined
          ? await this.vcsRepo.updateVcsConnection(projectId, { webhookSecret })
          : await this.vcsRepo.updateVcsConnectionById(connectionId, projectId, { webhookSecret });
        if (updated === null) throw new NotFoundAppException({}, 'vcs');
        return updated;
      },
      (updated) => ({
        key: 'vcs.webhook-secret.rotate',
        resourceType: 'vcs-connection',
        resourceId: updated.id,
        projectId: updated.projectId,
        summary: 'webhook secret rotated',
      }),
    );
    return { webhookSecret };
  }

  /** Provider HTTP is outside the approval transaction; settlement rechecks the tested target. */
  async prepareTestConnection(projectId: string): Promise<() => Promise<TestConnectionResultDto>> {
    const connection = await this.vcsRepo.findVcsConnectionByProjectId(projectId);
    if (!connection) throw new NotFoundAppException({}, 'vcs');
    const result = await this.testTarget(connection);
    return async () => {
      const current = await this.vcsRepo.findVcsConnectionByProjectId(projectId);
      if (!isDeepStrictEqual(current && vcsTestTarget(current), vcsTestTarget(connection))) {
        throw new ValidationAppException({}, 'vcs');
      }
      return result;
    };
  }

  /**
   * Test connection to the VCS service
   */
  async testConnection(
    projectId: string,
  ): Promise<TestConnectionResultDto> {
    const connection = await this.vcsRepo.findVcsConnectionByProjectId(projectId);

    if (!connection) {
      throw new NotFoundAppException({}, 'vcs');
    }

    return this.testTarget(connection);
  }

  /**
   * US-004: the credential, and the provider built from it, come from the resolver — so this method needs
   * no encryption key of its own. A record the resolver cannot serve (a legacy PAT with no key, a repository
   * without its credential) keeps its own refusal; only a failed probe is reported as `{ ok: false }`.
   */
  private async testTarget(connection: VcsConnectionDomain): Promise<TestConnectionResultDto> {
    const startTime = Date.now();
    const provider = await this.credentials.providerFor(connection, 'read');

    try {
      const result = await provider.testConnection();
      const latencyMs = Date.now() - startTime;
      return result.ok
        ? { ok: true, latencyMs }
        : { ok: false, latencyMs, error: result.error };
    } catch (error) {
      const latencyMs = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      return {
        ok: false,
        latencyMs,
        error: errorMessage,
      };
    }
  }

  /**
   * Get full connection for internal use (includes encryptedToken).
   * Deferred apply uses lock to keep target validation and writes in the same caller transaction.
   */
  async getFullByProject(projectId: string, options?: { lock: boolean }): Promise<VcsConnectionDomain> {
    const connection = options?.lock
      ? await this.vcsRepo.findVcsConnectionByProjectId(projectId, options)
      : await this.vcsRepo.findVcsConnectionByProjectId(projectId);

    if (!connection) {
      throw new NotFoundAppException({}, 'vcs');
    }

    return connection;
  }

  /**
   * US-008: the target of a per-repo sync — the record `repoId` names, of this project, and the one the
   * caller pinned. A missing record, a record of another project, a record that is not repo-bound, and a
   * record deleted and recreated since the read all answer the same 404, so nothing of another project is
   * read or synced through a project's routes.
   *
   * `lock` holds the row inside the caller's transaction: that is how a deferred import's per-write
   * revalidation reads the captured target under the same lock as the write it guards.
   */
  async getRepoRecord(
    projectId: string,
    repoId: string,
    connectionId: string,
    options?: { lock: boolean },
  ): Promise<VcsConnectionDomain> {
    const record = options?.lock
      ? await this.vcsRepo.findVcsConnectionByRepoId(repoId, options)
      : await this.vcsRepo.findVcsConnectionByRepoId(repoId);

    if (record === null || record.fleetRepoId !== repoId || record.projectId !== projectId || record.id !== connectionId) {
      throw new NotFoundAppException({}, 'vcs');
    }

    return record;
  }

  /**
   * US-008: what one manual import of a repo-bound record leaves behind — the single `manual` VcsSyncLog
   * the Repositories page reads as its last sync, and the record's polling cursor.
   *
   * B2: `lastSyncedAt` is that cursor — the next poll fetches the issues updated since it — so it may only
   * move to the newest issue update the fetch actually saw (`outcome.cursor`), and only once every fetched
   * issue was processed. The completion time is recorded in the sync log and nowhere else: writing it to
   * the cursor, as this used to, moved the next poll past every issue older than the click — silently
   * skipped when the fetch was capped or an issue failed.
   *
   * The manual sync holds no repository of its own (its target comes from this service), so the record's
   * own two rows are written here. `bookkeeping` is the poller's reason for the same two rows: an import
   * that imported nothing changes no ticket and records no audit entry, and these rows must not make it
   * read as an unaudited write.
   */
  async recordManualImport(connectionId: string, outcome: ManualImportOutcome): Promise<void> {
    const completedAt = new Date();
    const cursor = advanceableCursor(outcome);
    await bookkeeping('vcs.poll-log', async () => {
      await this.vcsRepo.createVcsSyncLog({
        vcsConnectionId: connectionId,
        syncType: 'manual',
        issuesSynced: outcome.issuesSynced,
        issuesSkipped: outcome.issuesSkipped,
        startedAt: outcome.startedAt,
        completedAt,
      });
      if (cursor !== null) await this.vcsRepo.updateVcsConnectionLastSynced(connectionId, cursor);
    });
  }

  /**
   * The connection (with its project) that receives inbound webhooks for
   * `slug`, or null when the slug is unknown, the project is soft-deleted, or it
   * has no connection. Never throws NotFound: the webhook route answers every
   * miss with the same 401.
   */
  async findInboundTarget(slug: string): Promise<VcsConnectionWithProjectDomain | null> {
    return this.vcsRepo.findVcsConnectionByProjectSlug(slug);
  }

  /**
   * Map VcsConnectionDomain to response DTO (excludes encryptedToken and
   * webhookSecret: the secret leaves the server only in the create/update/rotate
   * responses that produced it (M9).
   */
  private mapToResponseDto(connection: VcsConnectionDomain): VcsConnectionResponseDto {
    return {
      id: connection.id,
      projectId: connection.projectId,
      provider: connection.provider,
      repoOwner: connection.repoOwner,
      repoName: connection.repoName,
      syncMode: connection.syncMode,
      allowedAuthors: this.parseAllowedAuthors(connection.allowedAuthors),
      pollingIntervalMs: connection.pollingIntervalMs,
      webhookSecretConfigured: connection.webhookSecret !== null && connection.webhookSecret !== undefined,
      lastSyncedAt: connection.lastSyncedAt?.toISOString() ?? null,
      isActive: connection.isActive,
      createdAt: connection.createdAt.toISOString(),
      updatedAt: connection.updatedAt.toISOString(),
    };
  }

  private parseAllowedAuthors(allowedAuthors: string): string[] {
    try {
      const parsed = JSON.parse(allowedAuthors) as unknown;
      return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : [];
    } catch {
      return [];
    }
  }

}
