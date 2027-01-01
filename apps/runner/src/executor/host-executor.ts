import { chmod, copyFile, mkdir, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { isConfigKind, type MaskedVariable, type RunnerCapabilities } from '@nathapp/fleet-protocol';
import type { ApprovalRelay } from '../approvals/approval-relay';
import { NO_JOB_CHECK, requiresSandbox, type JobCheck } from '../capabilities/job-check';
import { RULES_NOT_APPLIED, type JobRulesCheck, type RequiredRules } from '../capabilities/job-rules-check';
import { writeGuardOf, writesBesideClone, type WriteGuard } from '../capabilities/write-overlap';
import { buildBundle, type BundleFile } from '../bundle/build-bundle';
import type { RunnerConfig } from '../config/runner-config';
import { CANCELLED_REASON, type CredentialProvider } from '../credentials/broker';
import { LEGACY_TOKEN_FILE } from '../credentials/forge-token-files';
import { jobVariableNameProblem } from '../credentials/job-variable-names';
import { sanitizeDiagnostic } from '../diagnostics';
import { errorMessage } from '../errors';
import type { JobRow } from '../journal/types';
import type { JobLogSources } from '../logs/types';
import type { Logger } from '../logger';
import { assertInside, featureDirFor, repoDirFor } from '../paths/safe-segment';
import { checkPlanPrd, type PlanCheck } from '../verdict/plan-verdict';
import { scanLines } from '../verdict/scan-lines';
import { readPlanCost } from '../verdict/plan-cost';
import { fixBudgetRemainder } from '../verdict/fix-budget';
import type { StatusView } from '../verdict/status-view';
import { findWorkflowResult, type WorkflowResult } from '../verdict/workflow-result';
import { Watcher, type WatcherSink } from '../watcher/watcher';
import { readStatusFile } from '../watcher/status-snapshot';
import { reviewPosted } from '../verdict/review-posted';
import { readFixResult, readFixState, type FixOutcome } from '../verdict/fix-result';
import { hostsOf, planMasks, writeMasks, type MaskOverlay } from './masked-variables';
import { prepareConfigCheckout } from './config-job/checkout';
import { configBranchName } from './config-job/commit-push';
import { runConfigJob } from './config-job/config-job';
import { GATE_STEP_FILES, gateStartedAt, hasGateStep, recordGateExit, startGateStep, type GateStepStart } from './phase-job/gate-step';
import { isGateCommand, type GateExit } from './phase-job/gates';
import { PhaseStepError } from './phase-job/phase-step-error';
import { PUSH_ATTEMPTED_FILE, pushJudgedPhase, type JudgedCommits, type PhasePush, type PhasePushStops } from './phase-job/phase-push';
import { readPhaseReport, type PhaseReport } from './phase-job/phase-result';
import { endLeftovers, type LeftoverOutcome } from './phase-job/leftover-processes';
import { AGENT_TASK_FILE, removeAgentTask, writeAgentTask } from './agent-job/agent-task-file';
import { REVIEW_AGENT, removeInstructionFiles, reviewRuleOverride, writeReviewAgent } from './agent-job/review-agent';
import { prepareCheckout } from './checkout';
import { reasonFromError, type Git } from './git';
import { handoffRunIds, restoreHandoffRecord } from './handoff-restore';
import type { ConfigJobContext, ConfigJobRun, JobExecutor, JobWatcher, FinishPlanOptions, PlanPushOutcome, PrepareOptions, PrepareOutcome, PushProgressOptions, SpawnHandle, SpawnOptions, WatchOptions } from './job-executor';
import { withJobMarker } from './job-marker';
import { deleteJobProfile, jobProfileName, projectNameFor, readProfileAllowWrite, readProfileDenyRead, writeJobProfile, removeMasksFromJobProfile } from './job-profile';
import { composeNaxEnv } from './nax-env';
import { buildFixArgv, buildNaxArgv, isProcessAlive, signalGroup, spawnNax, type SpawnNaxOptions } from './nax-process';
import { PS_PROCESS_INFO, reapNaxPids, type ProcessInfo } from './pid-registry';
import { writePhaseAgent } from './phase-job/phase-agent';
import { phaseCloneDir, phaseTrashDir, removePhaseClone } from './phase-job/phase-clone';
import { phaseMirrorDir } from './phase-job/phase-mirror';
import { readRemoteSettings, type RemoteSettings } from './phase-job/phase-remote';
import { preparePhaseWork } from './phase-job/phase-start';
import { PHASE_STATE_FILE, readPhaseState } from './phase-job/phase-state';
import { commitAndPushPlan, stashPlanOutputs } from './plan-commit';
import { repoProfilesRefusal } from './profile-guard';
import { releaseProviderSocket, serveProviderSocket } from './provider-socket';
import { materializeRuleOverride } from './rule-override';
import { stashWorkflowOutputs } from './workflow-stash';
import { pushProgress, type ProgressPushOutcome } from './progress-push';
import { REVIEW_DECISIONS_FILE, writeReviewDecisions } from './review-decisions-file';
import { REVIEW_RULINGS_FILE, writeReviewRulings } from './review-rulings-file';
import { cleanWorkspace, ensureClone } from './workspace';

export const FORGE_TOKEN_MIN_REMAINING_MS = 3_000_000;

export interface HostExecutorDeps {
  readonly config: Pick<RunnerConfig, 'workspaceRoot' | 'naxCommand' | 'naxHome'>;
  /** The nax command as configured, which a job log shows; unset shows `config.naxCommand`. */
  readonly shownNaxCommand?: readonly string[];
  readonly git: Git;
  readonly log: Logger;
  readonly nowMs: () => number;
  /** D77: the PLAN push back-off; tests inject a no-op. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Design §3.1: per-job git credentials (the broker; a stub in `file://` specs). */
  readonly credentials: CredentialProvider;
  /** Spec §4.1: the approval relay; a `type` import — a value import would make an executor -> approvals -> supervisor cycle. */
  readonly approvals: Pick<ApprovalRelay, 'open' | 'close' | 'resume'>;
  /** The runner's files no sandboxed command of a job may read, listed afresh at each call. */
  readonly privatePaths: () => Promise<readonly string[]>;
  /** D104: nax mode only. Absent: no post-checkout check (static capabilities, unit specs). */
  readonly jobCheck?: JobCheck;
  /** Asked before every nax start of a job; the daemon always sets it. Absent: unit specs. */
  readonly rulesCheck?: JobRulesCheck;
  /** The runner's last capability report, which says whether it can mask. Absent: it cannot. */
  readonly capabilities?: () => RunnerCapabilities | null;
  /** The process lookups for the identity check and the reap; unset reads `ps` (PS_PROCESS_INFO). Unit specs inject fakes. */
  readonly processInfo?: ProcessInfo;
  /** US-006: the nax start; unset runs the module's `spawnNax`. A spec records argv and env without a process. */
  readonly spawnNax?: (argv: readonly string[], options: SpawnNaxOptions) => SpawnHandle;
  /**
   * review-1118 US-001: test-only. This world's clone and fetch admit a local or plain-http origin; production
   * leaves it unset, so `ensureClone` refuses such a URL before any git call and the clone refuses the file transport.
   */
  readonly allowLocalCloneUrls?: boolean;
  /** Where the mirrors of PHASE jobs live, in the runner's home. The daemon sets it; without it no phase runs. */
  readonly phaseMirrorRoot?: string;
  /** The jobs live in the journal, whose phase clones stay. Absent: only the job's own clone is removed. */
  readonly liveJobIds?: () => ReadonlySet<string>;
}

// D53: a new attempt (including a requeue, which is a new lease epoch over the same job dir, D77) starts from none of these.
// US-008: `forge-token` is a token file an older runner left here; no attempt starts with it.
// fleet-agent-job US-008: `agent-task.md` is an AGENT or PHASE job's task; a retry writes its own.
const ATTEMPT_FILES = ['nax-out', 'nax.stdout', 'nax.stderr', 'fix.stdout', 'fix.stderr', 'pre-plan', 'plan-out', 'plan-out.tmp', 'plan-logs', 'plan-logs.tmp', 'bundle.tar.gz', 'bundle.list', 'bundle-manifest.json', 'workflow', LEGACY_TOKEN_FILE, REVIEW_DECISIONS_FILE, REVIEW_RULINGS_FILE, AGENT_TASK_FILE, PHASE_STATE_FILE, PUSH_ATTEMPTED_FILE, ...GATE_STEP_FILES];
interface VariablesForStart {
  readonly variables: Readonly<Record<string, string>>;
  readonly masked: readonly MaskedVariable[];
}
const attemptOf = (job: JobRow): string => `${job.jobId}:${job.leaseEpoch}`;
const NO_VARIABLES: VariablesForStart = { variables: {}, masked: [] };
const CANCELLED = { ok: false, reason: 'cancelled', cancelled: true } as const satisfies PrepareOutcome;
/** The entries held already, as written and in their order, then each of the others once. */
const withPrivatePaths = (held: readonly string[], paths: readonly string[]): string[] => [...held, ...paths.filter((path) => !held.includes(path))];

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

async function moveAside(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    if (code !== 'EXDEV') throw error;
    await copyFile(from, to);
    await rm(from, { force: true });
  }
}

