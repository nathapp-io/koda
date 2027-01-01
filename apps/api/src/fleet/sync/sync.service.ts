import { Inject, Injectable, Logger } from '@nestjs/common';
import { bookkeeping } from '../../action-context/audit-coverage';
import { AuthException } from '@nathapp/nestjs-common';
import { FleetJobKind } from '../../common/enums';
import { ProjectMcpOAuthTokens } from '../../projects/mcp/oauth/project-mcp-oauth-tokens';
import { MCP_OAUTH_GRANT_MARGIN_MS, MCP_OAUTH_PREPASS_BUDGET_MS } from '../../projects/mcp/oauth/mcp-oauth.constants';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import type { LiveFleetJobEvent } from '../../live/live-event';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { parseCapabilities } from '../common/capabilities';
import { isSupportedProtocolVersion } from '../common/protocol';
import type {
  FleetCommandOut, GitToken, GitTokenError, TokenRequest, JobAck, JobVariableRequest, MaskedValueRequest, ProviderKeyError, ProviderKeyGrant, ProviderKeyRequest,
  SyncResponse,
} from '../common/protocol';
import { responsibleUserOf } from '../common/responsible-user';
import { GitTokenBroker } from '../git-broker/git-token.broker';
import type { GitTokenPurpose } from '../git-broker/git-token.broker';
import { RUNNER_DISABLED_REASON } from '../jobs/fleet-jobs.service';
import { FleetJobLivePublisher } from '../jobs/fleet-job-live.publisher';
import { PlacementService, type ThreadPressure } from '../jobs/placement.service';
import { RunnerNotifier } from '../jobs/runner-notifier';
import { fetchableProjectRepos } from '../jobs/project-repos-assign';
import type { FleetJobRecord, FleetRepoRef } from '../jobs/domain/fleet-job.domain';
import { FLEET_JOB_REPOSITORY, IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import { RUNNER_HELD_STATES, isTerminal } from '../jobs/job-state';
import { ProviderCredentialsService } from '../provider-credentials/provider-credentials.service';
import type { ProviderCredential } from '../provider-credentials/provider-credential.domain';
import { FleetJobTicketEffects } from '../tickets/fleet-job-ticket.effects';
import { ProtocolVersionException } from '../runners/protocol-version.exception';
import { FenceService } from './fence.service';
import { CommandAckProcessor } from './command-ack.processor';
import { JobReportProcessor } from './job-report.processor';
import { JobVariableGranter, type JobVariableOutcome } from './job-variable.granter';
import { MaskedValueGranter, type MaskedValueOutcome } from './masked-value.granter';
import { PrAttributionService } from './pr-attribution.service';
import { parseDoneWorktree, parseSyncRequest } from './sync-request.parser';
import { ThreadJobEffects } from '../threads/thread-job-effects';
import { CHAT_THREAD_REPOSITORY, type ChatThreadRepository } from '../threads/domain/chat-thread.domain';

/** US-006: the hand-out lease a provider key grant carries. */
export const PROVIDER_KEY_LEASE_MS = 10 * 60_000;

/** Maximum time a runner's idle-release claim suppresses duplicate release requests. */
export const IDLE_RELEASE_WINDOW_MS = 5_000;

/** US-006: what one sync's provider requests produced, merged into the sync response. */
interface ProviderGrantOutcome {
  providerKeys: ProviderKeyGrant[];
  providerKeyErrors: ProviderKeyError[];
  unknownJobIds: string[];
}

/**
 * The purpose of a job's default (repo-less) token; a command without one gets the write token. A purpose keeps the
 * token under its own cache key, so a read credential never answers a request that writes (US-005). Missions: a
 * PHASE job reads while code of the repository may run, and gets the push token only when its runner asks to push;
 * `push` changes nothing for any other command.
 */
function defaultTokenPurpose(command: FleetJobKind, push: boolean): { purpose?: GitTokenPurpose } {
  if (command === FleetJobKind.PHASE) return { purpose: push ? 'push' : 'read' };
  if (command === FleetJobKind.AGENT) return { purpose: 'read' };
  if (command === FleetJobKind.REVIEW) return { purpose: 'review' };
  if (command === FleetJobKind.FIX) return { purpose: 'fix' };
  return {};
}

/**
 * POST /fleet/runner/sync (spec §3.2). Step 1 is several short transactions (plan D5):
 * acks, one per reported job, boot reconcile, placement fill. Step 2, only when there is
 * nothing to return: wait for a command, holding no transaction or connection.
 */
@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);
  // Like RunnerNotifier, this coordinates long polls on the single API instance.
  // Review L2, accepted by design: the claim is per queued job, not per runner. When two runners see the same job
  // under pressure, the second waits out the claim; if the first runner then skips its release (a close already in
  // flight), the second cannot help for up to IDLE_RELEASE_WINDOW_MS. Bounded and self-healing on one instance.
  private readonly releaseRequests = new Map<string, number>();

  private async reserveIdleRelease(pressure: ThreadPressure, runnerId: string): Promise<{ capacity: number } | { retryInMs: number } | undefined> {
    const now = Date.now();
    const existingExpiry = this.releaseRequests.get(pressure.jobId);
    if (existingExpiry !== undefined && existingExpiry > now) return { retryInMs: existingExpiry - now };

    const job = await this.repo.findById(pressure.jobId);
    if (job?.state !== 'QUEUED' || (job.pinnedRunnerId && job.pinnedRunnerId !== runnerId)) return;
    // Concurrent polls can finish the read together. Recheck and report the outstanding claim.
    const claimNow = Date.now();
    const currentExpiry = this.releaseRequests.get(pressure.jobId);
    if (currentExpiry !== undefined && currentExpiry > claimNow) return { retryInMs: currentExpiry - claimNow };

    const expiresAtMs = claimNow + IDLE_RELEASE_WINDOW_MS;
    this.releaseRequests.set(pressure.jobId, expiresAtMs);
    setTimeout(() => {
      if (this.releaseRequests.get(pressure.jobId) === expiresAtMs) this.releaseRequests.delete(pressure.jobId);
    }, IDLE_RELEASE_WINDOW_MS).unref();
    return { capacity: pressure.capacity };
  }

  constructor(
    @Inject(FLEET_JOB_REPOSITORY) private readonly repo: IFleetJobRepository,
    private readonly reports: JobReportProcessor,
    private readonly acks: CommandAckProcessor,
    private readonly placement: PlacementService,
    private readonly live: FleetJobLivePublisher,
    private readonly notifier: RunnerNotifier,
    @Inject(FLEET_CFG) private readonly fleetConfig: Pick<IFleetConfig, 'syncWaitMs'>,
    private readonly broker: GitTokenBroker,
    private readonly fence: FenceService,
    private readonly attribution: PrAttributionService,
    private readonly ticketEffects: FleetJobTicketEffects,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly threadEffects: ThreadJobEffects,
    @Inject(CHAT_THREAD_REPOSITORY) private readonly threads: ChatThreadRepository,
    private readonly providerCredentials: ProviderCredentialsService,
    private readonly activity: FleetActivityService,
    private readonly mcpOAuth: ProjectMcpOAuthTokens,
    private readonly variableGranter: JobVariableGranter,
    private readonly maskedGranter: MaskedValueGranter,
  ) {}

  /**
   * `signal` aborts when the runner closed the request (it woke its own loop, or went away). The long poll then ends
   * at once, and once the abort is seen the dead response is handed nothing further: no idle-release claim, no
   * commands marked delivered after the wait, and not the one-shot re-probe request, which would otherwise be cleared
   * into a response nobody reads (review M2). Work done before the abort (acks, reports, placement) stands.
   */
  async sync(runnerId: string, raw: unknown, signal?: AbortSignal): Promise<SyncResponse> {
    const version = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>).protocolVersion : undefined;
    if (!isSupportedProtocolVersion(version)) throw new ProtocolVersionException(version);
    const req = parseSyncRequest(raw);
    // Review M3: a malformed catalog or effort entry is dropped on its own; say which, so a runner bug is visible.
    const dropped: string[] = [];
    const capabilities = req.capabilities === undefined ? undefined : parseCapabilities(req.capabilities, (what) => dropped.push(what));
    if (dropped.length > 0) {
      this.logger.warn(`Runner ${runnerId} capabilities: dropped ${dropped.length} malformed entr${dropped.length === 1 ? 'y' : 'ies'}: ${dropped.slice(0, 5).map((what) => JSON.stringify(what.slice(0, 80))).join(', ')}`);
    }
    const now = new Date();
    const seen = await bookkeeping('runner.heartbeat', () => this.repo.recordRunnerSync(runnerId, {
      now, bootId: req.bootId, daemonVersion: req.daemonVersion, protocolVersion: req.protocolVersion, capabilities,
      // worktree-cleanup US-003: the housekeeping report's disk measurement rides the heartbeat write.
      ...(req.housekeeping?.diskUsage !== undefined ? { diskUsage: req.housekeeping.diskUsage } : {}),
      // operator-leftovers US-009: the leftover report rides the heartbeat write; absent leaves the stored one.
      ...(req.leftovers !== undefined ? { leftovers: req.leftovers } : {}),
    }));
    if (!seen) throw new AuthException({}, 'fleet.runnerAuth');
    // worktree-cleanup US-003: the worktrees this runner says it removed. The report is bounded by
    // `SYNC_LIMITS.removedWorktrees` and only touches worktrees of threads pinned to it; a database failure leaves
    // it unrecorded, so the runner sends it again on its next sync.
    const removedWorktrees = req.housekeeping?.removedWorktrees ?? [];
    if (removedWorktrees.length > 0) await this.threads.markWorktreesRemoved(runnerId, removedWorktrees);

    const { live: ackLive } = await this.acks.process(runnerId, req.bootId, req.commandAcks, now);
    const live: LiveFleetJobEvent[] = [...ackLive];
    const jobAcks: JobAck[] = [];
    const unknownJobIds: string[] = [];
    for (const report of req.jobs) {
      // One failing job must not block the rest of the sync (review M2): no ack for it, the runner resends it.
      try {
        const outcome = await this.reports.process(runnerId, report, now);
        if (outcome.ack) jobAcks.push(outcome.ack);
        if (outcome.unknown) unknownJobIds.push(report.jobId);
        live.push(...outcome.live);
      } catch (error) {
        this.logger.error(`Sync: job ${report.jobId} from runner ${runnerId} failed: ${error instanceof Error ? error.name : 'unknown'}`);
      }
    }
    // Every sync, not only when the boot id changed (review M3): a crash between recording the new
    // boot id and queueing READOPT must not strand held jobs. Idempotent through runnerBootId and
    // the pending-READOPT check.
    try {
      await this.acks.reconcileBoot(runnerId, req.bootId, now, seen.previousBootId !== req.bootId);
    } catch (error) {
      this.logger.error(`Sync: boot reconcile for runner ${runnerId} failed: ${error instanceof Error ? error.name : 'unknown'}`);
    }
    this.live.publish(live);
    if (req.freeSlots > 0) {
      try {
        await this.placement.fillRunner(runnerId, req.freeSlots, now);
      } catch (error) {
        this.logger.error(`Sync: placement for runner ${runnerId} failed: ${error instanceof Error ? error.name : 'unknown'}`);
      }
    }
    let pressure: ThreadPressure | undefined;
    if (req.protocolVersion >= 4) {
      try {
        pressure = await this.placement.fillRunnerThreads(runnerId, now, req.idleThreadSessions);
      } catch (error) {
        this.logger.error(`Sync: placement for runner ${runnerId} failed: ${error instanceof Error ? error.name : 'unknown'}`);
      }
    }
    await this.afterTerminal(live.filter((e) => isTerminal(e.state)).map((e) => e.jobId));

    const tokens = await this.grantTokens(runnerId, req.tokenRequests, now, seen.enabled);
    const provider = await this.grantProviderKeys(runnerId, req.providerRequests ?? [], now, seen.enabled);
    // Together, so their store reads share one time budget instead of adding up.
    const [variables, masked] = await Promise.all([
      this.grantJobVariables(runnerId, req.variableRequests ?? [], seen.enabled),
      this.grantMaskedValues(runnerId, req.maskedValueRequests ?? [], seen.enabled),
    ]);
    let commands = await this.deliver(runnerId, now);
    let reservation: { capacity: number } | { retryInMs: number } | undefined;
    // Review L1: only a runner that reports an idle session gets the release hint. An older runner sends no count and
    // ignores the hint, so reserving for it would only shorten its poll.
    // Review F2: a request the runner already closed must not spend the per-job claim on a hint nobody reads.
    if (pressure !== undefined && (req.idleThreadSessions ?? 0) > 0 && !signal?.aborted) {
      try {
        reservation = await this.reserveIdleRelease(pressure, runnerId);
      } catch {
        this.logger.warn('Could not recheck queued turn for idle release');
      }
    }
    const idle = jobAcks.length === 0 && unknownJobIds.length === 0 && commands.length === 0 &&
      // US-002/AC-12: a command acknowledgement is not an idle poll. The runner holds such a request open (its own
      // non-idle rule) so a wake cannot abort it, and a thread turn that finishes during that wait could not wake
      // the loop to report its idle session — the release would be delayed by the whole poll. Answering at once
      // lets the runner's next request be the abortable idle poll the completion can wake.
      req.commandAcks.length === 0 &&
      // #800: a housekeeping report likewise: the runner does not abort a request that carries one, so a token or a
      // secret a job asks for meanwhile would wait out the poll.
      req.housekeeping === undefined &&
      tokens.gitTokens.length === 0 && tokens.gitTokenErrors.length === 0 && tokens.unknownJobIds.length === 0 &&
      // US-006: a grant or a refusal is an answer, so the runner must not wait out the long poll for it.
      provider.providerKeys.length === 0 && provider.providerKeyErrors.length === 0 && provider.unknownJobIds.length === 0 &&
      variables.jobVariables.length === 0 && variables.jobVariableErrors.length === 0 && variables.unknownJobIds.length === 0 &&
      masked.maskedValues.length === 0 && masked.maskedValueErrors.length === 0 && masked.unknownJobIds.length === 0;
    if (idle && !(reservation && 'capacity' in reservation)) {
      const waitMs = reservation && 'retryInMs' in reservation
        ? Math.min(this.fleetConfig.syncWaitMs, reservation.retryInMs)
        : this.fleetConfig.syncWaitMs;
      await this.notifier.wait(runnerId, waitMs, async () =>
        (await this.repo.findPendingCommands(runnerId)).length > 0
        || (await this.repo.hasPendingReprobe(runnerId))
        // operator-actions US-007: a restart request wakes the poll too, so it is answered by this sync.
        || (await this.repo.hasPendingRestart(runnerId, new Date()))
        // operator-leftovers US-012: a fresh stop request wakes the poll for delivery in this response.
        || (await this.repo.hasPendingLeftoverStop(runnerId, new Date())), signal);
      if (!signal?.aborted) commands = await this.deliver(runnerId, new Date());
    }
    // US-005: a re-probe request is a command handed to the runner, so taking it is bookkeeping. It is taken last,
    // after a wait that could have ended for another reason, so the request travels in the very response this sync
    // returns rather than in a response the runner would have to poll again for. A lost response loses that request
    // (the operator presses Re-check again) — the column is already cleared and that is deliberate.
    const reprobe = signal?.aborted ? false : await bookkeeping('runner.command-delivery', () => this.repo.takeReprobeRequest(runnerId));
    // operator-actions US-007: the operator's restart request, taken last, right after the re-probe request, for the
    // same reasons — it travels in this response, and a response lost on the way loses the request (the operator
    // asks again). Taking it clears the column whatever its age; only a request at most RESTART_REQUEST_TTL_MS old
    // answers true, so a request the runner never came for is dropped instead of restarting it later. Review B2: the
    // request names the boot it was made for, and the take runs after `recordRunnerSync` wrote this request's boot
    // id, so a request whose boot is gone — the daemon restarted on its own — is discarded instead of restarting
    // the daemon that came back. Review B2 (re-review): the take is given this request's boot, not the boot stored
    // on the row at the moment of the take, so an overlapping poll of a boot that is gone leaves the request for the
    // poll of the boot it names instead of consuming it into a response nobody reads.
    const restart = signal?.aborted
      ? false
      : await bookkeeping('runner.command-delivery', () => this.repo.takeRestartRequest(runnerId, new Date(), req.bootId));
    // operator-leftovers US-012: take after restart so both requests can travel in one response; abort leaves it pending.
    const stopLeftovers = signal?.aborted
      ? []
      : await bookkeeping('runner.command-delivery', () => this.repo.takeLeftoverStops(runnerId, new Date()));
    const threadCapacityPressure = reservation && 'capacity' in reservation ? reservation.capacity : undefined;
    // worktree-cleanup US-003: the done worktrees of this runner, only when its stored capabilities advertise the
    // cleanup — a runner that cannot prune them is never sent the list. `seen.capabilities` is what is stored after
    // this sync, which is the reported capabilities or the ones already stored when the request carries none.
    const [archivedThreadIds, doneWorktrees] = await Promise.all([
      this.threads.archivedThreadIds(runnerId),
      seen.capabilities?.worktreeCleanup === true ? this.threads.doneWorktreesFor(runnerId) : undefined,
    ]);
    return {
      jobAcks, commands, gitTokens: tokens.gitTokens, gitTokenErrors: tokens.gitTokenErrors,
      providerKeys: provider.providerKeys, providerKeyErrors: provider.providerKeyErrors,
      // Both keys are always present: that is how a runner tells this API from one that hands out no variables.
      jobVariables: variables.jobVariables, jobVariableErrors: variables.jobVariableErrors,
      ...(req.maskedValueRequests !== undefined
        ? { maskedValues: masked.maskedValues, maskedValueErrors: masked.maskedValueErrors }
        : {}),
      unknownJobIds: [...new Set([...unknownJobIds, ...tokens.unknownJobIds, ...provider.unknownJobIds, ...variables.unknownJobIds, ...masked.unknownJobIds])],
      ...(threadCapacityPressure !== undefined ? { threadCapacityPressure } : {}),
      archivedThreadIds,
      ...(doneWorktrees !== undefined ? { doneWorktrees } : {}),
      // Strictly `=== true`: the repository answers a boolean, and a truthy non-boolean from a mis-wired double
      // must not put a `reprobe` key on the wire.
      ...(reprobe === true ? { reprobe: true as const } : {}),
      // operator-actions US-007: the same strictness for the restart request — absent unless this sync took one.
      ...(restart === true ? { restart: true as const } : {}),
      ...(stopLeftovers.length > 0 ? { stopLeftovers } : {}),
    };
  }

  /** Retained sync pages are hints: check current PR/flow eligibility and the exact feature/head before removal. */
  async checkDoneWorktree(runnerId: string, raw: unknown): Promise<{ eligible: boolean }> {
    const candidate = parseDoneWorktree(raw);
    const rows = await this.threads.doneWorktreesFor(runnerId, candidate);
    return { eligible: rows.length === 1 };
  }

  /** Spec §6.3: fence each request (ABANDON on a stale epoch), then mint outside any transaction. */
  protected async grantTokens(runnerId: string, requests: ReadonlyArray<TokenRequest>, now: Date, enabled: boolean) {
    const gitTokens: GitToken[] = [];
    const gitTokenErrors: GitTokenError[] = [];
    const unknownJobIds: string[] = [];
    const toMint = await this.txManager.run(async () => {
      const granted: Array<{ jobId: string; leaseEpoch: number; repo: FleetRepoRef; repoId?: string; readOnly?: boolean; purpose?: GitTokenPurpose }> = [];
      // Review B3: take every distinct job lock in jobId order, like `grantProviderKeys` and the runner-disable sweep,
      // so two overlapping batches that name the same jobs in opposite orders (or a disable sweep) cannot deadlock.
      // The locks are held until the transaction ends either way, so only their order changes; the requests are still
      // answered in their own order.
      const locked = new Map<string, FleetJobRecord | null>();
      for (const jobId of [...new Set(requests.map((req) => req.jobId))].sort()) {
        locked.set(jobId, await this.repo.lockById(jobId));
      }
      for (const req of requests) {
        const job = locked.get(req.jobId) ?? null;
        if (!job) {
          unknownJobIds.push(req.jobId);
        } else if (!this.fence.holds(job, runnerId, req.leaseEpoch)) {
          await this.fence.abandon(runnerId, job, req.leaseEpoch);
        } else if (!(RUNNER_HELD_STATES as readonly string[]).includes(job.state)) {
          gitTokenErrors.push({ jobId: job.id, reason: 'job_not_active', ...(req.repoId !== undefined ? { repoId: req.repoId } : {}) });
        } else if (!enabled) {
          gitTokenErrors.push({ jobId: job.id, reason: RUNNER_DISABLED_REASON, ...(req.repoId !== undefined ? { repoId: req.repoId } : {}) });
        } else if (job.command === FleetJobKind.PHASE && req.push === true && job.cancelRequestedAt) {
          // Missions: a phase that was asked to stop may still read, and may no longer push.
          gitTokenErrors.push({ jobId: job.id, reason: 'job_cancelled', ...(req.repoId !== undefined ? { repoId: req.repoId } : {}) });
        } else {
          const scope = job.command === 'THREAD' ? await this.repo.findThreadTokenScope(job.id) : null;
          if (req.repoId !== undefined) {
            // Worktree membership grants the same write mint as a REPO session, for any thread action.
            // Recheck project/fetchability; the mirror cap does not limit an existing worktree.
            if (scope && await this.repo.hasThreadWorktree(scope.threadId, req.repoId) === true) {
              const repo = await this.repo.findRepo(req.repoId);
              if (repo?.projectId === job.projectId && fetchableProjectRepos([repo]).length === 1) {
                granted.push({ jobId: job.id, leaseEpoch: job.leaseEpoch, repo, repoId: req.repoId });
              } else gitTokenErrors.push({ jobId: job.id, repoId: req.repoId, reason: 'repo_not_assigned' });
            } else {
              // No stored ASSIGN scope: recompute the legacy ordered, capped read-only mirror walk.
              const repos = scope?.kind === 'PROJECT' && scope.action === 'SESSION'
                ? fetchableProjectRepos(await this.repo.findProjectRepos(job.projectId)) : [];
              const repo = repos.find((r) => r.id === req.repoId);
              if (repo) granted.push({ jobId: job.id, leaseEpoch: job.leaseEpoch, repo, repoId: req.repoId, readOnly: true });
              else gitTokenErrors.push({ jobId: job.id, repoId: req.repoId, reason: 'repo_not_assigned' });
            }
            continue;
          }
          if (scope?.kind === 'WORKSPACE' || (scope?.kind === 'PROJECT' && scope.action === 'SESSION')) {
            gitTokenErrors.push({ jobId: job.id, reason: 'repo_not_assigned' });
            continue;
          }
          const repo = await this.repo.findRepo(job.repoId);
          if (repo) granted.push({
            jobId: job.id,
            leaseEpoch: job.leaseEpoch,
            repo,
            ...defaultTokenPurpose(job.command, req.push === true),
            ...(req.fresh === true && (job.command === FleetJobKind.FIX || job.command === FleetJobKind.REVIEW) ? { fresh: true } : {}),
          });
        }
      }
      return granted;
    });
    for (const req of toMint) {
      const { repoId, ...mint } = req;
      const result = await this.broker.mint(mint, now);
      // strictNullChecks is off repo-wide, so `result.ok` does not narrow the MintResult union; `in` does.
      const named = repoId !== undefined ? { repoId } : {};
      if ('error' in result) gitTokenErrors.push({ ...result.error, ...named });
      else gitTokens.push({ ...result.token, ...named });
    }
    return { gitTokens, gitTokenErrors, unknownJobIds };
  }

  /** Job variables are one answer among many: a failure here is answered per job and never fails the sync. */
  private async grantJobVariables(
    runnerId: string,
    requests: readonly JobVariableRequest[],
    enabled: boolean,
  ): Promise<JobVariableOutcome> {
    if (requests.length === 0) return { jobVariables: [], jobVariableErrors: [], unknownJobIds: [] };
    try {
      return await this.variableGranter.grant(runnerId, requests, enabled);
    } catch (error) {
      this.logger.error(`Sync: job variables for runner ${runnerId} failed: ${error instanceof Error ? error.name : 'unknown'}`);
      const jobIds = [...new Set(requests.map((req) => req.jobId))];
      return { jobVariables: [], jobVariableErrors: jobIds.map((jobId) => ({ jobId, reason: 'store_unavailable' })), unknownJobIds: [] };
    }
  }

  /** Like the job variables: a failure is answered per name and never fails the sync. */
  private async grantMaskedValues(
    runnerId: string,
    requests: readonly MaskedValueRequest[],
    enabled: boolean,
  ): Promise<MaskedValueOutcome> {
    if (requests.length === 0) return { maskedValues: [], maskedValueErrors: [], unknownJobIds: [] };
    try {
      return await this.maskedGranter.grant(runnerId, requests, enabled);
    } catch (error) {
      this.logger.error(`Sync: masked values for runner ${runnerId} failed: ${error instanceof Error ? error.name : 'unknown'}`);
      const asked = new Map(requests.map(({ jobId, name }) => [JSON.stringify([jobId, name]), { jobId, name }]));
      const maskedValueErrors = [...asked.values()].map((entry) => ({ ...entry, reason: 'store_unavailable' as const }));
      return { maskedValues: [], maskedValueErrors, unknownJobIds: [] };
    }
  }

  /**
   * Hand out provider keys. OAuth refresh runs in a checked, bounded pre-pass before any job locks.
   * The transaction repeats the fence, runner-held state and vault checks, then resolves the job's scope
   * (a THREAD job's own thread, a fleet job's project/repo). It reads only stored OAuth access tokens;
   * static keys retain their atomic issue row and `credential.issued` activity. Job locks stay in jobId
   * order, so overlapping reversed batches cannot deadlock, and stale fences still queue one ABANDON.
   */
  protected async grantProviderKeys(
    runnerId: string,
    requests: readonly ProviderKeyRequest[],
    now: Date,
    enabled: boolean,
  ): Promise<ProviderGrantOutcome> {
    const providerKeys: ProviderKeyGrant[] = [];
    const providerKeyErrors: ProviderKeyError[] = [];
    const unknownJobIds: string[] = [];
    if (requests.length === 0) return { providerKeys, providerKeyErrors, unknownJobIds };
    // OAuth may do network work under its own session lock/deadline, never under our job locks.
    await this.refreshMcpOAuth(runnerId, requests, enabled);
    await this.txManager.run(async () => {
      // Lock every distinct job first, in jobId order: two overlapping syncs whose batches name the same
      // jobs in opposite orders would otherwise each hold their first lock and wait on the other's, and
      // the transaction manager does not retry a deadlock — the whole sync would fail. The locks are held
      // until the transaction ends either way, so this only changes the order they are taken in.
      const locked = new Map<string, FleetJobRecord | null>();
      for (const jobId of [...new Set(requests.map((req) => req.jobId))].sort()) {
        locked.set(jobId, await this.repo.lockById(jobId));
      }
      for (const req of requests) {
        const job = locked.get(req.jobId);
        if (!job) {
          unknownJobIds.push(req.jobId);
          continue;
        }
        if (!this.fence.holds(job, runnerId, req.leaseEpoch)) {
          await this.fence.abandon(runnerId, job, req.leaseEpoch);
          continue;
        }
        const refusal = this.providerRefusalOf(job, enabled);
        if (refusal !== null) {
          providerKeyErrors.push({ jobId: job.id, providerId: req.providerId, reason: refusal });
          continue;
        }
        const scope = await this.credentialScopeOf(job);
        // A thread job whose turn is gone has no scope, including for an OAuth grant.
        if (scope === null) {
          providerKeyErrors.push({ jobId: job.id, providerId: req.providerId, reason: 'none' });
          continue;
        }
        if (req.providerId.startsWith('mcp-')) {
          const serverId = req.providerId.slice(4);
          const grant = await this.mcpOAuth.currentGrant(scope.projectId, serverId, now);
          if (grant.kind !== 'not_oauth') {
            if (grant.kind === 'token') {
              const leaseEnd = now.getTime() + PROVIDER_KEY_LEASE_MS;
              providerKeys.push({
                jobId: job.id, providerId: req.providerId, key: grant.key,
                expiresAt: new Date(grant.expiresAt === null ? leaseEnd
                  : Math.min(leaseEnd, grant.expiresAt.getTime() - MCP_OAUTH_GRANT_MARGIN_MS)).toISOString(),
                account: `koda:oauth:${serverId}`, fingerprint: grant.fingerprint,
              });
            } else {
              providerKeyErrors.push({ jobId: job.id, providerId: req.providerId, reason: grant.kind });
            }
            // OAuth hand-outs have no vault issue row/activity; lastRefreshAt tracks their activity.
            continue;
          }
        }
        const credential = await this.providerCredentials.resolve({ projectId: scope.projectId, repoId: scope.repoId, providerId: req.providerId });
        const key = credential === null ? null : this.providerCredentials.issueKey(credential);
        if (credential === null || key === null) {
          providerKeyErrors.push({ jobId: job.id, providerId: req.providerId, reason: 'none' });
          continue;
        }
        providerKeys.push({
          jobId: job.id,
          providerId: credential.providerId,
          key,
          expiresAt: new Date(now.getTime() + PROVIDER_KEY_LEASE_MS).toISOString(),
          account: `koda:${credential.scope.toLowerCase()}:${credential.name}`,
          fingerprint: credential.fingerprint,
        });
        await this.recordIssue(runnerId, job, credential);
      }
    });
    return { providerKeys, providerKeyErrors, unknownJobIds };
  }

  /** Best-effort refresh ahead of job locks. Collections live for this batch only (at most 64 requests). */
  private async refreshMcpOAuth(runnerId: string, requests: readonly ProviderKeyRequest[], enabled: boolean): Promise<void> {
    const mcpRequests = requests.filter((req) => req.providerId.startsWith('mcp-'));
    if (mcpRequests.length === 0) return;
    const entries = new Set<string>();
    let timer: ReturnType<typeof setTimeout>;
    const budget = new Promise<void>((resolve) => { timer = setTimeout(resolve, MCP_OAUTH_PREPASS_BUDGET_MS); });
    const refreshes = Promise.all(mcpRequests.map(async (req) => {
      const job = await this.repo.findById(req.jobId);
      if (!job || !this.fence.holds(job, runnerId, req.leaseEpoch) || this.providerRefusalOf(job, enabled) !== null) return;
      const serverId = req.providerId.slice(4);
      const entry = JSON.stringify([job.projectId, serverId, req.refusedFingerprint ?? null]);
      if (entries.has(entry)) return;
      entries.add(entry);
      // ensureFresh catches its own failures and owns its session lock and deadline. Do not cancel it
      // when our budget expires: this sync reads storage, and the next sync can reuse its eventual write.
      await this.mcpOAuth.ensureFresh(job.projectId, serverId, req.refusedFingerprint);
    }));
    try {
      await Promise.race([refreshes, budget]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Why this job may not be handed a key, or null when it may. State and vault first: they leak nothing. */
  private providerRefusalOf(job: FleetJobRecord, runnerEnabled: boolean): ProviderKeyError['reason'] | null {
    if (!(RUNNER_HELD_STATES as readonly string[]).includes(job.state)) return 'job_not_active';
    if (!runnerEnabled) return 'job_not_active';
    if (!this.providerCredentials.isEnabled()) return 'vault_off';
    return null;
  }

  /**
   * The scope a job's key is resolved in. A fleet job answers from its own row; a THREAD job answers from
   * the thread's own project and repo, because its `repoId` is only the worktree anchor (a PROJECT thread
   * must not borrow the REPO key of the repo it happens to be anchored on).
   */
  private async credentialScopeOf(job: FleetJobRecord): Promise<{ projectId: string; repoId: string | null } | null> {
    if (job.command !== FleetJobKind.THREAD) return { projectId: job.projectId, repoId: job.repoId };
    return this.repo.findThreadCredentialScope(job.id);
  }

  /**
   * One hand-out, deduplicated on (job, credential, fingerprint): only the first issue of a key to a job
   * records `credential.issued`, so a runner that re-requests within the lease adds no feed noise. Both
   * rows are bookkeeping of the hand-out itself — the sync records no domain audit entry.
   */
  private recordIssue(runnerId: string, job: FleetJobRecord, credential: ProviderCredential): Promise<void> {
    return bookkeeping('runner.provider-key-issue', async () => {
      const issued = await this.providerCredentials.recordIssue({
        jobId: job.id, credentialId: credential.id, fingerprint: credential.fingerprint,
      });
      if (!issued) return;
      await this.activity.record({
        actorType: 'RUNNER', actorId: runnerId, action: 'credential.issued',
        entityType: 'provider_credential', entityId: credential.id, jobId: job.id, projectId: job.projectId,
        responsibleUserId: responsibleUserOf(job),
        payload: { providerId: credential.providerId, scope: credential.scope, name: credential.name, fingerprint: credential.fingerprint },
      });
    });
  }

  /** Evicts cached tokens; posts the attribution comment (spec §7.1); ticket effects (C9 §3.2). */
  protected async afterTerminal(jobIds: readonly string[]): Promise<void> {
    const ids = [...new Set(jobIds)];
    for (const id of ids) {
      this.broker.evict(id);
      void this.attribution.attribute(id); // fire-and-forget; never throws
    }
    if (ids.length > 0) void this.ticketEffects.onTerminal(ids); // fire-and-forget; never throws (D451)
  }

  private async deliver(runnerId: string, now: Date): Promise<FleetCommandOut[]> {
    const pending = await this.repo.findPendingCommands(runnerId);
    await bookkeeping('runner.command-delivery', () => this.repo.markDelivered(pending.filter((c) => c.deliveredAt === null).map((c) => c.id), now));
    return pending.map((c) => ({ commandId: c.id, type: c.type, jobId: c.jobId, leaseEpoch: c.leaseEpoch, payload: c.payload as FleetCommandOut['payload'] }));
  }
}
