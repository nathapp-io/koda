import { Inject, Injectable, Logger } from '@nestjs/common';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import { BudgetGate } from '../budgets/budget-gate';
import { CiTimeoutReader } from '../ci-runs/ci-timeout.reader';
import { CiSyncFailureReader } from '../ci-sync/ci-sync-failure.reader';
import { CI_FAILED_TARGETS_MAX } from '../ci-sync/ci-target.domain';
import { HeartbeatReader } from '../heartbeats/heartbeat.reader';
import { everyRunnerDelivers, jobVariableScopesOf } from '../common/job-variable-commands';
import { JobVariableReader } from '../secrets/job-variable.reader';
import { SECRET_STORE_REGISTRY, type SecretStoreRegistry } from '../secrets/store/secret-store-registry';
import { QUEUED_SCAN_LIMIT, toLoads } from '../jobs/placement-rules';
import { ProviderCredentialsService } from '../provider-credentials/provider-credentials.service';
import { providerScopeLookupKey, type ProviderLookupScope } from '../provider-credentials/provider-credential.domain';
import { ReleaseWatchReader } from '../release-watch/release-watch.reader';
import { buildAttention } from './attention-rules';
import { LEFTOVER_ITEMS_MAX, LEFTOVER_SETTLE_SEC } from './attention-leftovers';
import { toPlacementThread } from './attention-unplaceable';
import type { SecretStoreAttentionInput } from './attention-secret-stores';
import { buildDashboardView, DashboardView, readCapabilities } from './dashboard-view';
import {
  AttentionItem, AttentionKind, AttentionThresholds, DASHBOARD_LIMITS, DashboardJobRow, DashboardQueuedJobRow, DashboardRunnerRow,
  DashboardScope, PendingSummary,
} from './dashboard.types';
import { DASHBOARD_REPOSITORY, IDashboardRepository } from './domain/dashboard.domain';

type DashboardConfig = Pick<IFleetConfig, 'runnerOfflineSec' | 'jobSilentSec' | 'jobSilentErrorSec' | 'jobStartSec' | 'jobQueuedWarnSec' | 'jobLongSec' | 'runnerCancelSec' | 'credentialExpiryWarnDays' | 'threadsEnabled'>;

/** US-001: the attention list the operator checks against, and where its evidence was cut short. */
export interface AttentionCheck {
  /** Every attention item of the global scope, as `snapshot` would answer it. */
  items: AttentionItem[];
  /** Kinds whose evidence was cut short or could not be read: an absent item proves nothing. */
  partialKinds: ReadonlySet<AttentionKind>;
}

/** What both `snapshot` and `attentionCheck` read and judge for one scope; the view adds recent jobs and counts. */
interface AttentionReads {
  runners: DashboardRunnerRow[];
  /** Every held job per runner (RUN and THREAD), which runner health and the trust-domain rule read. */
  heldByRunner: Map<string, number>;
  /** RUN capacity per runner; THREAD jobs do not take it. */
  runLoads: Map<string, number>;
  /** The fetched active list, at most `activeJobs + 1`; the view shows it as is. */
  active: DashboardJobRow[];
  pending: Map<string, PendingSummary>;
  attention: AttentionItem[];
  partialKinds: Set<AttentionKind>;
}

/** The store health a scope reads, and whether reading it failed. */
interface SecretStoreHealthRead {
  input: SecretStoreAttentionInput;
  failed: boolean;
}

/** The answer for a scope the vault can serve nothing for; shared, never mutated. */
const NO_PROVIDERS: ReadonlySet<string> = new Set<string>();

const NO_SECRET_STORES: SecretStoreAttentionInput = { health: [], bindings: [] };

/**
 * US-001: which kinds rest on evidence that was cut short or could not be read. `runner_unhealthy` is never
 * partial: its conditions are decided from the runner list alone.
 */
function partialKindsOf(counts: { activeCount: number; queuedCount: number; ciFailureCount: number; ciTimeoutsPartial: boolean; releaseWatchPartial: boolean; leftoverCount: number; secretStoresFailed: boolean }): Set<AttentionKind> {
  const partial = new Set<AttentionKind>();
  if (counts.activeCount > DASHBOARD_LIMITS.activeJobs) {
    partial.add('job_silent');
    partial.add('job_waiting_approval');
    partial.add('job_long');
  }
  // The read asks for `QUEUED_SCAN_LIMIT` rows, so a full answer means there may be more.
  if (counts.queuedCount >= QUEUED_SCAN_LIMIT) partial.add('job_unplaceable');
  if (counts.ciFailureCount >= CI_FAILED_TARGETS_MAX) partial.add('ci_sync_failed');
  // US-006: a full page of timeouts, or a watched repository the watch has not looked at for three intervals.
  if (counts.ciTimeoutsPartial) partial.add('ci_timed_out');
  // US-008: the same for the release watch, which both of the waiting checks stand on.
  if (counts.releaseWatchPartial) {
    partial.add('work_unreleased');
    partial.add('release_undeployed');
  }
  // operator-leftovers US-010: the read asks for `LEFTOVER_ITEMS_MAX` entries, so a full answer may hide more.
  if (counts.leftoverCount >= LEFTOVER_ITEMS_MAX) partial.add('job_leftover');
  if (counts.secretStoresFailed) partial.add('secret_store_unavailable');
  return partial;
}

