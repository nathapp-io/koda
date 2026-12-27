import { CONFIG_COMPLETED_OUTCOMES, isConfigKind, type ConfigJobKind, type SnapshotEventPayload, type StateEventPayload } from '@nathapp/fleet-protocol';
import type { BundleFile } from '../bundle/build-bundle';
import type { UploadOutcome } from '../bundle/upload-bundle';
import { CANCELLED_REASON } from '../credentials/broker';
import { errorMessage } from '../errors';
import { readDiagnosticTail, sanitizeDiagnostic } from '../diagnostics';
import { fitConfigResult } from '../executor/config-job/result-fit';
import { fitAgentResult, readAgentResult } from '../executor/agent-job/agent-result';
import { GATE_TIMEOUT_MS } from '../executor/phase-job/gates';
import { GateWatch } from '../executor/phase-job/gate-watch';
import type { ConfigJobRun, JobExecutor, JobWatcher, SpawnHandle, SpawnOptions } from '../executor/job-executor';
import { wipPushValue, type ProgressPushOutcome } from '../executor/progress-push';
import type { Journal } from '../journal/journal';
import type { JobRow } from '../journal/types';
import type { Logger } from '../logger';
import type { DrainResult, LogShipping } from '../logs/types';
import type { Now, Sleep } from '../time';
import { fixBudgetRemainder } from '../verdict/fix-budget';
import { planVerdict } from '../verdict/plan-verdict';
import { runVerdict, type Verdict } from '../verdict/run-verdict';
import type { WorkflowView } from '../verdict/status-view';
import { mapStatusToSnapshot } from '../watcher/status-snapshot';
import { fetchConfigEdit, type ConfigEditSource } from './config-edit-fetch';
import { CONFIG_HEARTBEAT_MS, startHeartbeat } from './heartbeat';
import { JobEvents } from './job-events';
import { killIfOurs } from './kill-if-ours';
import type { RepoMutex } from './repo-mutex';
import { isTerminalState } from './transitions';

export interface BundleUploader {
  upload(job: JobRow, file: BundleFile, rebuild: () => Promise<BundleFile>): Promise<UploadOutcome>;
}

export interface JobRunTuning {
  readonly statusPollMs: number;
  readonly killGraceMs: number;
  /** D60: how often, and for how long, the run waits for the server to ack its UPLOADING event. 0 waits for nothing. */
  readonly ackPollMs: number;
  readonly uploadAckWaitMs: number;
  /** S2a §2.4 (R5): how long the run waits for its logs to reach the server before UPLOADING. */
  readonly logDrainTimeoutMs: number;
  /** S3 §5 lifecycle, D483: a config job's hard timeout. */
  readonly configJobTimeoutMs?: number;
  /** S3 §3, D483: how often a RUNNING config job stamps `heartbeatAt`. */
  readonly configHeartbeatMs?: number;
  /** Missions: the hard limit of a PHASE's gate process. */
  readonly gateTimeoutMs?: number;
}

export interface JobRunDeps {
  readonly journal: Journal;
  readonly executor: JobExecutor;
  readonly mutex: RepoMutex;
  readonly uploader: BundleUploader;
  readonly log: Logger;
  readonly now: Now;
  readonly sleep: Sleep;
  readonly tuning: JobRunTuning;
  /** S2a §2.4 (plan D321): the runner-wide log shipper; nothing in a tick awaits it. */
  readonly logs: LogShipping;
  /** S3 §3: the fenced edit-set fetch (daemon.ts over ServerClient.getConfigEdit). Absent: config jobs fail at once. */
  readonly configEdits?: ConfigEditSource;
}

export type RunStart = 'prepare' | 'reprepare' | 'watch' | 'finish';

const TICK_WARN_EVERY = 30;
const PENDING_SCAN_LIMIT = 100_000;

export const CONFIG_JOB_TIMEOUT_MS = 600_000;

function terminalReason(verdict: Verdict, outcome: UploadOutcome): string | undefined {
  if (outcome.kind === 'too-large') return 'bundle too large';
  if (outcome.kind === 'failed') return verdict.state === 'FAILED' && verdict.reason ? `${verdict.reason}; bundle upload failed` : 'bundle upload failed';
  return verdict.reason ?? undefined;
}

/**
 * Finding 8 (US-006): the cancellation cutoff, which is a RUN rule. A RUN's finish path commits the durable
 * cancellation check and the RUNNING -> UPLOADING transition as one journal step; from that point a CANCEL is refused,
 * so an acknowledged cancellation can never be followed by a run that finishes on its own verdict. Before it —
 * ASSIGNED, a row still queued for the repo mutex, RUNNING — the request is accepted and durable. Every other command
 * kind keeps its previous rule: any non-terminal row accepts (their verdicts and CONFIG's authoritative result are
 * decided elsewhere, and non-RUN behavior is out of this story's scope).
 */
export function canAcceptCancel(row: Pick<JobRow, 'command' | 'state'>): boolean {
  if (isTerminalState(row.state)) return false;
  return row.command !== 'RUN' || row.state !== 'UPLOADING';
}

/** One job, from ASSIGN to cleanup (design §2). Only legal S1 §5.4 transitions are ever emitted (JobEvents refuses the rest). */
export class JobRun {
  private readonly events: JobEvents;
  private cancelSentAtMs: number | null = null;
  private sigkilled = false;
  private halted = false;
  private queued = false;
  private tickErrors = 0;
  private fixChainAttempted = false;
  private fixSpawnFailure: string | undefined;
  private spawnedHere = false;
  private readonly gates = new GateWatch();

