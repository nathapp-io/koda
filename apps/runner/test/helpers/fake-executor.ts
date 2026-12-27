import type { LeftoverOutcome } from '../../src/executor/phase-job/leftover-processes';
import type { PhaseJobResult } from '@nathapp/fleet-protocol';
import type { PhasePush, PhasePushStops } from '../../src/executor/phase-job/phase-push';
import type { PhaseReport } from '../../src/executor/phase-job/phase-result';
import type { GateExit } from '../../src/executor/phase-job/gates';
import type { GateStepStart } from '../../src/executor/phase-job/gate-step';
import type { BundleFile } from '../../src/bundle/build-bundle';
import type { ConfigJobContext, ConfigJobRun, JobExecutor, JobWatcher, FinishPlanOptions, PlanPushOutcome, PrepareOptions, PrepareOutcome, PushProgressOptions, SpawnHandle, SpawnOptions, WatchOptions } from '../../src/executor/job-executor';
import type { ProgressPushOutcome } from '../../src/executor/progress-push';
import type { JobRow } from '../../src/journal/types';
import type { JobLogSources } from '../../src/logs/types';
import type { FixOutcome } from '../../src/verdict/fix-result';
import type { PlanCheck } from '../../src/verdict/plan-verdict';
import type { StatusView } from '../../src/verdict/status-view';
import type { WorkflowResult } from '../../src/verdict/workflow-result';
import type { WatcherSink } from '../../src/watcher/watcher';

/** A scriptable JobExecutor: every call is recorded as `<name>:<jobId>`; nothing touches disk, git or a process. */
export class FakeExecutor implements JobExecutor {
  readonly calls: string[] = [];
  readonly killed: Array<{ pgid: number; signal: string }> = [];
  readonly watchOptions: WatchOptions[] = [];
  readonly prepareOptions: PrepareOptions[] = [];
  readonly finishPlanOptions: FinishPlanOptions[] = [];
  readonly pushProgressOptions: PushProgressOptions[] = [];
  progressPush: ProgressPushOutcome = { kind: 'pushed', branch: 'feat/x', sha: 'e'.repeat(40) };
  prepareResult: PrepareOutcome = { ok: true, branch: 'feat/x' };
  spawnError: Error | null = null;
  spawnFixStepError: Error | null = null;
  fixHandle: SpawnHandle = { pid: 4343, pgid: 4343 };
  handle: SpawnHandle = { pid: 4242, pgid: 4242 };
  alive = false;
  aliveAfterSpawn = true;
  procMatches = true;
  identityUnknown = false;
  status: StatusView | null = { run: { id: 'run-1', status: 'completed' }, postRun: { finish: { status: 'passed', result: 'opened', url: 'https://example.test/pr/1' } } };
  statusError: Error | null = null;
  plan: PlanCheck = { ok: true, reason: null, branchName: 'feat/x' };
  planCost: string | undefined = '0.0000';
  planPush: PlanPushOutcome = { ok: true, branch: 'feat/x', sha: 'a'.repeat(40) };
  ledger: { branch: string; headSha: string } | null = { branch: 'feat/x', headSha: 'b'.repeat(40) };
  readFinishLedgerCalls = 0;
  /** US-002: scriptable workflow result.json content; null means no result. */
  workflowResult: WorkflowResult | null = null;
  /** US-002: scriptable checkout HEAD; null means git failed. */
  head: string | null = null;
  bundle: BundleFile = { path: '/b.tgz', size: 1, sha256: 'c'.repeat(64) };
  bundleError: Error | null = null;
  resumeError: Error | null = null;
  resumeApprovalsError: Error | null = null;
  /** S2a: paths the job's logs live at; the default points nowhere, so the shipper finds no file. */
  logFiles: JobLogSources = {
    outDir: '/nonexistent/koda-fake/nax-out', feature: 'f',
    stdoutPath: '/nonexistent/koda-fake/nax.stdout', stderrPath: '/nonexistent/koda-fake/nax.stderr', runLog: false,
  };
  ticks = 0;
  onTick: (n: number, final: boolean, sink: WatcherSink) => void = () => undefined;
  onKill: (signal: 'SIGTERM' | 'SIGKILL') => void = () => { this.alive = false; };

  /** What a start tells its caller, at each spawn. */
  notices: readonly string[] = [];