/** S2b (c) spec §1: one snapshot per request; reads in parallel, no transaction (D411). */
@Injectable()
export class FleetDashboardService {
  private readonly logger = new Logger(FleetDashboardService.name);

  constructor(
    @Inject(DASHBOARD_REPOSITORY) private readonly repo: IDashboardRepository,
    private readonly budgets: BudgetGate,
    @Inject(FLEET_CFG) private readonly cfg: DashboardConfig,
    /**
     * C10 (branch review B3): the dry-run judges provider needs exactly as placement does, so it asks the
     * vault's public service which providers it can serve for the queued window's scopes.
     */
    private readonly credentials: ProviderCredentialsService,
    private readonly jobVariables: JobVariableReader,
    @Inject(SECRET_STORE_REGISTRY) private readonly secretStores: SecretStoreRegistry,
    private readonly ciFailureReader: CiSyncFailureReader,
    /** US-004: the heartbeats, read in the global scope only — a heartbeat belongs to no project. */
    private readonly heartbeats: HeartbeatReader,
    /** US-006: the CI runs that ran out of time, read in both scopes. */
    private readonly ciTimeouts: CiTimeoutReader,
    /** US-008: the waiting work of the watched repositories, read in both scopes. */
    private readonly releaseWatch: ReleaseWatchReader,
  ) {}

  async snapshot(scope: DashboardScope, now: Date, viewerId: string): Promise<DashboardView> {
    const [reads, recent, counts] = await Promise.all([
      this.readAttention(scope, now, viewerId),
      this.repo.findRecentJobs(scope, new Date(now.getTime() - DASHBOARD_LIMITS.recentWindowMs), DASHBOARD_LIMITS.recentJobs + 1, viewerId),
      this.repo.countActiveByState(scope),
    ]);
    return buildDashboardView({
      scope, now, offlineSec: this.cfg.runnerOfflineSec, runners: reads.runners, heldByRunner: reads.runLoads,
      active: reads.active, recent, counts, pending: reads.pending, attention: reads.attention,
    });
  }

  /**
   * US-001: the attention list of the global scope as `snapshot` answers it, and the kinds whose evidence was cut
   * short or could not be read. No viewer, so a workspace thread is never named; recent jobs and state counts are
   * not read.
   */
  async attentionCheck(now: Date): Promise<AttentionCheck> {
    const reads = await this.readAttention({ kind: 'global' }, now, '');
    return { items: reads.attention, partialKinds: reads.partialKinds };
  }

