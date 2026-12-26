import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { OutboxService } from '@nathapp/nestjs-outbox';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { isForeignKeyViolation, isUniqueViolation } from '../../common/utils/prisma-errors';
import {
  FLEET_CI_TARGET_ADDED, type FleetCiTargetAddedPayload,
} from '../../notifications/fleet/fleet-notification-events';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { FleetReposService, type FlowRepo } from '../repos/fleet-repos.service';
import { jobVariableNameProblem, SECRET_REPOSITORY, type ISecretRepository, type Secret } from '../secrets/secret.domain';
import { CiForgeChangeReader, type SyncedCopy } from './ci-forge-change.reader';
import { assertSecretOnRoute, repoNotFound } from './ci-route-scope';
import { CiSyncWindow } from './ci-sync-window';
import { SecretTargetsService } from './secret-targets.service';
import {
  CI_ENVIRONMENT_MAX_LENGTH,
  CI_TARGET_REPOSITORY,
  CI_TARGETS_PER_SECRET_MAX,
  ciTargetState,
  recordProjectOf,
  targetNameProblem,
  type CiTarget,
  type CiTargetKind,
  type ICiTargetRepository,
  type NewCiTarget,
} from './ci-target.domain';
import { CiTargetQueue } from './ci-target.queue';
import { CiTargetDto, type CreateCiTargetFieldsDto, type CiSyncQueuedDto } from './dto/ci-target.dto';

type WantedTarget = Omit<NewCiTarget, 'secretId' | 'createdById'> & { protected: boolean; replaceExisting: boolean };

/** GitLab variables are set for every environment. */
const GITLAB_ENVIRONMENT = '*';

/**
 * The CI targets of a secret, as people manage them. `projectId: null` is a GLOBAL route. A change locks the
 * secret row first and a target row after it, and no forge is called inside a transaction.
 */
@Injectable()
export class CiTargetsService {
  constructor(
    @Inject(CI_TARGET_REPOSITORY) private readonly repository: ICiTargetRepository,
    @Inject(SECRET_REPOSITORY) private readonly secrets: ISecretRepository,
    private readonly repos: FleetReposService,
    private readonly queue: CiTargetQueue,
    private readonly targets: SecretTargetsService,
    private readonly changes: CiForgeChangeReader,
    private readonly window: CiSyncWindow,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly activity: FleetActivityService,
    private readonly audit: AuditRecorder,
    private readonly outbox: OutboxService,
  ) {}

  async list(projectId: string | null, secretId: string): Promise<CiTargetDto[]> {
    const secret = assertSecretOnRoute(await this.secrets.findById(secretId), projectId);
    const targets = await this.repository.listBySecret(secretId);
    const repos = await this.reposOf(targets);
    // A repo deleted meanwhile has taken its targets with it.
    const copies = targets.flatMap((target): SyncedCopy[] => {
      const repo = repos.get(target.repoId);
      return repo ? [{ target, repo }] : [];
    });
    const synced = copies.filter(({ target }) => ciTargetState(target, secret) === 'synced');
    const changed = await this.changes.changedOutside(synced);
    return copies.map(({ target, repo }) => CiTargetDto.from(target, repo, secret, changed.get(target.id) ?? null));
  }

  async add(
    actorId: string,
    projectId: string | null,
    secretId: string,
    body: CreateCiTargetFieldsDto,
  ): Promise<CiTargetDto> {
    try {
      return await this.txManager.run(async () => {
        const secret = assertSecretOnRoute(await this.secrets.lockById(secretId), projectId);
        if (secret.level !== 'STANDARD' || !secret.deliveries.includes('CI_SECRET')) {
          throw new ConflictAppException({}, 'fleet.secrets.notDeliverable');
        }
        const repo = await this.repoInScope(secret, projectId, body.repoId);
        const wanted = this.wantedOf(secret, repo, body);
        const target = await this.claim({
          ...wanted, secretId, createdById: actorId, globalSecret: secret.scope === 'GLOBAL',
        });
        await this.queue.enqueue([target]);
        await this.announce(actorId, secret, target, repo);
        await this.record(actorId, projectId, 'added', secret, target, repo);
        return CiTargetDto.from(target, repo, secret);
      });
    } catch (error) {
      // Another request took the destination, or the repo went, between the check and the write.
      if (isUniqueViolation(error, 'nameLookup')) throw this.taken();
      if (isForeignKeyViolation(error, 'repoId')) throw repoNotFound();
      throw error;
    }
  }

