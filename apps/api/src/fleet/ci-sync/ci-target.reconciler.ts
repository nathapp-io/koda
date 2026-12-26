import { Inject, Injectable, Logger } from '@nestjs/common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { bookkeeping } from '../../action-context/audit-coverage';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { GitLabRepoCredentials } from '../git-broker/gitlab-repo-credentials';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { FleetReposService, type FlowRepo } from '../repos/fleet-repos.service';
import { SECRET_REPOSITORY, type ISecretRepository, type Secret } from '../secrets/secret.domain';
import { SECRET_STORE_REGISTRY, type SecretStoreRegistry } from '../secrets/store/secret-store-registry';
import { beforeDeadline, CiSyncError, type CiForgeClient } from './ci-forge';
import {
  CI_TARGET_REPOSITORY,
  forgeValueProblem,
  isTemporary,
  isUpToDate,
  recordProjectOf,
  targetNameProblem,
  type CiDestination,
  type CiSyncFailure,
  type CiTarget,
  type CiTargetPatch,
  type ICiTargetRepository,
} from './ci-target.domain';
import { GitHubCiSecretsClient } from './github-ci-secrets.client';
import { GitLabCiVariablesClient } from './gitlab-ci-variables.client';
import { GitLabSyncTokenService } from './gitlab-sync-token.service';

/** All the store and forge calls of one reconcile. */
export const CI_SYNC_BUDGET_MS = 8_000;
/** Longer than the budget, and than the 10 seconds the outbox waits for a handler. */
export const CI_SYNC_LEASE_MS = 15_000;

/**
 * A temporary failure goes back to the outbox to be tried again only while the target has been failing for less
 * than this: the relay works one event at a time, so an unreachable forge must not hold it.
 */
export const CI_SYNC_OUTBOX_RETRY_MS = 2 * 60_000;

const AUDIT_KEY = 'system.secret.ci-sync';
const ACTOR_ID = 'ci-sync';

/** What the forge should hold for a target. */
type Desired =
  | { kind: 'remove' }
  | { kind: 'withdraw' }
  | { kind: 'present'; version: number };

interface TargetState {
  target: CiTarget;
  repo: FlowRepo;
  secret: Secret | null;
  desired: Desired;
  /** This run's claim on the target: the `leaseUntil` it set. */
  lease: Date;
}

/** A forge destination and the client that writes it. */
interface ForgeLink {
  destination: CiDestination;
  call<T>(operation: (client: CiForgeClient, destination: CiDestination) => Promise<T>): Promise<T>;
}

/** How one run left a target: whether to hold the lease, and what the outbox is to try again. */
interface RunEnd {
  /** A write may still be applied by the forge. */
  unsettled: boolean;
  retry: CiSyncFailure | null;
}

const DONE: RunEnd = { unsettled: false, retry: null };

/** A forge write that was sent and is not confirmed. */
class CiWriteError extends CiSyncError {
  constructor(
    failure: CiSyncFailure,
    readonly operation: ForgeWrite['kind'],
    /** Nothing of this write is on the forge; otherwise the copy may hold anything. */
    readonly refused: boolean,
    /** This run marked the copy as koda's just before. */
    readonly claimed: boolean,
    /** A request that changes the forge was sent. */
    readonly sent: boolean,
    /** The forge gave no clear answer: it may still apply the write. */
    unsettled: boolean,
  ) {
    super(failure, !refused, sent, unsettled);
  }
}

/** A forge write that answered. */
type ForgeWrite = { kind: 'put'; updatedAt: Date | null } | { kind: 'remove' };

/** Whether a forge write may start: `changed` means the row is no longer what the run decided from. */
type Begin = 'write' | 'changed' | 'gone';

/** What became of a failure. `moved`: the row's revision moved on, so nothing was reported of it. */
type Failed = { failingSince: Date | null; moved: boolean };

/** What a row says of its copy while no write is confirmed. */
const UNCONFIRMED = { syncedVersion: null, syncedRevision: null, syncedAt: null, forgeUpdatedAt: null } as const;
const NO_FAILURE = { lastError: null, lastErrorAt: null, failedRevision: null, failingSince: null } as const;