  constructor(private readonly deps: JobRunDeps, readonly jobId: string, readonly leaseEpoch: number) {
    this.events = new JobEvents(deps.journal, jobId, leaseEpoch, deps.log);
  }

  private row(): JobRow | null {
    return this.deps.journal.getJob(this.jobId, this.leaseEpoch);
  }

  private mustRow(): JobRow {
    const row = this.row();
    if (!row) throw new Error('job row is gone');
    return row;
  }

  async start(from: RunStart, after?: Promise<void>): Promise<void> {
    try {
      await this.run(from, after);
    } finally {
      // Plan D327: every exit releases the job's log streams, including `stale`, a halt and a failSafe whose own
      // recording failed. Idempotent: cleanup() has normally stopped the key already, before markDone.
      this.deps.logs.stopJob(this.jobId, this.leaseEpoch);
    }
  }

  private async run(from: RunStart, after?: Promise<void>): Promise<void> {
    const first = this.row();
    if (!first) return;
    // D66: queued from here, so a CANCEL before the lock ends the row at once. K11: `after` (the retirement of an older
    // epoch of this job) settles first, and this run then finds its row gone and lets go without calling prepare.
    this.queued = from === 'prepare' || from === 'reprepare';
    if (after) await after;
    const release = await this.deps.mutex.acquire(first.repoKey);
    this.queued = false;
    try {
      const current = this.row();
      if (current === null || current.doneAt !== null) return;   // abandoned, or cancelled while queued (D66)
      await this.lifecycle(from);
    } catch (error) {
      await this.failSafe(error);
    } finally {
      release();
    }
  }

  private async lifecycle(from: RunStart): Promise<void> {
    this.spawnedHere = from === 'prepare' || from === 'reprepare';
    const { command } = this.mustRow();
    if (isConfigKind(command)) {
      await this.runConfig(from, command);
      return;
    }
    // Only the session that spawned the review may chain a fix: readopt has no surviving token cache.
    if (this.spawnedHere && !(await this.prepareAndSpawn(from === 'reprepare'))) return;
    this.registerLogs();
    if (from === 'watch') {
      await this.resumeCredentials();
      await this.resumeApprovals();
    }
    // A PHASE whose agent ended while no daemon ran still owes its gates.
    if (from !== 'finish' || (this.mustRow().state === 'RUNNING' && await this.chainGateStep(this.mustRow()))) await this.watchUntilExit();
    if (this.halted) return;
    await this.finish();
  }

  /**
   * Plan D327: R3 resume — the shipper starts at offset 0 and jumps to the server's size on its first answer.
   * Not after a halt that landed during spawn (halt() already stopped the key), and not for a re-adopted row that is
   * already terminal (its uploads would only collect 409s).
   */
  private registerLogs(): void {
    const row = this.mustRow();
    if (this.halted || isTerminalState(row.state)) return;
    this.deps.logs.register({
      jobId: this.jobId, leaseEpoch: this.leaseEpoch, sources: this.deps.executor.logSources(row),
      lifecycle: (level, message) => this.events.lifecycle(level, message),
    });
  }

  /** D90: a readopted nax may still push; its socket died with the previous daemon. A failure is reported, not fatal. */
  private async resumeCredentials(): Promise<void> {
    const row = this.row();
    if (!row) return;
    try {
      await this.deps.executor.resumeCredentials(row);
    } catch (error) {
      this.events.lifecycle('warn', `git credentials could not be restored: ${errorMessage(error)}`);
    }
  }

  /** Plan D273: asks raised before the restart stay answerable; a failure means they time out and nax denies. */
  private async resumeApprovals(): Promise<void> {
    const row = this.row();
    if (!row) return;
    try {
      await this.deps.executor.resumeApprovals(row);
    } catch (error) {
      this.events.lifecycle('error', `approval relay could not be restored: ${errorMessage(error)}; pending asks will time out and be denied`);
    }
  }

  requestCancel(): boolean {
    const row = this.row();
    if (!row || !canAcceptCancel(row)) return false;
    if (this.queued && row.state === 'ASSIGNED') {
      this.endWhileQueued();
      return true;
    }
    if (row.cancelRequestedAt === null) this.deps.journal.updateJob(this.jobId, this.leaseEpoch, { cancelRequestedAt: this.deps.now().toISOString() });
    if (row.state === 'RUNNING' && this.spawnedHere) this.sendTerm(row);
    return true;
  }

  /** D66: still waiting for the repo mutex, nothing prepared: end at once and free the slot. `start` sees `doneAt` and lets go. */
  private endWhileQueued(): void {
    this.deps.journal.updateJob(this.jobId, this.leaseEpoch, { cancelRequestedAt: this.deps.now().toISOString() });
    this.events.transition('CANCELLED', 'cancelled before start');
    this.deps.journal.markDone(this.jobId, this.leaseEpoch);
  }

  private sendTerm(row: JobRow): void {
    if (this.cancelSentAtMs !== null || row.pgid === null) return;
    this.deps.executor.kill(row.pgid, 'SIGTERM');
    this.cancelSentAtMs = this.deps.now().getTime();
  }

  private cancelRequested(): boolean {
    return this.row()?.cancelRequestedAt != null;
  }

  halt(): void {
    this.halted = true;
    this.deps.logs.stopJob(this.jobId, this.leaseEpoch);
  }