  private note(name: string, job: JobRow): void {
    this.calls.push(`${name}:${job.jobId}`);
  }

  /** The process ends on the n-th watcher tick. */
  dieAfterTicks(n: number): void {
    this.onTick = (tick) => { if (tick >= n) this.alive = false; };
  }

  async prepare(job: JobRow, options: PrepareOptions = {}): Promise<PrepareOutcome> {
    this.note('prepare', job);
    this.prepareOptions.push(options);
    return this.prepareResult;
  }

  async spawn(job: JobRow, options?: SpawnOptions): Promise<SpawnHandle> {
    this.note('spawn', job);
    for (const notice of this.notices) options?.onNotice?.(notice);
    if (this.spawnError) throw this.spawnError;
    this.alive = this.aliveAfterSpawn;
    return this.handle;
  }

  async spawnFixStep(job: JobRow, options?: SpawnOptions): Promise<SpawnHandle> {
    this.note('spawnFixStep', job);
    for (const notice of this.notices) options?.onNotice?.(notice);
    if (this.spawnFixStepError) throw this.spawnFixStepError;
    this.fixStepStarted = true;
    this.alive = this.aliveAfterSpawn;
    return this.fixHandle;
  }

  isAlive(): boolean {
    return this.alive;
  }

  async processIdentity(_job: JobRow): Promise<'ours' | 'other' | 'unknown'> {
    if (this.identityUnknown) return 'unknown';
    if (!this.alive || !this.procMatches) return 'other';
    return 'ours';
  }

  async matchesProcess(_job: JobRow): Promise<boolean> {
    return this.alive && this.procMatches;
  }