  /** The reads and rules both `snapshot` and `attentionCheck` share (US-001). */
  private async readAttention(scope: DashboardScope, now: Date, viewerId: string): Promise<AttentionReads> {
    const [rawRunners, held, active, queued, pauses, secretStores, ciFailures, heartbeats, ciTimeouts, releaseWatch, ignoredCancels, leftovers] = await Promise.all([
      this.repo.findRunners(),
      this.repo.findHeldRefs(),
      this.repo.findActiveJobs(scope, DASHBOARD_LIMITS.activeJobs + 1, viewerId),
      this.repo.findQueuedWindow(QUEUED_SCAN_LIMIT),
      this.budgets.snapshot(now),
      this.secretStoreHealth(scope, now),
      this.ciFailureReader.failing(scope.kind === 'project' ? scope.projectId : null, now),
      // Unlike a store that cannot be asked, a heartbeat that cannot be read fails the whole read:
      // the operator's run then saves `failed` for every check that is on.
      scope.kind === 'global' ? this.heartbeats.list() : Promise.resolve([]),
      // US-006: the timeouts of this scope, in both scopes. Like a heartbeat, a read that rejects fails
      // the whole read: the operator's run saves `failed` for every check that is on.
      this.ciTimeouts.read(scope.kind === 'project' ? scope.projectId : null, now),
      // US-008: the waiting work of this scope, in both scopes, on the same terms as the timeouts.
      this.releaseWatch.read(scope.kind === 'project' ? scope.projectId : null, now),
      // US-002: cancels the runner has not answered within the threshold, read once for every scope.
      this.repo.findIgnoredCancels(new Date(now.getTime() - this.cfg.runnerCancelSec * 1000)),
      // operator-leftovers US-010: jobs whose leftovers were reported, in both scopes, once they settled.
      this.repo.findLeftovers(scope, new Date(now.getTime() - LEFTOVER_SETTLE_SEC * 1000), LEFTOVER_ITEMS_MAX),
    ]);
    const listed = active.slice(0, DASHBOARD_LIMITS.activeJobs);
    const pending = new Map((await this.repo.pendingSummaryByJob(listed.map((j) => j.id))).map((p) => [p.jobId, p] as const));
    const runners: DashboardRunnerRow[] = rawRunners.map((r) => ({ ...r, capabilities: readCapabilities(r.capabilities) }));
    // THREAD jobs consume thread capacity, not RUN capacity; keep the projections separate.
    const loads = toLoads(held);
    const heldByRunner = new Map<string, number>();
    for (const ref of held) heldByRunner.set(ref.runnerId, (heldByRunner.get(ref.runnerId) ?? 0) + 1);
    const thresholds: AttentionThresholds = {
      runnerOfflineSec: this.cfg.runnerOfflineSec, jobSilentSec: this.cfg.jobSilentSec, jobSilentErrorSec: this.cfg.jobSilentErrorSec,
      jobStartSec: this.cfg.jobStartSec, jobQueuedWarnSec: this.cfg.jobQueuedWarnSec, jobLongSec: this.cfg.jobLongSec,
      runnerCancelSec: this.cfg.runnerCancelSec,
      credentialExpiryWarnDays: this.cfg.credentialExpiryWarnDays,
    };
    // US-002: the runner-health rule reads how many cancels each runner ignored and the oldest of them.
    const ignoredByRunner = new Map<string, { count: number; oldest: Date }>();
    for (const cancel of ignoredCancels) {
      const seen = ignoredByRunner.get(cancel.runnerId);
      ignoredByRunner.set(cancel.runnerId, seen === undefined
        ? { count: 1, oldest: cancel.cancelRequestedAt }
        : { count: seen.count + 1, oldest: cancel.cancelRequestedAt < seen.oldest ? cancel.cancelRequestedAt : seen.oldest });
    }
    const attention = buildAttention({ scope, runners, heldByRunner, activeJobs: listed, pending, secretStores: secretStores.input, ciFailures, heartbeats, ciTimeouts: ciTimeouts.timeouts, releaseWatch, leftovers, ignoredCancels: ignoredByRunner, dryRun: { queued, loads, pauses, threadsEnabled: this.cfg.threadsEnabled, ...(await this.vaultAvailability(queued, runners)), ...(await this.jobVariableAvailability(queued, runners)) } }, now, thresholds);
    return {
      runners, heldByRunner, runLoads: new Map([...loads].map(([id, load]) => [id, load.active] as const)),
      active, pending, attention, partialKinds: partialKindsOf({ activeCount: active.length, queuedCount: queued.length, ciFailureCount: ciFailures.length, ciTimeoutsPartial: ciTimeouts.partial, releaseWatchPartial: releaseWatch.partial, leftoverCount: leftovers.length, secretStoresFailed: secretStores.failed }),
    };
  }

  /** Global scope only. A store that cannot be asked never fails the dashboard: it just has no item. */
  private async secretStoreHealth(scope: DashboardScope, now: Date): Promise<SecretStoreHealthRead> {
    if (scope.kind !== 'global') return { input: NO_SECRET_STORES, failed: false };
    try {
      return { input: { health: await this.secretStores.healthSnapshot(now), bindings: this.secretStores.bindings() }, failed: false };
    } catch (error) {
      this.logger.warn(`secret store health could not be read: ${error instanceof Error ? error.name : 'unknown'}`);
      return { input: NO_SECRET_STORES, failed: true };
    }
  }

  /**
   * C10 (branch review B3): the providers the vault can serve each queued job, read once for the whole
   * window. A fleet whose runners report no `providerVault` helper pays no read and the dry-run keeps
   * today's stricter rules, which is the same answer placement gives.
   */
  private async vaultAvailability(
    queued: readonly DashboardQueuedJobRow[],
    runners: readonly DashboardRunnerRow[],
  ): Promise<{ vaultProviders?: (job: DashboardQueuedJobRow) => ReadonlySet<string> }> {
    if (queued.length === 0 || !runners.some((runner) => runner.capabilities?.providerVault === true)) return {};
    const scopes: ProviderLookupScope[] = queued.map((job) => ({ projectId: job.projectId, repoId: job.repoId }));
    const answers = await this.credentials.availableProviders(scopes);
    return { vaultProviders: (job) => answers.get(providerScopeLookupKey(job)) ?? NO_PROVIDERS };
  }

  /**
   * The queued scopes that hold a job variable, read once for the whole window: its `QUEUED_SCAN_LIMIT` rows are
   * well under what one `hasAny` takes. A fleet whose runners all deliver what the window needs pays no read.
   */
  private async jobVariableAvailability(
    queued: readonly DashboardQueuedJobRow[],
    runners: readonly DashboardRunnerRow[],
  ): Promise<{ jobVariableScopes?: ReadonlySet<string> }> {
    const jobs = queued.map(({ command, projectId, repoId, threadTurn }) => ({
      command, projectId, repoId,
      ...(threadTurn ? { thread: toPlacementThread(threadTurn, this.cfg.threadsEnabled) } : {}),
    }));
    if (everyRunnerDelivers(jobs, runners)) return {};
    const scopes = jobVariableScopesOf(jobs);
    if (scopes.size === 0) return {};
    return { jobVariableScopes: await this.jobVariables.hasAny([...scopes.values()]) };
  }
}