  private async reapQuietly(row: JobRow): Promise<void> {
    await this.deps.executor.reap(row, new Date(row.createdAt)).catch((error) => {
      this.deps.log.warn('reap failed', { jobId: this.jobId, error: errorMessage(error) });
    });
  }

  private higherEpochLive(): boolean {
    return this.deps.journal.jobsById(this.jobId).some((other) => other.leaseEpoch > this.leaseEpoch && other.doneAt === null);
  }

  async abandon(): Promise<void> {
    this.halt();
    const row = this.row();
    if (!row) return;
    // The halted run lets go of the repo mutex as soon as it notices; cleanup must not overlap another job's prepare.
    const release = await this.deps.mutex.acquire(row.repoKey);
    try {
      const current = this.row();
      if (current) await this.abandonCleanup(current);
    } finally {
      this.deps.journal.abandon(this.jobId, this.leaseEpoch);
      release();
    }
  }

  private async abandonCleanup(row: JobRow): Promise<void> {
    try {
      await killIfOurs(this.deps.executor, row, this.deps.log);   // SEC-2: returns void; the matchesProcess=false branch is intentionally silent (D65)
      // D90: the socket is per epoch, so it closes even when a live higher epoch keeps the reap and the profile.
      await this.deps.executor.releaseCredentials(row).catch((error: unknown) => {
        this.deps.log.warn('credential release failed', { jobId: this.jobId, error: errorMessage(error) });
      });
      // Plan D285: the receiver is per epoch, like the credential socket (D90).
      await this.deps.executor.releaseApprovals(row).catch((error: unknown) => {
        this.deps.log.warn('approval relay release failed', { jobId: this.jobId, error: errorMessage(error) });
      });
      if (this.higherEpochLive()) {
        this.deps.log.info('abandon leaves reap and cleanup to the live higher epoch', { jobId: this.jobId, leaseEpoch: this.leaseEpoch });
        return;
      }
      await this.deps.executor.reap(row, new Date(row.createdAt));
      await this.deps.executor.cleanup(row);
    } catch (error) {
      this.deps.log.warn('abandon cleanup failed', { jobId: this.jobId, error: errorMessage(error) });
    }
  }

  private async prepareAndSpawn(reprepare: boolean): Promise<boolean> {
    const row = this.mustRow();
    if (this.cancelRequested()) return this.endBeforeSpawn('CANCELLED', 'cancelled before start');
    if (reprepare) await this.reapQuietly(row);   // D65: a nax spawned just before the crash may have registered pids
    // A halt (abandon, daemon stop) must end a prepare that is still waiting for its first token at once: the broker's
    // wait polls this probe, and `prepareAndSpawn` discards a halted prepare's outcome below without a transition.
    const prepared = await this.deps.executor.prepare(row, { isCancelled: () => this.cancelRequested() || this.halted });
    if (this.halted) return false;
    if (!prepared.ok) return prepared.cancelled ? this.endBeforeSpawn('CANCELLED', 'cancelled before start') : this.endBeforeSpawn('FAILED', prepared.reason);
    if (this.cancelRequested()) return this.endBeforeSpawn('CANCELLED', 'cancelled before start');
    let handle;
    try {
      handle = await this.deps.executor.spawn(row, this.spawnOptions());
    } catch (error) {
      // A spawn whose wait was ended by a halt is not a failure. A halted run records nothing (D40, D67: halted is
      // read first, the journal may be closed); the next daemon prepares the ASSIGNED row again.
      if (this.halted && errorMessage(error) === CANCELLED_REASON) return false;
      // With a cancel pending the job was cancelled, whatever the error says: the server may refuse a cancelled
      // job's variables before this runner has handled the cancel command of the same answer.
      if (!this.halted && this.cancelRequested()) return this.endBeforeSpawn('CANCELLED', 'cancelled before start');
      return this.endBeforeSpawn('FAILED', `spawn failed: ${errorMessage(error)}`);
    }
    this.events.transition('RUNNING', undefined, { pid: handle.pid, pgid: handle.pgid, branch: prepared.branch });
    return true;
  }

  private spawnOptions(): SpawnOptions {
    return {
      isCancelled: () => this.spawnStopped(),
      onNotice: (message) => { if (!this.halted) this.events.lifecycle('warn', message); },
    };
  }

  /** Halted first: after a daemon crash the journal is closed and `cancelRequested` would throw (D40, D67). */
  private spawnStopped(): boolean {
    return this.halted || this.cancelRequested();
  }

  private async endBeforeSpawn(to: 'FAILED' | 'CANCELLED', reason: string): Promise<false> {
    this.events.transition(to, reason);
    await this.cleanup();
    return false;
  }