/** Design §2, run on the machine that owns the checkout. Every step is idempotent, so a resumed job may repeat it. */
export class HostExecutor implements JobExecutor {
  /** The commits this daemon judged, by job attempt: what a phase's push is held to. */
  private readonly judged = new Map<string, JudgedCommits>();
  /** By job attempt, read before the agent ran: the gates are host code and can write the user's git config. */
  private readonly remoteSettings = new Map<string, RemoteSettings>();

  constructor(private readonly deps: HostExecutorDeps) {}

  /** Unset means `ps` (PS_PROCESS_INFO); a spec injects its own lookups and never spawns `ps`. */
  private processInfo(): ProcessInfo {
    return this.deps.processInfo ?? PS_PROCESS_INFO;
  }

  private dirs(job: JobRow): { repoDir: string; jobDir: string; outDir: string } {
    const { workspaceRoot } = this.deps.config;
    const jobDir = assertInside(join(workspaceRoot, '.jobs'), job.jobDir);
    // A PHASE has a clone of its own, and never touches the shared one.
    const repoDir = job.command === 'PHASE' ? phaseCloneDir(workspaceRoot, job.jobId) : repoDirFor(workspaceRoot, job.assign.repo.owner, job.assign.repo.name);
    return { repoDir, jobDir, outDir: join(jobDir, 'nax-out') };
  }

  /** A new attempt: no files of an earlier one, and the job's git credentials. */
  private async startAttempt(job: JobRow, cancelled: () => boolean): Promise<{ ok: true; repoDir: string; jobDir: string; outDir: string; helper: string | null } | { ok: false; reason: string; cancelled?: true }> {
    const { repoDir, jobDir, outDir } = this.dirs(job);
    if (cancelled()) return CANCELLED;
    await Promise.all(ATTEMPT_FILES.map((name) => rm(join(jobDir, name), { recursive: true, force: true })));
    await mkdir(jobDir, { recursive: true, mode: 0o700 });
    await chmod(jobDir, 0o700);   // D93: it holds the shims
    await this.deps.credentials.forgeTokens?.removeAttempts(job);
    const acquired = await this.deps.credentials.acquire(job, { wait: true, isCancelled: cancelled });
    if (!acquired.ok) return acquired.cancelled ? CANCELLED : { ok: false, reason: acquired.reason };
    return { ok: true, repoDir, jobDir, outDir, helper: acquired.credentials.helper };
  }

  /** Design §2 steps 1-2, shared by nax jobs and config jobs (D480): the shared clone, cleaned. */
  private async prepareWorkspace(job: JobRow, cancelled: () => boolean): Promise<{ ok: true; repoDir: string; jobDir: string; outDir: string; helper: string | null } | { ok: false; reason: string; cancelled?: true }> {
    const attempt = await this.startAttempt(job, cancelled);
    if (!attempt.ok) return attempt;
    const { repoDir, helper } = attempt;
    const local = { allowLocalCloneUrls: this.deps.allowLocalCloneUrls === true };
    await ensureClone(this.deps.git, { repoDir, cloneUrl: job.assign.repo.cloneUrl, identity: job.assign.gitIdentity, credentialHelper: helper, ...local });
    if (cancelled()) return CANCELLED;
    await cleanWorkspace(this.deps.git, repoDir, helper, local);
    if (cancelled()) return CANCELLED;
    return attempt;
  }

