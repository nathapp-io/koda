import type { ConfigEditPayload, ConfigJobResult } from '@nathapp/fleet-protocol';
import type { BundleFile } from '../bundle/build-bundle';
import type { JobLogSources } from '../logs/types';
import type { JobRow } from '../journal/types';
import type { FixOutcome } from '../verdict/fix-result';
import type { PlanCheck } from '../verdict/plan-verdict';
import type { GateStepStart } from './phase-job/gate-step';
import type { GateExit } from './phase-job/gates';
import type { LeftoverOutcome } from './phase-job/leftover-processes';
import type { PhasePush, PhasePushStops } from './phase-job/phase-push';
import type { PhaseReport } from './phase-job/phase-result';
import type { StatusView } from '../verdict/status-view';
import type { WorkflowResult } from '../verdict/workflow-result';
import type { WatcherSink } from '../watcher/watcher';
import type { ProgressPushOutcome } from './progress-push';

export type PrepareOutcome = { ok: true; branch: string | null } | { ok: false; reason: string; cancelled?: true };

/** D66: polled between prepare steps; true ends prepare at that boundary with `cancelled: true`. */
export interface PrepareOptions {
  readonly isCancelled?: () => boolean;
}

/** Polled while a start waits for the job's variables; true ends the wait with `cancelled` (the run feeds cancel and halt). */
export interface SpawnOptions {
  readonly isCancelled?: () => boolean;
  /** Told what a person should know about a start that goes on, such as variables that were held back. */
  readonly onNotice?: (message: string) => void;
}

/** Polled while the PLAN push waits for its first token; true ends the wait at once (the run feeds cancel and halt). */
export interface FinishPlanOptions {
  readonly isCancelled?: () => boolean;
}

/** S1b §1.1: polled while the progress push waits for a token or a retry; true (an ABANDON) stops it. Never a cancel. */
export interface PushProgressOptions {
  readonly isHalted?: () => boolean;
}

export interface SpawnHandle {
  readonly pid: number;
  readonly pgid: number;
  /** The exit code, for the daemon that started the process; only the gate step reads it. */
  readonly exited?: Promise<number>;
}

export interface WatchOptions {
  readonly onRunIds?: (ids: { naxRunId: string; logPath: string | null }) => void;
}

export interface JobWatcher {
  tick(final?: boolean): Promise<void>;
}

export type PlanPushOutcome = { ok: true; branch: string; sha: string } | { ok: false; reason: string; cancelled?: true };

/** S3 §5: what a JobRun hands the config executor. `deadlineMs` is on the executor's `nowMs` clock. */
export interface ConfigJobContext {
  readonly payload: ConfigEditPayload;
  readonly deadlineMs: number;
  /** A cancel was requested or the run was halted. */
  readonly isStopped: () => boolean;
  /** D484: the running subprocess (journaled for cancel and READOPT), or null between subprocesses. */
  readonly onProcess: (proc: { pid: number; pgid: number } | null) => void;
  /** One line per step, sent as a lifecycle event. */
  readonly step: (message: string) => void;
}

/** D482: a config outcome, or a runner error (`failed`), or a run the executor stopped (cancel / halt). */
export type ConfigJobRun =
  | { kind: 'result'; result: ConfigJobResult; resultBranch?: string; resultSha?: string; resultPrUrl?: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'stopped' };

/**
 * Slice 3 design §1 `executor/`. 3a ships HostExecutor only; a container or VM executor implements the same seam
 * (S1 spec §5.5). Nothing here talks to the server: results are journal events written by the caller.
 */