  /** S3 §3, §5, D481: the edit fetch and the checkout happen while ASSIGNED; nothing here spawns nax or uploads a bundle. */
  private async runConfig(from: RunStart, command: ConfigJobKind): Promise<void> {
    if (from === 'watch' || from === 'finish') {
      await this.failSafe(new Error('a config job cannot be resumed'));   // D485: READOPT rejects these before a run exists
      return;
    }
    if (this.cancelRequested()) {
      await this.endBeforeSpawn('CANCELLED', 'cancelled before start');
      return;
    }
    const fetched = await fetchConfigEdit({
      source: this.deps.configEdits, jobId: this.jobId, leaseEpoch: this.leaseEpoch, command, sleep: this.deps.sleep, isHalted: () => this.halted, log: this.deps.log,
    });
    if (this.halted) return;
    if (fetched.kind === 'stale') {
      this.deps.log.warn('config edit fetch fenced (stale lease); waiting for ABANDON', { jobId: this.jobId, leaseEpoch: this.leaseEpoch });
      return;
    }
    if (fetched.kind === 'failed') {
      await this.endBeforeSpawn('FAILED', fetched.reason);
      return;
    }
    // Halted first: after a daemon crash the journal is closed and `cancelRequested` would throw (D40, D67).
    const stopped = (): boolean => this.halted || this.cancelRequested();
    const prepared = await this.deps.executor.prepareConfigJob(this.mustRow(), { isCancelled: stopped });
    if (this.halted) return;
    if (!prepared.ok) {
      await (prepared.cancelled ? this.endBeforeSpawn('CANCELLED', 'cancelled before start') : this.endBeforeSpawn('FAILED', prepared.reason));
      return;
    }
    if (this.cancelRequested()) {
      await this.endBeforeSpawn('CANCELLED', 'cancelled before start');
      return;
    }
    this.events.transition('RUNNING', undefined, { pid: null, pgid: null, branch: null });
    this.registerLogs();
    // Read the clock before the heartbeat starts: a test clock moves on every sleep.
    const deadlineMs = this.deps.now().getTime() + (this.deps.tuning.configJobTimeoutMs ?? CONFIG_JOB_TIMEOUT_MS);
    const stopHeartbeat = startHeartbeat({
      everyMs: this.deps.tuning.configHeartbeatMs ?? CONFIG_HEARTBEAT_MS, sleep: this.deps.sleep, now: this.deps.now,
      emit: (heartbeatAt) => { if (!this.halted) this.events.snapshot({ heartbeatAt }); },
    });
    let run: ConfigJobRun;
    try {
      run = await this.deps.executor.runConfigJob(this.mustRow(), {
        payload: fetched.payload,
        deadlineMs,
        isStopped: stopped,
        onProcess: (proc) => { this.deps.journal.updateJob(this.jobId, this.leaseEpoch, { pid: proc?.pid ?? null, pgid: proc?.pgid ?? null }); },
        step: (message) => { this.events.lifecycle('info', message); },
      });
    } finally {
      stopHeartbeat();
    }
    if (this.halted) return;
    await this.finishConfig(run);
  }

  /** S3 §3, D471, D476, D488, D489: result snapshot, then UPLOADING with no bundle, then the terminal state. */
  private async finishConfig(run: ConfigJobRun): Promise<void> {
    await this.awaitLogs(this.deps.logs.drain(this.jobId, this.leaseEpoch, this.deps.tuning.logDrainTimeoutMs));
    if (this.halted) return;
    if (run.kind === 'stopped') {
      this.events.transition('CANCELLED', 'cancelled');
      await this.cleanup();
      return;
    }
    if (run.kind === 'failed') {
      this.events.transition('UPLOADING');
      this.events.transition('FAILED', run.reason);
      await this.cleanup();
      return;
    }
    const result = fitConfigResult(run.result);
    this.events.snapshot({
      configResult: result,
      ...(run.resultBranch ? { resultBranch: run.resultBranch } : {}),
      ...(run.resultSha ? { resultSha: run.resultSha } : {}),
      ...(run.resultPrUrl ? { resultPrUrl: run.resultPrUrl } : {}),
    });
    this.events.transition('UPLOADING');
    this.events.transition(CONFIG_COMPLETED_OUTCOMES.includes(result.outcome) ? 'COMPLETED' : 'FAILED', result.outcome);
    await this.cleanup();
  }

  private async tick(watcher: JobWatcher, final: boolean): Promise<void> {
    try {
      await watcher.tick(final);
    } catch (error) {
      this.tickErrors += 1;
      if (this.tickErrors % TICK_WARN_EVERY === 1) this.events.lifecycle('warn', `watcher error: ${errorMessage(error)}`);
    }
    this.deps.logs.wake(this.jobId, this.leaseEpoch);
  }

  private escalateKill(row: JobRow): void {
    if (this.cancelSentAtMs === null || this.sigkilled || row.pgid === null) return;
    if (this.deps.now().getTime() - this.cancelSentAtMs < this.deps.tuning.killGraceMs) return;
    this.sigkilled = true;
    this.events.lifecycle('warn', 'process ignored SIGTERM; sending SIGKILL');
    this.deps.executor.kill(row.pgid, 'SIGKILL');
  }

  /** A FIX read error means no posted review; REVIEW deliberately retains its failSafe path. */
  private async readReviewPosted(row: JobRow): Promise<boolean> {
    try {
      return await this.deps.executor.readReviewPosted(row);
    } catch (error) {
      if (row.command !== 'FIX') throw error;
      return false;
    }
  }

  private async chainFixStep(row: JobRow, spawnedHere: boolean): Promise<boolean> {
    if (!spawnedHere || row.command !== 'FIX' || this.fixChainAttempted || this.halted || this.cancelRequested()) return false;
    if (await this.deps.executor.hasFixStep(row)) return false;
    if (!(await this.readReviewPosted(row))) return false;
    const spentUsd = await this.deps.executor.readPlanCost(row);
    if (fixBudgetRemainder(row.assign.maxCostUsd, spentUsd) === null) return false;
    // File reads yield: cancellation or a halt during them must still prevent a new spawn.
    if (this.halted || this.cancelRequested()) return false;
    this.fixChainAttempted = true;
    let handle;
    try {
      handle = await this.deps.executor.spawnFixStep(row, this.spawnOptions());
    } catch (error) {
      // Keep the review bundle and let judge decide the outcome; never retry or enter failSafe.
      this.fixSpawnFailure = errorMessage(error);
      return false;
    }
    this.watchNext(handle);
    return true;
  }