  async prepare(job: JobRow, options: PrepareOptions = {}): Promise<PrepareOutcome> {
    const cancelled = (): boolean => options.isCancelled?.() === true;   // D66: polled at every step boundary
    try {
      const { assign } = job;
      const phase = assign.command === 'PHASE';
      // US-002: a mission review job is the runner's reviewer, not the repository's.
      const reviewAgent = assign.command === 'AGENT' && assign.agent?.name === REVIEW_AGENT;
      const workspace = phase ? await this.startAttempt(job, cancelled) : await this.prepareWorkspace(job, cancelled);
      if (!workspace.ok) return workspace;
      const { repoDir, jobDir, outDir } = workspace;
      const checkout = phase
        ? await this.checkoutPhase(job, jobDir, workspace.helper)
        : await prepareCheckout({ git: this.deps.git, repoDir, assign });
      if (!checkout.ok) return { ok: false, reason: checkout.reason };
      // US-002: nax adds the checkout's instruction files to every session and no setting turns that off.
      if (reviewAgent) await removeInstructionFiles(repoDir);
      // flow-handoff US-007: the record of the chat run the flow took over lives in a git-excluded folder, so it
      // travels with the assignment and is restored into the checkout before nax starts. The restore replaces the
      // whole workflow folder: `clean -ffd` keeps git-ignored files, so earlier jobs' run directories survive there.
      if (assign.command === 'RUN' && assign.handoff !== undefined) {
        await restoreHandoffRecord(repoDir, assign.feature, assign.handoff.record);
      }
      const reserved = await repoProfilesRefusal(repoDir);
      if (reserved !== null) return { ok: false, reason: reserved };
      const verdict = await (this.deps.jobCheck ?? NO_JOB_CHECK).check(job, repoDir, { isCancelled: cancelled });   // D104
      if (cancelled()) return CANCELLED;   // #406: a retried check may have waited across a cancel
      if (!verdict.ok) return { ok: false, reason: verdict.reason };
      if (assign.command === 'PLAN') await this.moveStalePlanFiles(repoDir, jobDir, assign.feature);
      if (cancelled()) return CANCELLED;
      await mkdir(outDir, { recursive: true });
      const relay = assign.bashMode === 'raw' ? undefined
        : { bashMode: assign.bashMode, approvalTimeoutSec: assign.approvalTimeoutSec, endpoint: await this.deps.approvals.open(job) };
      const botCostLimitUsd = assign.command === 'REVIEW' || assign.command === 'FIX' ? Number(assign.maxCostUsd) : undefined;
      // fleet-agent-job US-008: the flow's `model: 'reviewer'` resolves through this profile's agent.modelAliases.
      const modelAliases = assign.command === 'AGENT' ? assign.agent?.modelAliases : undefined;
      // fleet #370 (US-009): the repo's rule override is materialized into the job directory and named in the
      // profile, so every nax command this job runs (run, plan, bot review, bot fix, agents run) gets it.
      // US-002: the review job always replaces the checkout's rules, and gets an override of no rules when the
      // assign has none.
      const override = reviewAgent ? reviewRuleOverride(assign.ruleOverride) : assign.ruleOverride;
      const ruleContext = override === undefined ? undefined : await materializeRuleOverride(jobDir, override);
      // flow-handoff US-007: a handoff RUN publishes the PR under koda's own forge identity. The job profile
      // deep-merges after the repo config, so this key wins whatever the repo's own `workflow.publish` says.
      const publishPr = assign.command === 'RUN' && assign.handoff !== undefined;
      const forceSandbox = requiresSandbox(assign.command);
      const claudeCode = assign.command === 'PHASE' || reviewAgent ? false as const : undefined;
      const privatePaths = await this.deps.privatePaths();
      const denyRead = withPrivatePaths(verdict.denyRead ?? [], privatePaths);
      const written = verdict.allowWrite ?? [];   // judged whole by the rules check below
      const allowWrite = writesBesideClone(written);   // what the profile holds, and nax uses
      await writeJobProfile(this.deps.config.naxHome, job.jobId, outDir, projectNameFor(assign.repo.owner, assign.repo.name), { denyRead, allowWrite, relay, botCostLimitUsd, modelAliases, context: ruleContext, publishPr, claudeCode, sandbox: forceSandbox });
      const unapplied = await this.unappliedRules(job, repoDir, { denyRead: privatePaths, sandbox: forceSandbox, guard: this.writeGuard(privatePaths), written }, cancelled);
      if (cancelled()) return CANCELLED;
      return unapplied === null ? { ok: true, branch: checkout.branch } : { ok: false, reason: unapplied };
    } catch (error) {
      return { ok: false, reason: reasonFromError(error) };
    }
  }

  private async checkoutPhase(job: JobRow, jobDir: string, credentialHelper: string | null): Promise<{ ok: true; branch: string } | { ok: false; reason: string }> {
    const work = await preparePhaseWork({
      git: this.deps.git, assign: job.assign, workspaceRoot: this.deps.config.workspaceRoot, jobDir, mirrorDir: this.mirrorDirOf(job), credentialHelper,
      allowLocalCloneUrls: this.deps.allowLocalCloneUrls === true, liveJobIds: this.deps.liveJobIds?.(),
      warn: (message) => this.deps.log.warn(message, { jobId: job.jobId }),
    });
    if (work.ok) await this.keepRemoteSettings(job);
    return work;
  }

  /** Once per attempt and daemon: a later daemon, whose memory is empty, reads them anew. */
  private async keepRemoteSettings(job: JobRow): Promise<void> {
    if (this.remoteSettings.has(attemptOf(job))) return;
    const settings = await readRemoteSettings({ git: this.deps.git, mirrorDir: this.mirrorDirOf(job), cloneUrl: job.assign.repo.cloneUrl });
    this.remoteSettings.set(attemptOf(job), settings);
  }

  private mirrorDirOf(job: JobRow): string {
    const root = this.deps.phaseMirrorRoot;
    if (root === undefined) throw new Error('phase mirror not configured');
    return phaseMirrorDir(root, job.assign.repo);
  }

  /** The task a PHASE agent starts on, with the merge it has to finish first. */
  private async phaseTask(job: JobRow, jobDir: string): Promise<string> {
    const state = await readPhaseState(jobDir);
    const phase = job.assign.phase;
    if (state === null || phase === undefined) throw new Error('phase state not readable');
    if (!state.mergeConflict) return phase.task;
    return `First merge \`origin/${job.assign.repo.defaultBranch}\` into this branch and resolve the conflicts.\n\n${phase.task}`;
  }

