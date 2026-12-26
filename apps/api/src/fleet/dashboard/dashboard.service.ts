import { Inject, Injectable, Logger } from '@nestjs/common';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import { BudgetGate } from '../budgets/budget-gate';
import { CiSyncFailureReader } from '../ci-sync/ci-sync-failure.reader';
import { everyRunnerDelivers, jobVariableScopesOf } from '../common/job-variable-commands';
import { JobVariableReader } from '../secrets/job-variable.reader';
import { SECRET_STORE_REGISTRY, type SecretStoreRegistry } from '../secrets/store/secret-store-registry';
import { QUEUED_SCAN_LIMIT, toLoads } from '../jobs/placement-rules';
import { ProviderCredentialsService } from '../provider-credentials/provider-credentials.service';
import { providerScopeLookupKey, type ProviderLookupScope } from '../provider-credentials/provider-credential.domain';
import { buildAttention } from './attention-rules';
import { toPlacementThread } from './attention-unplaceable';
import type { SecretStoreAttentionInput } from './attention-secret-stores';
import { buildDashboardView, DashboardView, readCapabilities } from './dashboard-view';
import { AttentionThresholds, DASHBOARD_LIMITS, DashboardQueuedJobRow, DashboardRunnerRow, DashboardScope } from './dashboard.types';
import { DASHBOARD_REPOSITORY, IDashboardRepository } from './domain/dashboard.domain';

type DashboardConfig = Pick<IFleetConfig, 'runnerOfflineSec' | 'jobSilentSec' | 'jobSilentErrorSec' | 'jobStartSec' | 'jobQueuedWarnSec' | 'credentialExpiryWarnDays' | 'threadsEnabled'>;

/** The answer for a scope the vault can serve nothing for; shared, never mutated. */
const NO_PROVIDERS: ReadonlySet<string> = new Set<string>();

const NO_SECRET_STORES: SecretStoreAttentionInput = { health: [], bindings: [] };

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
  ) {}

  async snapshot(scope: DashboardScope, now: Date, viewerId: string): Promise<DashboardView> {
    const [rawRunners, held, active, queued, recent, counts, pauses, secretStores, ciFailures] = await Promise.all([
      this.repo.findRunners(),
      this.repo.findHeldRefs(),
      this.repo.findActiveJobs(scope, DASHBOARD_LIMITS.activeJobs + 1, viewerId),
      this.repo.findQueuedWindow(QUEUED_SCAN_LIMIT),
      this.repo.findRecentJobs(scope, new Date(now.getTime() - DASHBOARD_LIMITS.recentWindowMs), DASHBOARD_LIMITS.recentJobs + 1, viewerId),
      this.repo.countActiveByState(scope),
      this.budgets.snapshot(now),
      this.secretStoreHealth(scope, now),
      this.ciFailureReader.failing(scope.kind === 'project' ? scope.projectId : null, now),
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
      jobStartSec: this.cfg.jobStartSec, jobQueuedWarnSec: this.cfg.jobQueuedWarnSec, credentialExpiryWarnDays: this.cfg.credentialExpiryWarnDays,
    };
    const attention = buildAttention({ scope, runners, heldByRunner, activeJobs: listed, pending, secretStores, ciFailures, dryRun: { queued, loads, pauses, threadsEnabled: this.cfg.threadsEnabled, ...(await this.vaultAvailability(queued, runners)), ...(await this.jobVariableAvailability(queued, runners)) } }, now, thresholds);
    const runLoads = new Map([...loads].map(([id, load]) => [id, load.active] as const));
    return buildDashboardView({ scope, now, offlineSec: this.cfg.runnerOfflineSec, runners, heldByRunner: runLoads, active, recent, counts, pending, attention });
  }

  /** Global scope only. A store that cannot be asked never fails the dashboard: it just has no item. */
  private async secretStoreHealth(scope: DashboardScope, now: Date): Promise<SecretStoreAttentionInput> {
    if (scope.kind !== 'global') return NO_SECRET_STORES;
    try {
      return { health: await this.secretStores.healthSnapshot(now), bindings: this.secretStores.bindings() };
    } catch (error) {
      this.logger.warn(`secret store health could not be read: ${error instanceof Error ? error.name : 'unknown'}`);
      return NO_SECRET_STORES;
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