  /** Missions §4 steps 4-6: the process that ended was a PHASE's agent, and its gates are the next one to watch. */
  private async chainGateStep(row: JobRow): Promise<boolean> {
    if (this.halted) return false;
    const handle = await this.gates.next(row, {
      executor: this.deps.executor, isStopped: () => this.spawnStopped(), isHalted: () => this.halted,
      spawnOptions: this.spawnOptions(), warn: (message) => { if (!this.halted) this.events.lifecycle('warn', message); },
      nowMs: () => this.deps.now().getTime(),
    });
    if (handle === null) return false;
    this.watchNext(handle);
    return true;
  }

  /** A job's next process: journalled first, then told of a cancel that landed while it was starting. */
  private watchNext(handle: SpawnHandle): void {
    // Ownership must be durable BEFORE observing a halt/cancel that landed during spawn.
    this.deps.journal.updateJob(this.jobId, this.leaseEpoch, { pid: handle.pid, pgid: handle.pgid });
    this.cancelSentAtMs = null;
    this.sigkilled = false;
    if (!this.halted && this.cancelRequested()) this.sendTerm(this.mustRow());
  }

  private endExpiredGates(row: JobRow): void {
    if (!this.gates.expired(this.deps.now().getTime(), this.deps.tuning.gateTimeoutMs ?? GATE_TIMEOUT_MS)) return;
    this.events.lifecycle('warn', 'gates timed out');
    this.sendTerm(row);
  }

  private async watchUntilExit(): Promise<void> {
    const start = this.mustRow();
    // BUG-2: a RUNNING row with pid === null is corrupt (journal patch missing or DB race); fall through to
    // finish() would upload a partial bundle and call it FAILED with 'no status.json' — honest, but reachable on
    // a tampered journal. failSafe records a 'runner error: pid missing on RUNNING row' and ends locally.
    if (start.state === 'RUNNING' && start.pid === null) {
      await this.failSafe(new Error('pid missing on RUNNING row'));
      return;
    }
    const watcher = this.deps.executor.createWatcher(start, this.events, {
      onRunIds: (ids) => { this.deps.journal.updateJob(this.jobId, this.leaseEpoch, { naxRunId: ids.naxRunId, logPath: ids.logPath }); },
    });
    if (start.cancelRequestedAt !== null && start.state === 'RUNNING' && this.spawnedHere) this.sendTerm(start);
    await this.gates.adopt(this.deps.executor, start);
    for (;;) {
      await this.tick(watcher, false);
      if (this.halted) return;
      const row = this.mustRow();
      const alive = row.pid !== null && this.deps.executor.isAlive(row.pid);
      const own = this.spawnedHere || this.gates.spawned;
      const identity = alive && !own ? await this.deps.executor.processIdentity(row) : 'ours';
      // A halt (abandon, daemon stop) that lands while the probe is in flight must win: the stop contract says a
      // halted run signals nothing, so it is re-read before the journal and before any SIGTERM/SIGKILL.
      if (this.halted) return;
      if (!alive || identity === 'other') {
        const chained = await this.chainFixStep(row, this.spawnedHere) || await this.chainGateStep(row);
        if (this.halted) return;
        if (chained) continue;
        break;
      }
      if (this.spawnedHere || identity === 'ours') {
        if (!this.spawnedHere && this.cancelRequested()) this.sendTerm(row);
        this.endExpiredGates(row);
        this.escalateKill(row);
      }
      await this.deps.sleep(this.deps.tuning.statusPollMs);
      if (this.halted) return;
    }
    await this.tick(watcher, true);
    await this.reapQuietly(this.mustRow());
  }