  /** The task text of the two `nax agents run` jobs, or undefined for every other. A PHASE's agent file goes with it. */
  private async agentTaskOf(job: JobRow, jobDir: string): Promise<string | undefined> {
    if (job.command === 'AGENT') {
      // US-002: the runner owns the reviewer, so a repository cannot shadow it with an agent file of its own.
      if (job.assign.agent?.name === REVIEW_AGENT) await writeReviewAgent(this.deps.config.naxHome);
      return job.assign.agent?.task;
    }
    if (job.command !== 'PHASE') return undefined;
    const task = await this.phaseTask(job, jobDir);
    await writePhaseAgent(this.deps.config.naxHome);
    return task;
  }

  async prepareConfigJob(job: JobRow, options: PrepareOptions = {}): Promise<PrepareOutcome> {
    const cancelled = (): boolean => options.isCancelled?.() === true;
    try {
      const workspace = await this.prepareWorkspace(job, cancelled);
      if (!workspace.ok) return workspace;
      const checkout = await prepareConfigCheckout(this.deps.git, workspace.repoDir, job.assign.repo.defaultBranch);
      return checkout.ok ? { ok: true, branch: null } : { ok: false, reason: checkout.reason };
    } catch (error) {
      return { ok: false, reason: reasonFromError(error) };
    }
  }

  runConfigJob(job: JobRow, ctx: ConfigJobContext): Promise<ConfigJobRun> {
    const { repoDir, jobDir } = this.dirs(job);
    const { git, credentials, nowMs, sleep } = this.deps;
    return runConfigJob({ git, naxCommand: this.deps.config.naxCommand, shownNaxCommand: this.deps.shownNaxCommand, naxHome: this.deps.config.naxHome, credentials, nowMs, ...(sleep ? { sleep } : {}) }, job, { repoDir, jobDir }, ctx);
  }

  /**
   * Design §2 step 4: a stale prd.json or prd.rejected.json must not pass the PLAN verdict. D62: `plan/` is gitignored,
   * so `clean -ffd` kept a previous attempt's `plan/*.jsonl`; they would be bundled as this attempt's, so they go too.
   */
  private async moveStalePlanFiles(repoDir: string, jobDir: string, feature: string): Promise<void> {
    const dir = featureDirFor(repoDir, feature);
    await mkdir(join(jobDir, 'pre-plan'), { recursive: true });
    for (const name of ['prd.json', 'prd.rejected.json']) await moveAside(join(dir, name), join(jobDir, 'pre-plan', name));
    const stale = (await readdir(join(dir, 'plan')).catch(() => [] as string[])).filter((name) => name.endsWith('.jsonl'));
    await Promise.all(stale.map((name) => rm(join(dir, 'plan', name), { force: true })));
  }

  async spawn(job: JobRow, spawnOptions: SpawnOptions = {}): Promise<SpawnHandle> {
    const { repoDir, jobDir } = this.dirs(job);
    // Asked before anything is written or started. PLAN, REVIEW and FIX's review step get none.
    const { variables, masked } = job.command === 'RUN' || job.command === 'AGENT' || job.command === 'PHASE' ? await this.jobVariables(job, spawnOptions) : NO_VARIABLES;
    const masks = await this.decideMasks(job, repoDir, masked, spawnOptions);
    // fleet-agent-job US-008: an AGENT or PHASE job's task goes on a 0600 file, never in argv (it is up to 16 KiB and would be
    // visible in the process list). A write that fails rejects the spawn before anything is started or written.
    const task = await this.agentTaskOf(job, jobDir);
    const agentTaskPath = task === undefined ? undefined : await writeAgentTask(jobDir, task);
    const reviewJob = job.command === 'REVIEW' || job.command === 'FIX';
    const decisions = reviewJob ? job.assign.review?.decisions : undefined;
    const decisionsPath = decisions !== undefined && decisions.length > 0 ? await writeReviewDecisions(jobDir, decisions) : undefined;
    const rulings = job.command === 'FIX' ? job.assign.review?.rulings : undefined;
    const rulingsPath = rulings !== undefined && rulings.rulings.length > 0 ? await writeReviewRulings(jobDir, rulings) : undefined;
    const argv = buildNaxArgv(this.deps.config.naxCommand, job.assign, {
      ...(decisionsPath === undefined ? {} : { decisionsPath }),
      ...(rulingsPath === undefined ? {} : { rulingsPath }),
      ...(agentTaskPath === undefined ? {} : { agentTaskPath }),
    });
    const acquired = await this.deps.credentials.acquire(job, { wait: false });
    const binDir = acquired.ok ? acquired.credentials.binDir : null;
    // D88: the shims come first on nax's PATH; no token variable is ever set here. US-002: the marker of the job
    // follows as the last entry, so every process this start leaves behind can be traced back to the job.
    const path = this.naxPath(binDir, job.jobId);
    // US-009: the provider-key socket this job epoch serves, never a key: nax's exec helper reads the key over it.
    const socket = await serveProviderSocket(this.deps.credentials, job, this.deps.log);
    // US-006: a REVIEW overlays the stripped environment AFTER stripping, so a copy the daemon inherited cannot leak in.
    // US-008: a GitHub RUN gets login-only identity only when its credential shims are on PATH.
    const identity = reviewJob ? await this.reviewEnv(job) : await this.runIdentityEnv(job, binDir);
    const env = composeNaxEnv(variables, { NAX_GLOBAL_CONFIG_DIR: this.deps.config.naxHome, PATH: path, ...socket, ...identity });
    const tokenWritten = identity['NAX_FORGE_TOKEN_FILE'] !== undefined;
    const options: SpawnNaxOptions = {
      cwd: repoDir, stdoutPath: join(jobDir, 'nax.stdout'), stderrPath: join(jobDir, 'nax.stderr'), env,
    };
    try {
      if (masks !== null) await this.deliverMasks(job, repoDir, masks, socket, spawnOptions);
      await this.assertRepoProfiles(repoDir);
      return this.startNax(argv, options);
    } catch (error) {
      if (masks !== null) await this.withdrawMasks(job);
      if (tokenWritten) await this.dropForgeToken(job, jobDir);   // no nax started, so nothing else deletes the token file
      throw error;
    }
  }