/** Not a failure of the sync: the event is tried again and the target records nothing. */
class CiSyncDeferred extends Error {}

const leaseLost = () => new CiSyncDeferred('ci target lease was lost');

function desiredOf(target: CiTarget, secret: Secret | null): Desired {
  if (target.removing || target.secretId === null) return { kind: 'remove' };
  const delivered = secret !== null && secret.disabledAt === null
    && secret.level === 'STANDARD' && secret.deliveries.includes('CI_SECRET');
  return delivered ? { kind: 'present', version: secret.version } : { kind: 'withdraw' };
}

function holdsLease(row: CiTarget, lease: Date): boolean {
  return row.leaseUntil?.getTime() === lease.getTime();
}

/** The revision covers what a person changes; a run whose lease ran out changes the two marks without it. */
function sameDecision(row: CiTarget, read: CiTarget): boolean {
  return row.revision === read.revision && row.managed === read.managed
    && row.replaceExisting === read.replaceExisting;
}

/** True unless the client says the forge answered, or nothing was sent. */
function isUnsettled(error: unknown): boolean {
  return !(error instanceof CiSyncError) || error.unsettled;
}

function sameDesired(a: Desired, b: Desired): boolean {
  return a.kind === b.kind && (a.kind !== 'present' || (b.kind === 'present' && a.version === b.version));
}

/** Unknown counts as recent: nothing says the outage has lasted. */
function isRecent(failingSince: Date | null): boolean {
  return failingSince === null || Date.now() - failingSince.getTime() < CI_SYNC_OUTBOX_RETRY_MS;
}

/**
 * Makes one forge copy equal to what koda holds. One run at a time per target (the lease); no store or forge
 * call happens inside a transaction. Whatever goes wrong leaves here as a fixed word.
 */
@Injectable()
export class CiTargetReconciler {
  private readonly logger = new Logger(CiTargetReconciler.name);

  constructor(
    @Inject(CI_TARGET_REPOSITORY) private readonly repository: ICiTargetRepository,
    @Inject(SECRET_REPOSITORY) private readonly secrets: ISecretRepository,
    private readonly repos: FleetReposService,
    private readonly github: GitHubCiSecretsClient,
    private readonly gitlab: GitLabCiVariablesClient,
    private readonly gitlabCredentials: GitLabRepoCredentials,
    private readonly syncTokens: GitLabSyncTokenService,
    @Inject(SECRET_STORE_REGISTRY) private readonly registry: SecretStoreRegistry,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly activity: FleetActivityService,
    private readonly audit: AuditRecorder,
  ) {}

  /**
   * Resolves when the target is up to date, gone, or has a failure that is left to a person or to the sweep.
   * Throws when the event is worth trying again.
   */
  async reconcile(targetId: string): Promise<void> {
    const deadline = Date.now() + CI_SYNC_BUDGET_MS;
    try {
      const until = new Date(Date.now() + CI_SYNC_LEASE_MS);
      const claimed = await bookkeeping('fleet.ci-sync', () =>
        this.repository.claimLease(targetId, new Date(), until));
      if (!claimed) {
        if (!(await this.repository.findById(targetId))) return;
        throw new CiSyncDeferred('ci target is busy');
      }
      // A write with no clear outcome keeps the target until the lease runs out, so that a late one is
      // unlikely to land after a newer run has worked.
      let hold = false;
      try {
        const { unsettled, retry } = await this.converge(targetId, deadline, until);
        hold = unsettled;
        if (retry) throw new CiSyncError(retry);
      } finally {
        if (!hold) await this.release(targetId, until);
      }
    } catch (error) {
      if (error instanceof CiSyncError || error instanceof CiSyncDeferred) throw error;
      throw new CiSyncError(this.failureOf(error, targetId));
    }
  }