  private async judge(row: JobRow, fixSpawnFailure: string | undefined): Promise<{ verdict: Verdict; snapshot: SnapshotEventPayload; workflow: WorkflowView | undefined }> {
    const cancelled = row.cancelRequestedAt !== null;
    if (row.command === 'PLAN') {
      const check = await this.deps.executor.readPlan(row);
      const costSpentUsd = await this.deps.executor.readPlanCost(row);
      return { verdict: planVerdict({ cancelRequested: cancelled, check }), snapshot: costSpentUsd === undefined ? {} : { costSpentUsd }, workflow: undefined };
    }
    // Missions: a PHASE ends as its agent run did; it has no phase result yet.
    if (row.command === 'AGENT' || row.command === 'PHASE') {
      const failure = cancelled ? undefined : this.gates.failure;
      const read = await readAgentResult(row.jobDir);
      if (read.ok) {
        const agentResult = fitAgentResult(read.result);
        const snapshot: SnapshotEventPayload = {
          agentResult,
          ...(agentResult.costUsd !== undefined ? { costSpentUsd: agentResult.costUsd } : {}),
        };
        if (cancelled) return { verdict: { state: 'CANCELLED', reason: null }, snapshot, workflow: undefined };
        if (failure !== undefined) return { verdict: { state: 'FAILED', reason: failure }, snapshot, workflow: undefined };
        if (agentResult.status === 'completed') return { verdict: { state: 'COMPLETED', reason: null }, snapshot, workflow: undefined };
        return { verdict: { state: 'FAILED', reason: `agent ${agentResult.status}` }, snapshot, workflow: undefined };
      }
      return {
        verdict: cancelled
          ? { state: 'CANCELLED', reason: null }
          : { state: 'FAILED', reason: failure ?? `agent result unreadable${read.stderrLine ? `: ${read.stderrLine}` : ''}` },
        snapshot: {}, workflow: undefined,
      };
    }
    if (row.command === 'REVIEW') {
      const costSpentUsd = await this.deps.executor.readPlanCost(row);
      if (cancelled) {
        return { verdict: { state: 'CANCELLED', reason: null }, snapshot: costSpentUsd === undefined ? {} : { costSpentUsd }, workflow: undefined };
      }
      const posted = await this.deps.executor.readReviewPosted(row);
      return {
        verdict: posted ? { state: 'COMPLETED', reason: null } : { state: 'FAILED', reason: 'review not posted' },
        snapshot: costSpentUsd === undefined ? {} : { costSpentUsd }, workflow: undefined,
      };
    }
    if (row.command === 'FIX') {
      if (cancelled) return { verdict: { state: 'CANCELLED', reason: null }, snapshot: {}, workflow: undefined };
      let costSpentUsd: string | undefined;
      try { costSpentUsd = await this.deps.executor.readPlanCost(row); } catch { costSpentUsd = undefined; }
      let posted = false;
      try { posted = await this.deps.executor.readReviewPosted(row); } catch { posted = false; }
      let verdict: Verdict;
      let snapshot: SnapshotEventPayload = costSpentUsd === undefined ? {} : { costSpentUsd };
      if (!posted) verdict = { state: 'FAILED', reason: 'review not posted' };
      else if (fixSpawnFailure !== undefined) verdict = { state: 'FAILED', reason: `fix spawn failed: ${fixSpawnFailure}` };
      else {
        const hasFixStep = await this.deps.executor.hasFixStep(row);
        if (!hasFixStep) {
          const remainder = fixBudgetRemainder(row.assign.maxCostUsd, costSpentUsd);
          verdict = remainder === null
            ? { state: 'FAILED', reason: costSpentUsd === undefined ? 'cost ledger unreadable' : 'budget spent by review' }
            : { state: 'FAILED', reason: 'interrupted before fix' };
        } else {
          let outcome;
          try { outcome = await this.deps.executor.readFixOutcome(row); }
          catch { outcome = { kind: 'none' as const, logPath: null, pushedSha: null, stderrLine: null }; }
          if (outcome.kind === 'pushed' || outcome.kind === 'nothing') {
            verdict = { state: 'COMPLETED', reason: null };
            snapshot = {
              ...snapshot,
              fixOutcome: outcome.kind,
              ...(outcome.pushedSha ? { resultSha: outcome.pushedSha } : {}),
              ...(outcome.fixReady ? { fixReady: outcome.fixReady } : {}),
            };
          } else verdict = { state: 'FAILED', reason: outcome.stderrLine ?? 'fix not pushed' };
        }
      }
      return { verdict, snapshot, workflow: undefined };
    }
    const status = await this.deps.executor.readStatus(row);
    if (row.command === 'RUN' && status?.workflow) {
      let reasons: readonly string[] | undefined;
      try {
        reasons = (await this.deps.executor.readWorkflowResult(row))?.reasons;
      } catch {
        reasons = undefined;
      }
      return {
        verdict: runVerdict({ cancelRequested: cancelled, status, ...(reasons !== undefined ? { workflowReasons: reasons } : {}) }),
        snapshot: status ? mapStatusToSnapshot(status) : {},
        workflow: status.workflow,
      };
    }
    return { verdict: runVerdict({ cancelRequested: cancelled, status }), snapshot: status ? mapStatusToSnapshot(status) : {}, workflow: status?.workflow };
  }

  /**
   * S1b §1.1 (B5), #204: a RUN without published output goes to origin so any runner can access it. D141: a row that already
   * recorded a pushed sha (a resumed finish) is not pushed again. `null` means halted: report nothing.
   */
  private async pushRunProgress(row: JobRow): Promise<{ value: string; result: { branch: string; sha: string } | null } | null> {
    if (row.resultBranch !== null && row.resultSha !== null) return { value: 'pushed', result: { branch: row.resultBranch, sha: row.resultSha } };
    let outcome: ProgressPushOutcome;
    try {
      outcome = await this.deps.executor.pushProgress(row, { isHalted: () => this.halted });
    } catch (error) {
      // The push must never change the verdict: a throw here would reach start()'s failSafe and end FAILED "runner error".
      this.deps.log.warn('progress push threw', { jobId: this.jobId, error: errorMessage(error) });
      return this.halted ? null : { value: 'failed:push error', result: null };
    }
    if (outcome.kind === 'halted' || this.halted) return null;
    if (outcome.kind === 'failed') return { value: wipPushValue(outcome), result: null };
    this.deps.journal.updateJob(this.jobId, this.leaseEpoch, { resultBranch: outcome.branch, resultSha: outcome.sha });
    return { value: wipPushValue(outcome), result: { branch: outcome.branch, sha: outcome.sha } };
  }