  /** `keepForgeCopy` forgets the target and leaves the copy; otherwise the row goes once the copy has. */
  async remove(
    actorId: string,
    projectId: string | null,
    secretId: string,
    targetId: string,
    keepForgeCopy = false,
  ): Promise<void> {
    await this.txManager.run(async () => {
      const secret = assertSecretOnRoute(await this.secrets.lockById(secretId), projectId);
      const target = await this.repository.lockById(targetId);
      if (!target || target.secretId !== secretId) throw this.targetNotFound();
      const repo = await this.repos.findFlowRepo(target.repoId);
      if (!repo) throw this.targetNotFound();
      if (keepForgeCopy) {
        await this.repository.remove(targetId);
      } else {
        await this.repository.patch(targetId, { removing: true, revision: target.revision + 1 });
        await this.queue.enqueue([target]);
      }
      await this.record(actorId, projectId, 'removed', secret, target, repo, keepForgeCopy);
    });
  }

  /**
   * Writes every copy again, also one that reads as synced: it may have been changed or deleted on the forge.
   * A target being removed is queued as it is.
   */
  async sync(actorId: string, projectId: string | null, secretId: string): Promise<CiSyncQueuedDto> {
    assertSecretOnRoute(await this.secrets.findById(secretId), projectId);
    this.window.take(secretId);
    try {
      return await this.txManager.run(async () => {
        const secret = assertSecretOnRoute(await this.secrets.lockById(secretId), projectId);
        const revised = await this.targets.touch(secretId);
        const removing = (await this.repository.listBySecret(secretId)).filter((target) => target.removing);
        const queued = revised + (await this.queue.enqueue(removing));
        const { name } = secret;
        await this.activity.record({
          actorType: 'USER', actorId, action: 'secret.sync_requested', entityType: 'secret', entityId: secretId,
          projectId: secret.projectId, payload: { name, queued },
        });
        await this.audit.record({
          key: this.auditKey(projectId), resourceType: 'secret', resourceId: secretId, projectId: secret.projectId,
          summary: `CI sync of ${name} requested, ${queued} queued`,
        });
        return { queued };
      });
    } catch (error) {
      this.window.release(secretId);
      throw error;
    }
  }

  private async repoInScope(secret: Secret, projectId: string | null, repoId: string): Promise<FlowRepo> {
    const repo = await this.repos.findFlowRepo(repoId);
    if (!repo || repo.projectDeleted || (projectId !== null && repo.projectId !== projectId)) throw repoNotFound();
    if (secret.scope === 'PROJECT' && repo.projectId !== secret.projectId) throw repoNotFound();
    if (secret.scope === 'REPO' && repo.id !== secret.repoId) throw repoNotFound();
    return repo;
  }

  /** The request as the row would hold it, refused where it does not fit the repo's forge. */
  private wantedOf(secret: Secret, repo: FlowRepo, body: CreateCiTargetFieldsDto): WantedTarget {
    const { kind, environment, name = secret.name, replaceExisting = false } = body;
    if ((kind === 'GITLAB_PROJECT') !== (repo.provider === 'gitlab')) throw this.validationError('kind');
    if (jobVariableNameProblem(name) === 'shape') throw this.validationError('name');
    if (targetNameProblem(kind, name) !== null) {
      throw this.validationError('name', kind === 'GITLAB_PROJECT' ? 'targetNameReserved' : 'validation');
    }
    return {
      repoId: repo.id, kind, name, replaceExisting,
      environment: this.environmentOf(kind, environment),
      protected: kind === 'GITLAB_PROJECT' && body.protected === true,
    };
  }

  private environmentOf(kind: CiTargetKind, environment: string | undefined): string {
    if (kind !== 'GITHUB_ENVIRONMENT') {
      if (environment !== undefined) throw this.validationError('environment');
      return kind === 'GITLAB_PROJECT' ? GITLAB_ENVIRONMENT : '';
    }
    // No NUL and no lone surrogate: the database refuses the first. A dot segment would rewrite the forge's path.
    const usable = environment !== undefined && environment.trim().length > 0 && !['.', '..'].includes(environment)
      && environment.length <= CI_ENVIRONMENT_MAX_LENGTH && !environment.includes('\0')
      && (environment as string & { isWellFormed(): boolean }).isWellFormed();
    if (!usable) throw this.validationError('environment');
    return environment;
  }