  private async release(targetId: string, until: Date): Promise<void> {
    try {
      await bookkeeping('fleet.ci-sync', () => this.repository.releaseLease(targetId, until));
    } catch (error) {
      // The lease passes by itself.
      this.failureOf(error, targetId);
    }
  }

  /** Works until the forge matches a state that was still current when it was recorded. */
  private async converge(targetId: string, deadline: number, lease: Date): Promise<RunEnd> {
    for (;;) {
      const state = await this.read(targetId, lease);
      if (!state) return DONE;
      try {
        if (await this.apply(state, deadline)) return DONE;
      } catch (error) {
        if (error instanceof CiSyncDeferred) throw error;
        const failure = this.failureOf(error, targetId);
        const recorded = await this.fail(state, failure, error);
        if (recorded === 'lease-lost') throw leaseLost();
        const unsettled = error instanceof CiWriteError && error.unsettled;
        // The failure was of a state that is gone, and the forge is done with it: the new one is worked now.
        if (!recorded.moved || unsettled) {
          return { unsettled, retry: isTemporary(failure) && isRecent(recorded.failingSince) ? failure : null };
        }
      }
      if (Date.now() >= deadline) throw new CiSyncDeferred('ci target kept changing');
    }
  }

  private async read(targetId: string, lease: Date): Promise<TargetState | null> {
    const target = await this.repository.findById(targetId);
    if (!target) return null;
    const repo = await this.repos.findFlowRepo(target.repoId);
    if (!repo) return null;
    const secret = target.secretId === null ? null : await this.secrets.findById(target.secretId);
    return { target, repo, secret, desired: desiredOf(target, secret), lease };
  }

  /** False when the target or its secret changed meanwhile and the work has to be done again. */
  private apply(state: TargetState, deadline: number): Promise<boolean> {
    const { target, desired, secret } = state;
    if (desired.kind !== 'present' || secret === null) return this.withdraw(state, deadline);
    if (isUpToDate(target, desired.version)) return Promise.resolve(true);
    return this.push(state, secret, deadline);
  }

  private async withdraw(state: TargetState, deadline: number): Promise<boolean> {
    const { target, repo, desired } = state;
    const untouched = !target.managed && target.syncedVersion === null && target.lastError === null;
    if (desired.kind === 'withdraw' && untouched) return true;
    // A copy koda does not own is never deleted.
    if (!target.managed) return this.settle(state, null);
    const link = await this.link(target, repo, deadline);
    const begun = await this.beginWrite(state);
    if (begun !== 'write') return begun === 'gone';
    let answered = false;
    try {
      await link.call((client, destination) => client.remove(destination, deadline));
      answered = true;
      return await this.settle(state, { kind: 'remove' });
    } catch (error) {
      if (error instanceof CiSyncDeferred) throw error;
      const unsettled = !answered && isUnsettled(error);
      throw new CiWriteError(this.failureOf(error, target.id), 'remove', false, false, true, unsettled);
    }
  }

  private async push(state: TargetState, secret: Secret, deadline: number): Promise<boolean> {
    const { target, repo } = state;
    // Nothing is written for a deleted project; removals take the other path and go on.
    if (repo.projectDeleted) throw new CiSyncError('project_deleted');
    // Checked again here: a row may hold a name that is refused when a target is added.
    if (targetNameProblem(target.kind, target.name)) throw new CiSyncError('name_reserved');
    const { value, version } = await this.readValue(target, secret, deadline);
    // Checked before the copy is marked as koda's: a value the forge cannot take must not claim a name.
    const problem = forgeValueProblem(target.kind, value);
    if (problem) throw new CiSyncError(problem);

    const link = await this.link(target, repo, deadline);
    const claimed = !target.managed;
    if (claimed) await this.assertMayWrite(target, link, deadline);
    const begun = await this.beginWrite(state, { managed: true });
    if (begun !== 'write') return begun === 'gone';

    const replace = claimed && target.replaceExisting;
    let answered = false;
    try {
      const { updatedAt } = await link.call((client, destination) =>
        client.put(destination, value, { replace }, deadline));
      answered = true;
      // The version the value came from: a row that moved on since the first read is compared as pushed.
      return await this.settle({ ...state, desired: { kind: 'present', version } }, { kind: 'put', updatedAt });
    } catch (error) {
      if (error instanceof CiSyncDeferred) throw error;
      const failure = this.failureOf(error, target.id);
      // Only the client knows that nothing was left behind: anything else counts as unknown.
      const refused = error instanceof CiSyncError && !error.leftBehind;
      const sent = !(error instanceof CiSyncError) || error.writeSent;
      throw new CiWriteError(failure, 'put', refused, claimed, sent, !answered && isUnsettled(error));
    }
  }