  async spawnFixStep(job: JobRow, spawnOptions: SpawnOptions = {}): Promise<SpawnHandle> {
    const { repoDir, jobDir, outDir } = this.dirs(job);
    const assign = job.assign;
    const spentUsd = await this.readPlanCost(job);
    const remainder = fixBudgetRemainder(assign.maxCostUsd, spentUsd);
    if (remainder === null) throw new Error('budget spent');
    // The review step's profile holds the job's two lists, which no one resolves again here.
    const held = await readProfileDenyRead(this.deps.config.naxHome, job.jobId);
    const allowWrite = await readProfileAllowWrite(this.deps.config.naxHome, job.jobId);
    if (held === null || allowWrite === null) throw new Error('sandbox rules not readable');
    const privatePaths = await this.deps.privatePaths();
    const denyRead = withPrivatePaths(held, privatePaths);
    // Always asked, whatever the review step was given; before this call writes anything.
    const { variables, masked } = await this.jobVariables(job, spawnOptions);

    const acquired = await this.deps.credentials.acquire(job, { wait: false });
    if (!acquired.ok) throw new Error(acquired.reason);
    const binDir = acquired.credentials.binDir;
    const token = await this.forgeToken(job);
    const login = assign.review?.botLogin;
    if (login === undefined) throw new Error('invalid review');

    const argv = buildFixArgv(this.deps.config.naxCommand, assign);
    // fleet #370 (US-009): the fix step runs with the same rules as the review it follows, so its profile
    // carries the override too.
    const ruleContext = assign.ruleOverride === undefined ? undefined : await materializeRuleOverride(jobDir, assign.ruleOverride);
    await this.assertRepoProfiles(repoDir);
    await writeJobProfile(this.deps.config.naxHome, job.jobId, outDir, projectNameFor(assign.repo.owner, assign.repo.name), { denyRead, allowWrite, botCostLimitUsd: remainder, context: ruleContext, sandbox: true });
    const masks = await this.decideMasks(job, repoDir, masked, spawnOptions);   // of the profile just written
    const path = this.naxPath(binDir, job.jobId);
    const socket = await serveProviderSocket(this.deps.credentials, job, this.deps.log);   // US-009: the same socket as the review step
    try {
      if (masks !== null) await writeMasks(this.deps.config.naxHome, job.jobId, masks, socket);
      const required = { denyRead: privatePaths, sandbox: true, guard: this.writeGuard(privatePaths), ...(masks === null ? {} : { masks: { hosts: hostsOf(masks) } }) };
      const unapplied = await this.unappliedRules(job, repoDir, required, spawnOptions.isCancelled);
      if (masks !== null && spawnOptions.isCancelled?.() === true) throw new Error(CANCELLED_REASON);
      if (unapplied !== null) throw new Error(unapplied);
      const env = composeNaxEnv(variables, {
        NAX_GLOBAL_CONFIG_DIR: this.deps.config.naxHome,
        PATH: path,
        ...socket,
        NAX_FORGE_TOKEN_FILE: await this.writeForgeToken(job, token), NAX_FORGE_LOGIN: login,
      });
      return this.startNax(argv, { cwd: repoDir, stdoutPath: join(jobDir, 'fix.stdout'), stderrPath: join(jobDir, 'fix.stderr'), env });
    } catch (error) {
      if (masks !== null) await this.withdrawMasks(job);
      await this.dropForgeToken(job, jobDir);
      throw error;
    }
  }

  /**
   * The job's variables, asked for afresh on every start: all of them, or the start fails with the reason. They go
   * into the nax environment and nowhere else; the log says only how many there were. The masked ones come as names
   * and hosts.
   */
  private async jobVariables(job: JobRow, { isCancelled }: SpawnOptions): Promise<VariablesForStart> {
    const answer = await this.deps.credentials.jobVariables?.(job, isCancelled, true);
    if (answer === undefined) return NO_VARIABLES;
    if (!answer.ok) throw new Error(answer.reason);
    const names = Object.keys(answer.variables);
    // The cache already refused such a grant; this process sets them, so it checks for itself.
    if (names.some((name) => jobVariableNameProblem(name) !== null)) throw new Error('job variables: invalid answer');
    if (names.length > 0) this.deps.log.info('job variables received', { jobId: job.jobId, count: names.length });
    return { variables: answer.variables, masked: answer.masked ?? [] };
  }

  /** What goes into the job's profile for its masked variables, or null; names held back are told to the caller. */
  private async decideMasks(job: JobRow, repoDir: string, masked: readonly MaskedVariable[], { isCancelled, onNotice }: SpawnOptions): Promise<MaskOverlay | null> {
    const { credentials, rulesCheck, config } = this.deps;
    const capabilities = this.deps.capabilities?.() ?? null;
    const plan = await planMasks({ job, repoDir, naxHome: config.naxHome, masked, capabilities, credentials, rulesCheck, isCancelled });
    if (plan.notice !== null) onNotice?.(plan.notice);
    return plan.overlay;
  }

  /** The masks into the profile, then nax resolves it again: the job's read denies must still be in it. */
  private async deliverMasks(job: JobRow, repoDir: string, masks: MaskOverlay, socket: Readonly<Record<string, string>>, { isCancelled }: SpawnOptions): Promise<void> {
    const denyRead = await readProfileDenyRead(this.deps.config.naxHome, job.jobId);
    if (denyRead === null) throw new Error('sandbox rules not readable');
    await writeMasks(this.deps.config.naxHome, job.jobId, masks, socket);
    const privatePaths = await this.deps.privatePaths();   // the runner's own; `denyRead` holds the repository's too
    const required = { denyRead, sandbox: requiresSandbox(job.command), guard: this.writeGuard(privatePaths), masks: { hosts: hostsOf(masks) } };
    const unapplied = await this.unappliedRules(job, repoDir, required, isCancelled);
    if (isCancelled?.() === true) throw new Error(CANCELLED_REASON);
    if (unapplied !== null) throw new Error(unapplied);
  }

  /** What no job of this runner may write, for every rules check. */
  private writeGuard(privatePaths: readonly string[]): WriteGuard {
    return writeGuardOf(this.deps.config, privatePaths);
  }

  /** After a start that failed; it must not replace the error that failed it, and the profile goes at cleanup anyway. */
  private async withdrawMasks(job: JobRow): Promise<void> {
    try {
      await removeMasksFromJobProfile(this.deps.config.naxHome, job.jobId);
    } catch (error) {
      this.deps.log.warn('masks could not be removed from the job profile', { jobId: job.jobId, error: errorMessage(error) });
    }
  }