  kill(pgid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean {
    this.killed.push({ pgid, signal });
    this.onKill(signal);
    return true;
  }

  async reap(job: JobRow): Promise<void> {
    this.note('reap', job);
  }

  createWatcher(_job: JobRow, sink: WatcherSink, options: WatchOptions): JobWatcher {
    this.watchOptions.push(options);
    return { tick: async (final = false) => { this.ticks += 1; this.onTick(this.ticks, final, sink); } };
  }

  logSources(): JobLogSources {
    return this.logFiles;
  }

  reviewPosted = false;
  reviewPostedError: Error | null = null;

  async readReviewPosted(job: JobRow): Promise<boolean> {
    this.note('readReviewPosted', job);
    if (this.reviewPostedError) throw this.reviewPostedError;
    return this.reviewPosted;
  }

  fixStepStarted = false;

  async hasFixStep(job: JobRow): Promise<boolean> {
    this.note('hasFixStep', job);
    return this.fixStepStarted;
  }

  fixOutcome: FixOutcome = { kind: 'none', logPath: null, pushedSha: null, stderrLine: null };

  async readFixOutcome(job: JobRow): Promise<FixOutcome> {
    this.note('readFixOutcome', job);
    return this.fixOutcome;
  }

  async readStatus(job: JobRow): Promise<StatusView | null> {
    this.note('readStatus', job);
    if (this.statusError) throw this.statusError;
    return this.status;
  }

  async readPlan(job: JobRow): Promise<PlanCheck> {
    this.note('readPlan', job);
    return this.plan;
  }

  async readPlanCost(): Promise<string | undefined> {
    return this.planCost;
  }

  async finishPlan(job: JobRow, options: FinishPlanOptions = {}): Promise<PlanPushOutcome> {
    this.note('finishPlan', job);
    this.finishPlanOptions.push(options);
    return this.planPush;
  }

  async pushProgress(job: JobRow, options: PushProgressOptions = {}): Promise<ProgressPushOutcome> {
    this.note('pushProgress', job);
    this.pushProgressOptions.push(options);
    return this.progressPush;
  }

  async readFinishLedger(job: JobRow): Promise<{ branch: string; headSha: string } | null> {
    this.note('readFinishLedger', job);
    this.readFinishLedgerCalls += 1;
    return this.ledger;
  }

  async readWorkflowResult(job: JobRow): Promise<WorkflowResult | null> {
    this.note('readWorkflowResult', job);
    return this.workflowResult;
  }

  async readHead(job: JobRow): Promise<string | null> {
    this.note('readHead', job);
    return this.head;
  }

  async collectBundle(job: JobRow): Promise<BundleFile> {
    this.note('collectBundle', job);
    if (this.bundleError) throw this.bundleError;
    return this.bundle;
  }

  async cleanup(job: JobRow): Promise<void> {
    this.note('cleanup', job);
  }

  async resumeCredentials(job: JobRow): Promise<void> {
    this.note('resumeCredentials', job);
    if (this.resumeError) throw this.resumeError;
  }

  async releaseCredentials(job: JobRow): Promise<void> {
    this.note('releaseCredentials', job);
  }

  async resumeApprovals(job: JobRow): Promise<void> {
    this.calls.push(`resumeApprovals:${job.jobId}`);
    if (this.resumeApprovalsError) throw this.resumeApprovalsError;
  }

  async releaseApprovals(job: JobRow): Promise<void> {
    this.calls.push(`releaseApprovals:${job.jobId}`);
  }

  leftovers: LeftoverOutcome = { ok: true, ended: 0 };

  readonly leftoverGroups: (number | null)[] = [];

  async endLeftovers(job: JobRow): Promise<LeftoverOutcome> {
    this.note('endLeftovers', job);
    this.leftoverGroups.push(job.pgid);
    return this.leftovers;
  }

  gateStarted = false;
  gateStepStartedAtMs: number | null = null;
  gateStep: GateStepStart = { kind: 'started', handle: { pid: 4444, pgid: 4444 } };
  gateStepError: Error | null = null;
  readonly gateExits: GateExit[] = [];

  async hasGateStep(): Promise<boolean> {
    return this.gateStarted;
  }

  async gateStartedAt(): Promise<number | null> {
    return this.gateStepStartedAtMs;
  }

  async spawnGateStep(job: JobRow): Promise<GateStepStart> {
    this.note('spawnGateStep', job);
    if (this.gateStepError) throw this.gateStepError;
    if (this.gateStep.kind === 'started') {
      this.gateStarted = true;
      this.alive = this.aliveAfterSpawn;
    }
    return this.gateStep;
  }

  async recordGateExit(_job: JobRow, exit: GateExit): Promise<void> {
    this.calls.push(`recordGateExit:${_job.jobId}`);
    this.gateExits.push(exit);
  }

  phaseResult: PhaseJobResult = { outcome: 'green', gates: [{ name: 'test', status: 'passed' }], violations: [], progressed: true, output: 'done', costUsd: '0.2500' };
  phaseReport: PhaseReport | null = null;
  phasePush: PhasePush = { kind: 'pushed', sha: 'f'.repeat(40) };
  onReadPhaseReport: () => void = () => undefined;

  async readPhaseReport(job: JobRow): Promise<PhaseReport> {
    this.note('readPhaseReport', job);
    this.onReadPhaseReport();
    return this.phaseReport ?? { kind: 'judged', unavailable: null, result: this.phaseResult };
  }

  /** Pushes that were sent: a cancelled job sends none, and hears `phasePush` only when the remote already holds it. */
  pushed = 0;
  remoteHolds = false;

  async pushPhase(job: JobRow, stops: PhasePushStops = {}): Promise<PhasePush> {
    this.note('pushPhase', job);
    if (stops.isCancelled?.() === true) return this.remoteHolds ? this.phasePush : { kind: 'cancelled' };
    this.pushed += 1;
    return this.phasePush;
  }

  configPrepare: PrepareOutcome = { ok: true, branch: null };
  configRun: ConfigJobRun = {
    kind: 'result', result: { outcome: 'ok', files: ['.nax/rules/a.md', 'CLAUDE.md'] },
    resultBranch: 'nax-config/j1', resultSha: 'd'.repeat(40), resultPrUrl: 'https://example.test/pr/9',
  };
  readonly configContexts: ConfigJobContext[] = [];
  onConfigRun: (ctx: ConfigJobContext) => Promise<void> = async () => undefined;

  async prepareConfigJob(job: JobRow, options: PrepareOptions = {}): Promise<PrepareOutcome> {
    this.note('prepareConfigJob', job);
    this.prepareOptions.push(options);
    return this.configPrepare;
  }

  async runConfigJob(job: JobRow, ctx: ConfigJobContext): Promise<ConfigJobRun> {
    this.note('runConfigJob', job);
    this.configContexts.push(ctx);
    await this.onConfigRun(ctx);
    return this.configRun;
  }
}