  /** A copy koda does not own yet is overwritten only with consent. */
  private async assertMayWrite(target: CiTarget, link: ForgeLink, deadline: number): Promise<void> {
    const { exists } = await link.call((client, destination) => client.exists(destination, deadline));
    if (exists && !target.replaceExisting) throw new CiSyncError('already_exists');
  }

  /**
   * Committed before the forge is written: a run that dies or stalls from here on leaves a row that does not
   * read as synced. A push also marks the copy as koda's here, so koda's own copy does not look like someone
   * else's afterwards. The write was decided before the lock: a row that changed since is left as it is, to be
   * read again. Defers, with nothing written, when the lease is another's.
   */
  private beginWrite({ target, lease }: TargetState, mark: CiTargetPatch = {}): Promise<Begin> {
    return this.txManager.run(async () => {
      const locked = await this.repository.lockById(target.id);
      if (!locked) return 'gone';
      if (!holdsLease(locked, lease)) throw leaseLost();
      if (!sameDecision(locked, target)) return 'changed';
      return (await this.quietPatch(target.id, { ...UNCONFIRMED, ...mark })) !== null ? 'write' : 'gone';
    });
  }

  private async readValue(
    target: CiTarget,
    secret: Secret,
    deadline: number,
  ): Promise<{ value: string; version: number }> {
    const value = await this.storedValue(secret, deadline);
    if (value !== null) return { value, version: secret.version };
    // A rotation may have committed and discarded this value since the row was read.
    const current = await this.secrets.findById(secret.id);
    const movedOn = current !== null && current.storeKey !== secret.storeKey
      && desiredOf(target, current).kind === 'present';
    const next = movedOn ? await this.storedValue(current, deadline) : null;
    if (current === null || next === null) throw new CiSyncError('store_unavailable');
    return { value: next, version: current.version };
  }

  private async storedValue(secret: Secret, deadline: number): Promise<string | null> {
    const store = this.registry.storeById(secret.storeId);
    if (!store) throw new CiSyncError('store_unavailable');
    try {
      return await beforeDeadline(() => store.get(secret.storeKey), deadline);
    } catch {
      throw new CiSyncError('store_unavailable');
    }
  }

  private async link(target: CiTarget, repo: FlowRepo, deadline: number): Promise<ForgeLink> {
    const { kind, environment, name } = target;
    if (kind === 'GITLAB_PROJECT') return this.gitlabLink(target, repo, deadline);
    if (repo.provider !== 'github') throw new CiSyncError('destination_missing');
    if (repo.githubInstallationId === null) throw new CiSyncError('permission_missing');
    const destination: CiDestination = {
      kind, installationId: repo.githubInstallationId, owner: repo.owner, repo: repo.name, environment, name,
    };
    return { destination, call: (operation) => operation(this.github, destination) };
  }