  private async finish(): Promise<void> {
    const row = this.mustRow();
    if (isTerminalState(row.state)) {
      await this.cleanup();
      return;
    }
    // S2a §2.4 (R5): the logs drain while the verdict, progress push and PLAN finish run; awaited before UPLOADING.
    const drained = this.deps.logs.drain(this.jobId, this.leaseEpoch, this.deps.tuning.logDrainTimeoutMs);
    const judged = await this.judge(row, this.fixSpawnFailure);
    if (judged.verdict.state === 'FAILED' && (judged.verdict.reason === 'no prd.json produced' || judged.verdict.reason === 'no status.json')) {
      const detail = await readDiagnosticTail(this.deps.executor.logSources(row).stderrPath);
      if (detail) this.events.lifecycle('error', `nax stderr: ${detail}`);
    }
    let verdict = judged.verdict;
    let result = { branch: row.resultBranch, sha: row.resultSha };
    let wipPush: string | undefined;
    if (row.command === 'PLAN' && verdict.state === 'COMPLETED' && row.resultSha === null) {
      // The same probe prepare got: a cancel or halt during the push's first-token wait must not hold the repo mutex
      // for tokenWaitMs. A cancelled push is CANCELLED (the verdict planVerdict itself gives), not FAILED.
      const pushed = await this.deps.executor.finishPlan(row, { isCancelled: () => this.cancelRequested() || this.halted });
      if (pushed.ok) {
        result = { branch: pushed.branch, sha: pushed.sha };
        this.deps.journal.updateJob(this.jobId, this.leaseEpoch, { resultBranch: pushed.branch, resultSha: pushed.sha });
      } else if (pushed.cancelled && this.cancelRequested()) {
        verdict = { state: 'CANCELLED', reason: null };
      } else if (!pushed.cancelled) {
        verdict = { state: 'FAILED', reason: pushed.reason };
      }
    } else if (row.command === 'RUN') {
      const workflow = judged.workflow;
      // US-002: a workflow RUN that was not cancelled branches on the workflow outcome, never on the verdict
      // (a finish-ledger ESCALATED must still push). No workflow block, or a cancelled RUN, keeps today's path.
      if (workflow !== undefined && verdict.state !== 'CANCELLED') {
        if (workflow.outcome === 'ready' || workflow.outcome === 'draft') {
          // nax owns the push and the PR: no progress push, no finish ledger. A resumed finish reuses its row.
          if (row.resultBranch !== null && row.resultSha !== null) {
            result = { branch: row.resultBranch, sha: row.resultSha };
          } else {
            let head: string | null;
            try {
              head = await this.deps.executor.readHead(row);
            } catch {
              head = null;
            }
            if (head !== null) {
              this.deps.journal.updateJob(this.jobId, this.leaseEpoch, { resultBranch: row.branch, resultSha: head });
              result = { branch: row.branch, sha: head };
            } else {
              result = { branch: row.branch, sha: null };
            }
          }
        } else {
          // local-only or no outcome: the finish ledger is not read; the progress push runs exactly as today.
          const progress = await this.pushRunProgress(row);
          if (progress === null) return;   // halted: ABANDON owns the job now
          wipPush = progress.value;
          if (progress.result) result = progress.result;
        }
      } else {
        const ledger = await this.deps.executor.readFinishLedger(row);
        if (ledger) result = { branch: ledger.branch, sha: ledger.headSha };
        // A completed run with finish disabled has no ledger: preserve its commits on origin too (#204).
        if (verdict.state !== 'COMPLETED' || ledger === null) {
          const progress = await this.pushRunProgress(row);
          if (progress === null) return;   // halted: ABANDON owns the job now
          wipPush = progress.value;
          if (progress.result) result = progress.result;
        }
      }
    }
    if (this.halted) return;
    await this.awaitLogs(drained);
    if (this.halted) return;
    // Finding 8 (US-006): the upload cutoff, committed as one journal step with no await between the durable
    // cancellation check and RUNNING -> UPLOADING (see `commitUploadCutoff`).
    verdict = this.commitUploadCutoff(row.command === 'RUN', verdict);
    if (!(await this.waitUntil(() => !this.uploadingPending())) && !this.halted) {
      this.events.lifecycle('warn', 'UPLOADING event not acked in time; uploading anyway');
    }
    if (this.halted) return;
    const outcome = await this.uploadWithConflictRetry(row);
    if (this.halted) return;
    if (outcome.kind === 'stale') {
      this.deps.log.warn('bundle upload fenced (stale lease); waiting for ABANDON', { jobId: this.jobId, leaseEpoch: this.leaseEpoch });
      return;
    }
    if (outcome.kind === 'state-conflict') {
      // D60: the server will not take this job's bundle at this epoch and sends no ABANDON. It owns the job's state; report nothing more.
      this.events.lifecycle('error', `bundle upload refused twice (${outcome.detail}); ending the job locally, the server owns its state`);
      await this.cleanup();
      return;
    }
    const snapshot: SnapshotEventPayload = {
      ...judged.snapshot, ...(result.branch ? { resultBranch: result.branch } : {}), ...(result.sha ? { resultSha: result.sha } : {}),
      ...(wipPush ? { wipPush } : {}),
    };
    if (Object.keys(snapshot).length > 0) this.events.snapshot(snapshot);
    this.events.transition(verdict.state, terminalReason(verdict, outcome));
    await this.cleanup();
  }

  /** Plan D327: a timed-out drain is reported; the bundle fallback (slice 1a) fills the incomplete streams. */
  private async awaitLogs(drained: Promise<DrainResult>): Promise<void> {
    if ((await drained) !== 'timeout') return;
    const seconds = Math.max(1, Math.round(this.deps.tuning.logDrainTimeoutMs / 1000));
    this.events.lifecycle('warn', `log upload did not finish within ${seconds} s; the bundle fills the rest`);
  }