  /** Right before a start: the clone may have changed since the last look. */
  private async assertRepoProfiles(repoDir: string): Promise<void> {
    const refusal = await repoProfilesRefusal(repoDir);
    if (refusal !== null) throw new Error(refusal);
  }

  /** Why nax would not run under the job's rules, or null. */
  private async unappliedRules(job: JobRow, repoDir: string, required: RequiredRules, isCancelled?: () => boolean): Promise<string | null> {
    const { rulesCheck } = this.deps;
    if (rulesCheck === undefined) return required.masks === undefined ? null : RULES_NOT_APPLIED;
    const verdict = await rulesCheck.check(job, repoDir, required, { isCancelled });
    if (verdict.ok) return null;
    if (verdict.setting !== undefined) this.deps.log.warn('job may write the runner\'s private files', { jobId: job.jobId, setting: verdict.setting });
    return verdict.reason;
  }

  private startNax(argv: readonly string[], options: SpawnNaxOptions): SpawnHandle {
    return (this.deps.spawnNax ?? spawnNax)(argv, options);
  }

  /**
   * operator-leftovers US-002: the PATH of every nax start. D88's shims come first and the daemon's own entries follow;
   * the marker of the job goes last. Nothing exists at that path, so it changes no command lookup, and every process
   * the start leaves behind inherits it: the watch can tell whose process it is by the marker of the job.
   */
  private naxPath(binDir: string | null, jobId: string): string {
    const inherited = process.env['PATH'] ?? '';
    const withShims = binDir === null ? inherited : `${binDir}${delimiter}${inherited}`;
    return withJobMarker(withShims, this.deps.config.workspaceRoot, jobId);
  }

  /**
   * US-006: a token file must not outlive a start that failed or a job that ended, but its removal must never hide the
   * error that mattered (the spawn failure) or fail a cleanup whose other steps already ran: it warns instead.
   */
  private async dropForgeToken(job: JobRow, jobDir: string): Promise<void> {
    try {
      await Promise.all([
        this.deps.credentials.forgeTokens?.remove(job),
        rm(join(jobDir, LEGACY_TOKEN_FILE), { force: true }),
      ]);
    } catch (error) {
      this.deps.log.warn('review token file could not be removed', { jobId: job.jobId, error: errorMessage(error) });
    }
  }

  private writeForgeToken(job: JobRow, token: string): Promise<string> {
    const files = this.deps.credentials.forgeTokens;
    if (!files) throw new Error('git token: no folder to hand it over in');
    return files.write(job, token);
  }

  /**
   * US-006: the narrow file exception to D88. nax K0 rejects a login without a token file, and a GitHub App token
   * cannot answer "who am I": the job's fresh token goes into a 0600 file in the socket folder, which nax reads and
   * deletes at startup. It is never an environment value or an argv element.
   */
  private async forgeToken(job: JobRow): Promise<string> {
    const getFreshToken = this.deps.credentials.freshToken;
    if (!getFreshToken) throw new Error('git token: none');
    const result = await getFreshToken.call(this.deps.credentials, job, FORGE_TOKEN_MIN_REMAINING_MS);
    if (!result.ok) throw new Error(result.reason);
    return result.token;
  }

  private async reviewEnv(job: JobRow): Promise<Record<string, string>> {
    const token = await this.forgeToken(job);   // before any file write and before any start
    const login = job.assign.review?.botLogin;
    if (login === undefined) throw new Error('invalid review');   // buildNaxArgv already refused such an assign
    return { NAX_FORGE_TOKEN_FILE: await this.writeForgeToken(job, token), NAX_FORGE_LOGIN: login };
  }

  /** A login-only forge identity is safe only when this job's gh shim is on nax's PATH. */
  private async runIdentityEnv(job: JobRow, binDir: string | null): Promise<Record<string, string>> {
    if (job.command !== 'RUN') return {};
    if (binDir === null) {
      this.deps.log.warn('RUN starts without a forge identity', { jobId: job.jobId });
      return {};
    }
    return { NAX_FORGE_IDENTITY: 'login-only', NAX_FORGE_LOGIN: job.assign.gitIdentity.name };
  }

  endLeftovers(job: JobRow): Promise<LeftoverOutcome> {
    return endLeftovers({ repoDir: this.dirs(job).repoDir, pgid: job.pgid, selfPid: process.pid });
  }

  hasGateStep(job: JobRow): Promise<boolean> {
    return hasGateStep(this.dirs(job).jobDir);
  }

  gateStartedAt(job: JobRow): Promise<number | null> {
    return gateStartedAt(this.dirs(job).jobDir);
  }

  recordGateExit(job: JobRow, exit: GateExit): Promise<void> {
    return recordGateExit(this.dirs(job).jobDir, exit);
  }

  /** The gates get the job's environment without its variables; its provider-key socket is closed first. */
  async spawnGateStep(job: JobRow, { isCancelled }: SpawnOptions = {}): Promise<GateStepStart> {
    const { repoDir, jobDir } = this.dirs(job);
    await this.closeProviderKeys(job);
    const acquired = await this.deps.credentials.acquire(job, { wait: false });
    const binDir = acquired.ok ? acquired.credentials.binDir : null;
    const env = composeNaxEnv({}, { NAX_GLOBAL_CONFIG_DIR: this.deps.config.naxHome, PATH: this.naxPath(binDir, job.jobId) });
    await this.keepRemoteSettings(job);   // for a daemon started while the agent ran
    return startGateStep({
      git: this.deps.git, repoDir, jobDir, mirrorDir: this.mirrorDirOf(job), assign: job.assign, naxCommand: this.deps.config.naxCommand, env,
      spawn: (argv, options) => this.startNax(argv, options), nowMs: this.deps.nowMs, isCancelled,
      onJudged: (commits) => { this.judged.set(attemptOf(job), commits); },
    });
  }

  /** The gates are the repository's code, on the host: the agent's provider keys must be out of reach by then. */
  private async closeProviderKeys(job: JobRow): Promise<void> {
    try {
      await this.deps.credentials.releaseProviderKeys?.(job);
    } catch (error) {
      this.deps.log.warn('provider-key socket could not be released', { jobId: job.jobId, error: errorMessage(error) });
      throw new PhaseStepError('provider socket: still open');
    }
  }