  private async gitlabLink(target: CiTarget, repo: FlowRepo, deadline: number): Promise<ForgeLink> {
    if (repo.provider !== 'gitlab') throw new CiSyncError('destination_missing');
    const project = await this.gitlabCredentials.targetOf({ id: repo.id, host: repo.host }).catch((error: unknown) => {
      if (error instanceof RepoCheckException) throw new CiSyncError('token_missing');
      throw error;
    });
    const credential = await this.repository.findCredential(repo.id);
    if (credential?.invalidAt) throw new CiSyncError('token_invalid');
    const { token, storeKey } = await beforeDeadline(() => this.syncTokens.resolve(repo.id), deadline)
      .catch((error: unknown) => {
        // The only thing resolving a token waits for is the store.
        if (error instanceof CiSyncError && error.failure === 'provider_unreachable') {
          throw new CiSyncError('store_unavailable');
        }
        throw error;
      });
    const destination: CiDestination = {
      ...project, kind: 'GITLAB_PROJECT', token, name: target.name, protected: target.protected,
    };
    return {
      destination,
      call: (operation) => operation(this.gitlab, destination).catch(async (error: unknown) => {
        if (error instanceof CiSyncError && error.failure === 'token_invalid') {
          await bookkeeping('fleet.ci-sync', () => this.syncTokens.markInvalid(repo.id, storeKey));
        }
        throw error;
      }),
    };
  }

  /**
   * Records the outcome, unless the target or its secret changed since the state the forge was given (false)
   * or the lease went to another run (deferred).
   */
  private async settle(state: TargetState, write: ForgeWrite | null): Promise<boolean> {
    const outcome = await this.txManager.run(() => this.record(state, write));
    if (outcome === 'lease-lost') throw leaseLost();
    return outcome === 'recorded';
  }

  /** The body of `settle`, in its transaction. */
  private async record(state: TargetState, write: ForgeWrite | null): Promise<'recorded' | 'changed' | 'lease-lost'> {
    const { target, desired, lease } = state;
    const locked = await this.repository.lockById(target.id);
    if (!locked) return 'recorded';
    // Consent to overwrite someone else's copy is spent by the first push, whatever happens next. It goes into
    // the one patch of whichever branch records the push: a second update of the row in this transaction would
    // re-check its foreign keys and so lock the secret row, which a secret write holds while it waits for this one.
    const spent: CiTargetPatch = write?.kind === 'put' && locked.replaceExisting ? { replaceExisting: false } : {};
    const secret = locked.secretId === null ? null : await this.secrets.findById(locked.secretId);
    const owned = holdsLease(locked, lease);
    // With no write, the outcome rests on the copy not being koda's, which a late run can change.
    const claimedSince = !write && locked.managed && !target.managed;
    if (!owned || claimedSince || locked.revision !== target.revision
      || !sameDesired(desiredOf(locked, secret), desired)) {
      // This write may have landed after a newer run recorded its own: that record is no longer true.
      if (write) {
        await this.quietPatch(target.id, { ...UNCONFIRMED, ...spent, ...(write.kind === 'put' && { managed: true }) });
      }
      return owned ? 'changed' : 'lease-lost';
    }

    if (desired.kind === 'remove') {
      await this.repository.remove(target.id);
      await this.recordAudit(state, 'CI copy removed');
      return 'recorded';
    }
    if (desired.kind === 'withdraw') {
      // Taking the copy back changes what is there, so an unused consent to replace goes with it.
      const withdrawn = { ...UNCONFIRMED, ...NO_FAILURE, managed: false, ...(write && { replaceExisting: false }) };
      if (!write) {
        await this.quietPatch(target.id, withdrawn);
        return 'recorded';
      }
      await this.repository.patch(target.id, withdrawn);
      await this.recordAudit(state, 'CI copy withdrawn');
      return 'recorded';
    }
    await this.repository.patch(target.id, {
      ...spent, ...NO_FAILURE, managed: true, syncedVersion: desired.version, syncedRevision: target.revision,
      syncedAt: new Date(), forgeUpdatedAt: write?.kind === 'put' ? write.updatedAt : null,
    });
    await this.recordActivity(state, 'secret.synced', { version: desired.version });
    await this.recordAudit(state, `CI copy synced at version ${desired.version}`);
    return 'recorded';
  }