  /**
   * Finding 8 (US-006): the upload cutoff. The durable cancellation stamp is re-read and the RUNNING -> UPLOADING
   * transition written in ONE journal transaction, with no await in between, so an accepted CANCEL lands either
   * before this step or not at all: before it, this run reports CANCELLED for a RUN (the same precedence the verdict
   * itself gives the stamp); after it, `requestCancel` sees an UPLOADING row and refuses. A resumed finish (the row is
   * already UPLOADING) still reads a cancellation persisted before the cutoff. Non-RUN kinds keep their own verdict —
   * CONFIG never reaches here, and its authoritative result keeps its precedence (D489).
   */
  private commitUploadCutoff(cancellationWins: boolean, verdict: Verdict): Verdict {
    let final = verdict;
    this.deps.journal.tx(() => {
      const row = this.row();
      if (row === null) return;
      if (cancellationWins && row.cancelRequestedAt !== null) final = { state: 'CANCELLED', reason: null };
      if (row.state === 'RUNNING') this.events.transition('UPLOADING');
    });
    return final;
  }

  /** D60: true when the journal holds no unacked UPLOADING state event (the server has applied it). */
  private uploadingPending(): boolean {
    return this.deps.journal.pendingEvents(this.jobId, this.leaseEpoch, PENDING_SCAN_LIMIT)
      .some((event) => event.type === 'state' && (event.payload as StateEventPayload).to === 'UPLOADING');
  }

  private hasPendingEvents(): boolean {
    return this.deps.journal.pendingEvents(this.jobId, this.leaseEpoch, 1).length > 0;
  }

  /** Bounded wait on the injected clock. `uploadAckWaitMs <= 0` waits for nothing and reports success. */
  private async waitUntil(done: () => boolean): Promise<boolean> {
    const { uploadAckWaitMs, ackPollMs } = this.deps.tuning;
    if (uploadAckWaitMs <= 0) return true;
    const deadline = this.deps.now().getTime() + uploadAckWaitMs;
    while (!done()) {
      if (this.halted || this.deps.now().getTime() >= deadline) return false;
      await this.deps.sleep(ackPollMs);
    }
    return true;
  }

  /** D60: a 409 that says "wrong job state" may just mean the server has not applied our events yet: retry once after they are acked. */
  private async uploadWithConflictRetry(row: JobRow): Promise<UploadOutcome> {
    const first = await this.uploadBundle(row);
    if (first.kind !== 'state-conflict') return first;
    this.events.lifecycle('warn', `bundle upload refused (${first.detail}); retrying after the next ack`);
    await this.waitUntil(() => !this.hasPendingEvents());
    return this.halted ? first : this.uploadBundle(row);
  }

  private async uploadBundle(row: JobRow): Promise<UploadOutcome> {
    let file: BundleFile;
    try {
      file = await this.deps.executor.collectBundle(row);
    } catch (error) {
      this.deps.log.error('bundle build failed', { jobId: this.jobId, error: errorMessage(error) });
      return { kind: 'failed', detail: `bundle build failed: ${errorMessage(error)}` };
    }
    if (file.skipped && file.skipped.length > 0) {
      this.events.lifecycle('warn', `bundle left out ${file.skipped.length} file(s) whose names have a newline or backslash`, file.skipped.slice(0, 3));
    }
    return this.deps.uploader.upload(row, file, () => this.deps.executor.collectBundle(row));
  }

  private async cleanup(): Promise<void> {
    this.deps.logs.stopJob(this.jobId, this.leaseEpoch);
    const row = this.row();
    if (!row) return;
    try {
      await this.deps.executor.cleanup(row);
    } catch (error) {
      this.deps.log.warn('cleanup failed', { jobId: this.jobId, error: errorMessage(error) });
    }
    this.deps.journal.markDone(this.jobId, this.leaseEpoch);
  }

  /** A runner error must still end the job with a legal transition: RUNNING has no direct way to FAILED. */
  private async failSafe(error: unknown): Promise<void> {
    if (this.halted) return;
    this.deps.log.error('job run failed', { jobId: this.jobId, error: errorMessage(error) });
    try {
      // D65: a nax that is still running must not outlive the job's terminal report (the repo mutex is about to be released).
      const row = this.row();
      if (row) {
        await killIfOurs(this.deps.executor, row, this.deps.log);
        // BUG-4: when the run never spawned (pid is null), a stale `.nax-pids` from a previous attempt at this
        // jobDir would still be inside `since = createdAt`, so reap could SIGKILL someone else's pid. Skip it.
        if (row.pid !== null) await this.reapQuietly(row);
      }
      // Plan D327: no bundle follows a runner error, so whatever nax wrote must reach the server now.
      if (this.events.currentState() === 'RUNNING') {
        await this.awaitLogs(this.deps.logs.drain(this.jobId, this.leaseEpoch, this.deps.tuning.logDrainTimeoutMs));
        if (this.halted) return;
        this.events.transition('UPLOADING');
      }
      // The reason is read by people on other machines; the log line above keeps the full text.
      this.events.transition('FAILED', `runner error: ${sanitizeDiagnostic(errorMessage(error))}`);
      await this.cleanup();
    } catch (inner) {
      this.deps.log.error('job failure could not be recorded', { jobId: this.jobId, error: errorMessage(inner) });
    }
  }
}