  async readPhaseReport(job: JobRow): Promise<PhaseReport> {
    const missionName = job.assign.phase?.missionName ?? '';
    return readPhaseReport({ git: this.deps.git, jobDir: this.dirs(job).jobDir, mirrorDir: this.mirrorDirOf(job), missionName, judged: this.judged.get(attemptOf(job)) });
  }

  async pushPhase(job: JobRow, stops: PhasePushStops = {}): Promise<PhasePush> {
    const { git, credentials, log, sleep } = this.deps;
    return pushJudgedPhase({
      git, credentials, log, job, jobDir: this.dirs(job).jobDir, mirrorDir: this.mirrorDirOf(job),
      allowLocalCloneUrls: this.deps.allowLocalCloneUrls === true, judged: this.judged.get(attemptOf(job)), settings: this.remoteSettings.get(attemptOf(job)), ...stops, ...(sleep ? { sleep } : {}),
    });
  }

  isAlive(pid: number): boolean {
    return isProcessAlive(pid);
  }

  async processIdentity(job: JobRow): Promise<'ours' | 'other' | 'unknown'> {
    if (job.pid === null) return 'unknown';
    let command: string | null;
    try {
      command = await this.processInfo().command(job.pid);
    } catch {
      return 'unknown';
    }
    if (command === null) return 'unknown';
    // Keep the identity rule in one place so READOPT and watch-time checks cannot drift.
    const matches = isConfigKind(job.command)
      ? command.includes(this.dirs(job).repoDir) || command.includes(configBranchName(job.jobId))
      : command.includes(jobProfileName(job.jobId)) || (job.command === 'PHASE' && isGateCommand(command, this.dirs(job).repoDir));
    return matches ? 'ours' : 'other';
  }

  async matchesProcess(job: JobRow): Promise<boolean> {
    return (await this.processIdentity(job)) === 'ours';
  }