  /**
   * A failure is announced when its word or the revision it happened at is new; a retry only refreshes its
   * time. Answers since when the target has been failing, or `lease-lost`: another run's record is not
   * overwritten with this failure. On a row whose revision moved on, only what the write may have done to the
   * forge is recorded.
   */
  private async fail(
    state: TargetState,
    failure: CiSyncFailure,
    error: unknown,
  ): Promise<Failed | 'lease-lost'> {
    const { target, secret, lease } = state;
    const write = error instanceof CiWriteError ? error : null;
    try {
      return await this.txManager.run(async () => {
        const locked = await this.repository.lockById(target.id);
        if (!locked) return { failingSince: null, moved: false };
        // Consent to replace covers one attempt on what was there when it was given: it is kept only when this
        // one sent nothing to the forge and did not end on somebody else's copy.
        const spent = write?.operation === 'put' && (write.sent || failure === 'already_exists');
        // Unless the forge definitely took nothing, a put may have left a copy behind.
        const unconfirmed: CiTargetPatch = {
          ...(write && UNCONFIRMED),
          ...(write?.operation === 'put' && !write.refused && { managed: true }),
          ...(spent && locked.replaceExisting && { replaceExisting: false }),
        };
        if (!holdsLease(locked, lease)) {
          if (write) await this.quietPatch(target.id, unconfirmed);
          return 'lease-lost';
        }
        // A mark this run set goes back when nothing was left behind. So does any mark when the put found
        // somebody else's variable there.
        const unmark = write?.operation === 'put' && write.refused && (write.claimed || failure === 'already_exists');
        if (locked.revision !== target.revision) {
          const facts: CiTargetPatch = { ...unconfirmed, ...(unmark && { managed: false }) };
          if (write) await this.quietPatch(target.id, facts);
          return { failingSince: locked.failingSince, moved: true };
        }
        const news = locked.lastError !== failure || locked.failedRevision !== target.revision;
        const failingSince = (locked.lastError !== null && locked.failingSince) || new Date();
        const patch: CiTargetPatch = {
          ...unconfirmed, ...(unmark && { managed: false }),
          lastError: failure, lastErrorAt: new Date(), failedRevision: target.revision, failingSince,
        };
        if (!news) {
          await this.quietPatch(target.id, patch);
          return { failingSince, moved: false };
        }
        await this.repository.patch(target.id, patch);
        await this.recordActivity(state, 'secret.sync_failed', {
          ...(secret && { version: secret.version }), failure,
        });
        await this.recordAudit(state, `CI copy sync failed: ${failure}`);
        return { failingSince, moved: false };
      });
    } catch (recording) {
      // The caller still answers with the failure it came with.
      this.failureOf(recording, target.id);
      return { failingSince: null, moved: false };
    }
  }

  /** A write that changes neither what the forge holds nor what is reported about it. */
  private quietPatch(id: string, patch: CiTargetPatch): Promise<CiTarget | null> {
    return bookkeeping('fleet.ci-sync', () => this.repository.patch(id, patch));
  }

  /** Anything but a `CiSyncError` is `provider_error`, and only its name is logged. */
  private failureOf(error: unknown, targetId: string): CiSyncFailure {
    if (error instanceof CiSyncError) return error.failure;
    const name = error instanceof Error ? error.name : 'unknown';
    this.logger.warn(`ci sync failed with ${name}: targetId=${targetId}`);
    return 'provider_error';
  }

  private recordActivity(
    { target, repo }: TargetState,
    action: 'secret.synced' | 'secret.sync_failed',
    detail: { version?: number; failure?: CiSyncFailure },
  ): Promise<void> {
    const { kind, environment, name } = target;
    return this.activity.record({
      actorType: 'SYSTEM', actorId: ACTOR_ID, action, entityType: 'secret',
      entityId: target.secretId ?? target.id, projectId: recordProjectOf(target, repo),
      payload: { name, kind, repo: `${repo.owner}/${repo.name}`, environment, ...detail },
    });
  }

  private recordAudit({ target, repo }: TargetState, summary: string): Promise<void> {
    return this.audit.record({
      key: AUDIT_KEY, resourceType: 'secret-ci-target', resourceId: target.id,
      projectId: recordProjectOf(target, repo), summary,
    });
  }
}