export interface JobExecutor {
  prepare(job: JobRow, options?: PrepareOptions): Promise<PrepareOutcome>;
  spawn(job: JobRow, options?: SpawnOptions): Promise<SpawnHandle>;
  /** US-009: starts FIX's second nax process with its own output files and current brokered token. */
  spawnFixStep(job: JobRow, options?: SpawnOptions): Promise<SpawnHandle>;
  /** Missions §4 step 4: ends what the job left in its process group or working inside the clone. */
  endLeftovers(job: JobRow): Promise<LeftoverOutcome>;
  /** True when the gate step was started: its stdout file exists. */
  hasGateStep(job: JobRow): Promise<boolean>;
  gateStartedAt(job: JobRow): Promise<number | null>;
  /** Commits what the agent left, judges the protected paths, and starts `nax gates run` unless one was changed. */
  spawnGateStep(job: JobRow, options?: SpawnOptions): Promise<GateStepStart>;
  /** How the gate process ended, kept for the phase result; the first record stays. */
  recordGateExit(job: JobRow, exit: GateExit): Promise<void>;
  /** Missions: the result of a phase whose agent completed, from the job folder and the runner's mirror. */
  readPhaseReport(job: JobRow): Promise<PhaseReport>;
  /** Missions §4 step 7: asks for the token that can push, pushes the judged commit, and drops the token. */
  pushPhase(job: JobRow, stops?: PhasePushStops): Promise<PhasePush>;
  isAlive(pid: number): boolean;
  processIdentity(job: JobRow): Promise<'ours' | 'other' | 'unknown'>;
  matchesProcess(job: JobRow): Promise<boolean>;
  /** True when the signal reached the group (mirrors `signalGroup`'s contract). */
  kill(pgid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean;
  reap(job: JobRow, since: Date): Promise<void>;
  createWatcher(job: JobRow, sink: WatcherSink, options: WatchOptions): JobWatcher;
  /** S2a §2.4, plan D321: where this job's nax writes its run log, stdout and stderr (no I/O). */
  logSources(job: JobRow): JobLogSources;
  readStatus(job: JobRow): Promise<StatusView | null>;
  readReviewPosted(job: JobRow): Promise<boolean>;
  /** US-009: true when the FIX's second-step stdout marker exists. */
  hasFixStep(job: JobRow): Promise<boolean>;
  /** US-011: reads the second nax process outcome and its PR-specific state files. */
  readFixOutcome(job: JobRow): Promise<FixOutcome>;
  readPlan(job: JobRow): Promise<PlanCheck>;
  /** #203: absolute spend from this PLAN attempt's cost ledgers, in snapshot decimal format. */
  readPlanCost(job: JobRow): Promise<string | undefined>;
  finishPlan(job: JobRow, options?: FinishPlanOptions): Promise<PlanPushOutcome>;
  /** S1b §1.1 (B5): after an unfinished RUN, commit the PRD and fast-forward the feature branch on origin. */
  pushProgress(job: JobRow, options?: PushProgressOptions): Promise<ProgressPushOutcome>;
  readFinishLedger(job: JobRow): Promise<{ branch: string; headSha: string } | null>;
  /** US-002: newest workflow result.json at or after the job's createdAt, null on any filesystem error. */
  readWorkflowResult(job: JobRow): Promise<WorkflowResult | null>;
  /** US-002: the checkout's HEAD sha, null when git fails. */
  readHead(job: JobRow): Promise<string | null>;
  collectBundle(job: JobRow): Promise<BundleFile>;
  cleanup(job: JobRow): Promise<void>;
  /** D90: after a daemon restart, re-open this job's credential socket (a readopted nax may still push). */
  resumeCredentials(job: JobRow): Promise<void>;
  /** D90: close this epoch's credential socket and forget its token; other epochs of the job are untouched. */
  releaseCredentials(job: JobRow): Promise<void>;
  /** Plan D273: READOPT `watch` re-binds the job's approval receiver (no-op for raw jobs). */
  resumeApprovals(job: JobRow): Promise<void>;
  /** Plan D285: an abandoned epoch closes its own receiver even when a live higher epoch keeps the profile. */
  releaseApprovals(job: JobRow): Promise<void>;
  /** S3 D480, D481: credentials, the shared clone, a detached checkout of origin/<defaultBranch>. No profile, no job check. */
  prepareConfigJob(job: JobRow, options?: PrepareOptions): Promise<PrepareOutcome>;
  /** S3 §5 steps 2-8 on the prepared clone. Never throws. */
  runConfigJob(job: JobRow, ctx: ConfigJobContext): Promise<ConfigJobRun>;
}