  /**
   * The row that is to hold the destination: a new one, one whose removal is still pending and holds no copy
   * of another secret, or this secret's own that the forge refused to overwrite, now with consent.
   */
  private async claim(wanted: NewCiTarget & WantedTarget): Promise<CiTarget> {
    const { repoId, kind, ...rest } = wanted;
    const existing = await this.repository.findByDestination(repoId, kind, rest.environment, rest.name);
    // Locked, then read again: another request may have taken it over meanwhile.
    const locked = existing && (await this.repository.lockById(existing.id));
    // No row more than before, so the limit does not apply.
    if (locked && !locked.removing) return this.consentTo(locked, wanted);
    // Taking the row now would leave another secret's value on the forge for the new one to find as its own.
    if (locked && locked.managed && locked.secretId !== wanted.secretId) {
      throw new ConflictAppException({}, 'fleet.secrets.targetStillRemoving');
    }
    if ((await this.repository.countLiveBySecret(wanted.secretId)) >= CI_TARGETS_PER_SECRET_MAX) {
      throw new ConflictAppException({}, 'fleet.secrets.tooManyTargets');
    }
    return locked ? this.repository.reuse(locked.id, rest) : this.repository.insert(wanted);
  }

  /** Call it with the row locked. */
  private async consentTo(row: CiTarget, wanted: NewCiTarget & WantedTarget): Promise<CiTarget> {
    const refused = row.secretId === wanted.secretId && row.lastError === 'already_exists' && !row.managed;
    const replaced = refused && wanted.replaceExisting
      ? await this.repository.patch(row.id, {
        replaceExisting: true, protected: wanted.protected, revision: row.revision + 1,
      })
      : null;
    if (!replaced) throw this.taken();
    return replaced;
  }

  private async reposOf(targets: readonly CiTarget[]): Promise<Map<string, FlowRepo>> {
    const found = await Promise.all(
      [...new Set(targets.map((target) => target.repoId))].map((id) => this.repos.findFlowRepo(id)),
    );
    return new Map(found.flatMap((repo) => (repo ? [[repo.id, repo] as const] : [])));
  }

  /** Tells the instance admins, through the outbox of the caller's transaction. */
  private async announce(actorId: string, secret: Secret, target: CiTarget, repo: FlowRepo): Promise<void> {
    const payload: FleetCiTargetAddedPayload = {
      targetId: target.id, revision: target.revision, secretName: secret.name, scope: secret.scope,
      kind: target.kind, repo: `${repo.owner}/${repo.name}`, environment: target.environment,
      projectId: repo.projectId, actorType: 'USER', actorId,
    };
    await this.outbox.record({
      type: FLEET_CI_TARGET_ADDED, payload, metadata: { projectId: repo.projectId, eventId: target.id },
    });
  }

  /** The activity and audit entry of an added or removed target, inside the caller's transaction. */
  private async record(
    actorId: string,
    projectId: string | null,
    change: 'added' | 'removed',
    secret: Secret,
    target: CiTarget,
    repo: FlowRepo,
    copyKept = false,
  ): Promise<void> {
    const { kind, environment, name } = target;
    const fullName = `${repo.owner}/${repo.name}`;
    const projectOfRecord = recordProjectOf(target, repo);
    await this.activity.record({
      actorType: 'USER', actorId, action: `secret.target_${change}`, entityType: 'secret', entityId: secret.id,
      projectId: projectOfRecord,
      payload: { name, kind, repo: fullName, environment, ...(change === 'removed' && { copyKept }) },
    });
    await this.audit.record({
      key: this.auditKey(projectId), resourceType: 'secret-ci-target', resourceId: target.id,
      projectId: projectOfRecord,
      summary: `CI target ${change}: ${name} on ${fullName}${copyKept ? ', copy kept' : ''}`,
    });
  }

  private auditKey(projectId: string | null): string {
    return `${projectId === null ? 'fleet' : 'project'}.secret.update`;
  }

  private taken(): ConflictAppException {
    return new ConflictAppException({}, 'fleet.secrets.targetTaken');
  }

  private targetNotFound(): NotFoundAppException {
    return new NotFoundAppException({}, 'fleet.secrets.targetNotFound');
  }

  private validationError(
    field: string,
    message: 'validation' | 'targetNameReserved' = 'validation',
  ): ValidationAppException {
    return new ValidationAppException({ [field]: 'invalid', property: field }, `fleet.secrets.${message}`);
  }
}