  kill(pgid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean {
    return signalGroup(pgid, signal);
  }

  async reap(job: JobRow, since: Date): Promise<void> {
    const info = this.processInfo();
    const killed = await reapNaxPids({ repoDir: this.dirs(job).repoDir, since, startedAt: (pid) => info.start(pid) });
    if (killed.length > 0) this.deps.log.info('reaped registered pids', { jobId: job.jobId, killed });
  }

  createWatcher(job: JobRow, sink: WatcherSink, options: WatchOptions): JobWatcher {
    const { outDir, repoDir } = this.dirs(job);
    return new Watcher(sink, {
      outDir, feature: job.assign.feature, onRunIds: options.onRunIds,
      ...(job.command === 'RUN' ? { repoDir } : {}),   // D146: a PLAN checkout's prd.json is an older plan's
    });
  }

  logSources(job: JobRow): JobLogSources {
    const { jobDir, outDir } = this.dirs(job);
    return {
      outDir, feature: job.assign.feature, stdoutPath: join(jobDir, 'nax.stdout'), stderrPath: join(jobDir, 'nax.stderr'),
      runLog: job.command === 'RUN',   // spec §2.4: PLAN jobs never stream a run log
    };
  }

  async readStatus(job: JobRow): Promise<StatusView | null> {
    return (await readStatusFile(join(this.dirs(job).outDir, 'status.json'))).status;
  }

  async readReviewPosted(job: JobRow): Promise<boolean> {
    return reviewPosted(join(this.dirs(job).jobDir, 'nax.stdout'));
  }

  async readFixOutcome(job: JobRow): Promise<FixOutcome> {
    const { jobDir, outDir } = this.dirs(job);
    const prNumber = job.assign.review?.prNumber;
    const result = prNumber === undefined
      ? { kind: 'none' as const, logPath: null }
      : await readFixResult(join(jobDir, 'fix.stdout'), prNumber);

    let fixState: Awaited<ReturnType<typeof readFixState>> = null;
    if (result.logPath !== null && prNumber !== undefined) {
      const expectedRoot = resolve(outDir, 'bot', `pr-${prNumber}`);
      try {
        const realOutDir = await realpath(outDir);
        const realRoot = await realpath(expectedRoot);
        const expectedRealRoot = resolve(realOutDir, 'bot', `pr-${prNumber}`);
        const realLogDir = await realpath(dirname(resolve(result.logPath)));
        const statePath = join(realLogDir, 'bot-state.json');
        const realStatePath = await realpath(statePath);
        const rootRel = relative(expectedRealRoot, realRoot);
        const logRel = relative(realRoot, realLogDir);
        const stateRel = relative(realRoot, realStatePath);
        const inside = (rel: string): boolean => rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`));
        if (rootRel === '' && inside(logRel) && inside(stateRel)) {
          fixState = await readFixState(join(realLogDir, 'bot.jsonl'));
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ELOOP') throw error;
      }
    }

    let stderrLine: string | null = null;
    const selected: string[] = [];
    // US-006: the scan ends at the first non-blank line, so a long fix.stderr costs only the lines before it.
    await scanLines(join(jobDir, 'fix.stderr'), (line) => {
      const trimmed = line.trim();
      if (trimmed === '') return undefined;
      selected.push(trimmed);
      return 'stop';
    });
    // A control-only line is not a diagnostic, and a later line is never chosen in its place.
    const firstLine = selected[0];
    const sanitized = firstLine === undefined || /^\p{Cc}+$/u.test(firstLine)
      ? '' : sanitizeDiagnostic(firstLine).slice(0, 200);
    stderrLine = sanitized || null;
    return { ...result, pushedSha: fixState?.pushedSha ?? null, fixReady: fixState?.fixReady ?? null, stderrLine };
  }

  async hasFixStep(job: JobRow): Promise<boolean> {
    return exists(join(this.dirs(job).jobDir, 'fix.stdout'));
  }

  /** D61: once the write-once stash exists it is the PRD; the checkout may have been switched back to the ref's stale one. */
  async readPlan(job: JobRow): Promise<PlanCheck> {
    const { repoDir, jobDir } = this.dirs(job);
    const stashed = join(jobDir, 'plan-out', 'prd.json');
    const path = (await exists(stashed)) ? stashed : join(featureDirFor(repoDir, job.assign.feature), 'prd.json');
    return checkPlanPrd(await readFile(path, 'utf8').catch(() => null), job.assign.expectBranch);
  }

  async readPlanCost(job: JobRow): Promise<string | undefined> {
    try {
      return await readPlanCost(this.dirs(job).outDir);
    } catch {
      this.deps.log.warn('PLAN cost ledger unreadable', { jobId: job.jobId });
      return undefined;
    }
  }

  async finishPlan(job: JobRow, options: FinishPlanOptions = {}): Promise<PlanPushOutcome> {
    const { repoDir, jobDir } = this.dirs(job);
    const check = await this.readPlan(job);
    if (!check.ok || check.branchName === null) return { ok: false, reason: check.branchName === null && check.ok ? 'checkout: invalid branchName' : 'plan output missing' };
    const acquired = await this.deps.credentials.acquire(job, { wait: true, isCancelled: () => options.isCancelled?.() === true });
    if (!acquired.ok) return acquired.cancelled ? { ok: false, reason: 'cancelled', cancelled: true } : { ok: false, reason: acquired.reason };
    const refSha = (await this.deps.git.ok(['rev-parse', 'HEAD'], { cwd: repoDir })).trim();
    const result = await commitAndPushPlan({
      git: this.deps.git, repoDir, jobDir, feature: job.assign.feature, jobId: job.jobId,
      branchName: check.branchName, refSha, defaultBranch: job.assign.repo.defaultBranch, identity: job.assign.gitIdentity,
      credentialHelper: acquired.credentials.helper,
      log: this.deps.log,
      ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
    });
    return result.ok ? { ok: true, branch: result.branch, sha: result.sha } : { ok: false, reason: result.reason };
  }

  async pushProgress(job: JobRow, options: PushProgressOptions = {}): Promise<ProgressPushOutcome> {
    const { repoDir } = this.dirs(job);
    if (job.branch === null) return { kind: 'failed', reason: 'no branch' };
    const halted = (): boolean => options.isHalted?.() === true;
    const acquired = await this.deps.credentials.acquire(job, { wait: true, isCancelled: halted });
    if (!acquired.ok) return acquired.cancelled ? { kind: 'halted' } : { kind: 'failed', reason: acquired.reason };
    return pushProgress({
      git: this.deps.git, repoDir, feature: job.assign.feature, jobId: job.jobId, branchName: job.branch,
      identity: job.assign.gitIdentity, credentialHelper: acquired.credentials.helper, isHalted: halted,
      log: this.deps.log,
      ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
    });
  }

  async readFinishLedger(job: JobRow): Promise<{ branch: string; headSha: string } | null> {
    const path = join(this.dirs(job).outDir, 'finish-audit', job.assign.feature, 'last.json');
    try {
      const ledger = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      return typeof ledger['branch'] === 'string' && typeof ledger['headSha'] === 'string' ? { branch: ledger['branch'], headSha: ledger['headSha'] } : null;
    } catch {
      return null;
    }
  }

  async readWorkflowResult(job: JobRow): Promise<WorkflowResult | null> {
    try {
      const { repoDir } = this.dirs(job);
      // flow-handoff US-007: the restored handoff record is the sender's result, never this job's own. The run ids
      // come from the persisted assign, so a daemon restart cannot lose them.
      const found = await findWorkflowResult(featureDirFor(repoDir, job.assign.feature), Date.parse(job.createdAt), handoffRunIds(job.assign));
      return found?.result ?? null;
    } catch {
      return null;
    }
  }

  async readHead(job: JobRow): Promise<string | null> {
    try {
      const { repoDir } = this.dirs(job);
      const sha = (await this.deps.git.ok(['rev-parse', 'HEAD'], { cwd: repoDir })).trim();
      return sha === '' ? null : sha;
    } catch {
      return null;
    }
  }

  async collectBundle(job: JobRow): Promise<BundleFile> {
    const { repoDir, jobDir } = this.dirs(job);
    if (job.command === 'PLAN') await stashPlanOutputs(repoDir, jobDir, job.assign.feature);
    // flow-handoff US-007: the restored record is excluded from the stash, so the bundle never carries the sender's
    // result as this job's own.
    if (job.command === 'RUN') await stashWorkflowOutputs(repoDir, jobDir, job.assign.feature, Date.parse(job.createdAt), handoffRunIds(job.assign));
    return buildBundle({ jobDir, command: job.command });
  }

  async cleanup(job: JobRow): Promise<void> {
    const { jobDir } = this.dirs(job);
    this.judged.delete(attemptOf(job));
    this.remoteSettings.delete(attemptOf(job));
    try {
      await deleteJobProfile(this.deps.config.naxHome, job.jobId);
    } finally {
      try {
        await this.deps.approvals.close(job.jobId, job.leaseEpoch);
      } finally {
        try {
          await this.releaseJobCredentials(job);
        } finally {
          // US-006: a token file nax never got to delete itself. US-008: an AGENT job's task file, which nax read at start.
          try {
            await this.dropForgeToken(job, jobDir);
          } finally {
            await removeAgentTask(jobDir);
            // Last: what Task 5 needs is in the job folder and the mirror.
            if (job.command === 'PHASE') {
              const root = this.deps.phaseMirrorRoot;
              await removePhaseClone(this.deps.config.workspaceRoot, job.jobId, root === undefined ? null : phaseTrashDir(root),
                (message) => this.deps.log.warn(message, { jobId: job.jobId }));
            }
          }
        }
      }
    }
  }

  /**
   * US-009: the git release and the provider-key release are independent — a git failure must not leave the provider
   * socket serving, and the git failure is still the error that surfaces (the provider release only warns).
   */
  private async releaseJobCredentials(job: JobRow): Promise<void> {
    try {
      await this.deps.credentials.release(job);
    } finally {
      await releaseProviderSocket(this.deps.credentials, job, this.deps.log);
    }
  }

  /** D90: a readopted job keeps its deterministic provider-key socket path, so the running nax helper finds it again. */
  async resumeCredentials(job: JobRow): Promise<void> {
    await this.deps.credentials.acquire(job, { wait: false });
    // A PHASE whose gates started has had its socket closed for good.
    if (job.command === 'PHASE' && await this.hasGateStep(job)) return;
    await serveProviderSocket(this.deps.credentials, job, this.deps.log);
  }

  async releaseCredentials(job: JobRow): Promise<void> {
    await this.dropForgeToken(job, this.dirs(job).jobDir);   // this lease's file, whatever becomes of the job
    await this.releaseJobCredentials(job);
  }

  async resumeApprovals(job: JobRow): Promise<void> {
    if (job.assign.bashMode !== 'raw') await this.deps.approvals.resume(job);
  }

  async releaseApprovals(job: JobRow): Promise<void> {
    await this.deps.approvals.close(job.jobId, job.leaseEpoch);
  }
}
