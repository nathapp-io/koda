import type { ProfileNeeds, RunnerCapabilities, BashMode } from '../common/protocol';
import { isRunnerOnline } from '../common/runner-online';
import { isConfigKind } from '../common/config-jobs';
import { jobGateKeys } from '../budgets/budget-rules';
import { variableCapabilityOf, variableScopeOf } from '../common/job-variable-commands';
import { providerScopeLookupKey } from '../provider-credentials/provider-credential.domain';
import { isThreadKind } from '../common/thread-jobs';
import type { ThreadAction, ThreadAssign, ThreadBackend, ThreadMode, ChatThreadKind, ThreadAcpModelEfforts } from '../common/thread-jobs';
import type { FleetJobRecord, FleetRepoRef } from './domain/fleet-job.domain';

/** The first placement rule a runner fails (spec §4), reported per runner at dispatch. */
export type MisfitReason =
  | 'disabled' | 'offline' | 'budget_paused' | 'labels' | 'executor' | 'protocol' | 'provider_missing'
  | 'provider_unavailable' | 'sandbox' | 'interaction' | 'tools' | 'approvals_relay' | 'busy_repo' | 'capacity'
  | 'config_jobs' | 'bot_review' | 'bot_fix' | 'bot_rulings' | 'agents_run' | 'builtin_explore' | 'missions' | 'job_variables' | 'trust_domain' | 'thread_capacity' | 'thread_backend' | 'thread_modes' | 'thread_worktrees' | 'threads_disabled' | 'thread_images' | 'thread_write' | 'project_threads' | 'workspace_threads';

// budget_paused is not permanent either: it clears on resume or month rollover (S1b §2.3).
// provider_unavailable is not permanent: a later probe may fix it, so the job queues and a
// pinned dispatch answers 201 (spec §4).
// interaction is not permanent either: the runner's env is fixed and a re-probe clears it (#207).
// project_threads is not permanent either (S5b-R9): the runner's daemon may start hosting them (US-005).
/** A pinned job whose runner fails one of these can never run there: 422 at dispatch (spec §4). */
export const PERMANENT_MISFITS: ReadonlySet<MisfitReason> = new Set<MisfitReason>([
  'disabled', 'executor', 'protocol', 'provider_missing', 'sandbox', 'tools', 'approvals_relay', 'config_jobs',
]);

/** The thread facts placement judges: the turn's backend and action, whether thread jobs are on, and the thread kind. */
export interface PlacementThread {
  mode?: ThreadMode;
  backend: ThreadBackend;
  enabled: boolean;
  action?: ThreadAction;
  /** The normalized thread kind (1a-R1); absent means REPO (a thread row that names none). */
  kind?: ChatThreadKind;
  /**
   * thread-images US-007: the turn's initial message carries at least one image, so the runner must advertise
   * `threadImages`. Absent means a text-only turn, which any runner hosting the session can take.
   */
  images?: true;
  /** Open worktrees on the thread; absent means zero for legacy/send callers. */
  worktreeCount?: number;
}

export interface PlacementJob {
  command: string;
  repoId: string;
  projectId: string;
  provider: 'github' | 'gitlab';
  profiles: readonly string[];
  selectorLabels: readonly string[];
  pinnedRunnerId: string | null;
  bashMode: BashMode;
  thread?: PlacementThread;
  /** Only explicit FIX jobs with a non-empty ruling snapshot need this capability. */
  needsBotRulings?: true;
  needsBuiltinExplore?: true;
  agentInputName?: string;
  /** The job receives job variables and its scope holds at least one, so the runner must deliver them. */
  needsJobVariables?: true;
  /**
   * C10 (branch review B3): the provider ids koda can hand this job through a runner's provider-key
   * socket — the active keys of the job's own project/repo scope. Absent means none, and then a
   * `providerVault` runner keeps exactly the provider refusals a runner without the helper gets.
   */
  vaultProviders?: ReadonlySet<string>;
}

export interface PlacementRunner {
  id: string;
  name: string;
  enabled: boolean;
  lastSeenAt: Date;
  /** Set for runners created by enrollment; legacy/test rows may have no observed boot. */
  bootedAt?: Date | null;
  labels: readonly string[];
  capacity: number;
  capabilities: RunnerCapabilities;
  /** S1b §2.3, plan D159: the runner's own budget scope is effectively paused. Set by PlacementService; absent = no. */
  budgetPaused?: boolean;
  protocolVersion?: number;
  threadCapacity?: number;
}

/** The runner's active jobs (ASSIGNED, RUNNING, UPLOADING). */
export interface RunnerLoad {
  active: number;
  repoIds: ReadonlySet<string>;
  projectIds: ReadonlySet<string>;
  rawProjectIds: ReadonlySet<string>;
  threads?: number;
}

/** A runner with no held jobs. `threads` is always present so readers never need a `?? 0`. */
export const EMPTY_LOAD: RunnerLoad = Object.freeze({ active: 0, repoIds: new Set<string>(), projectIds: new Set<string>(), rawProjectIds: new Set<string>(), threads: 0 });

const own = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

/**
 * S3 §4.4: the placement rules for one profile the runner reports (also used by the credential board).
 *
 * C10: `providerVault` means the runner's nax config carries koda's exec helper, so the job's provider-key socket can
 * hand it a key koda holds. A provider the machine has no local `nax auth` credential for is therefore NOT a misfit —
 * a runner with no machine-local login is exactly what the vault is for, and refusing it here made vault-only fleet
 * jobs unplaceable. The widening is one-way: a locally available credential still satisfies the need, and a runner
 * without the helper keeps today's refusal (`provider_missing` is permanent to a pinned dispatch, so it must stay a
 * statement about the machine, not about koda's inventory).
 *
 * Branch review B3: the helper alone is not enough — `vaultProviders` is the set of providers koda can actually serve
 * for THIS job's scope (its project, its repo, plus the global keys; `ProviderCredentialsService.availableProviders`).
 * A vault runner whose machine has no credential for a provider koda holds no applicable key for is refused exactly as
 * a runner without the helper, because the post-checkout check would then fail the job with the same provider named.
 */
export function profileMisfit(needs: ProfileNeeds, caps: RunnerCapabilities, vaultProviders?: ReadonlySet<string>): MisfitReason | null {
  if (!caps.nax.protocols.includes(needs.protocol)) return 'protocol';
  const vault = caps.providerVault === true ? vaultProviders : undefined;
  for (const provider of needs.providers) {
    const servedByVault = vault?.has(provider) === true;
    const credential = caps.credentials.find((c) => c.providerId === provider);
    if (!credential) {
      if (servedByVault) continue;
      return 'provider_missing';
    }
    // nax's own verdict (slice 3 design §1.1): available deliberately ignores access-token expiry.
    if (!credential.available && !servedByVault) return 'provider_unavailable';
  }
  if (needs.sandbox && !caps.sandbox.available) return 'sandbox';
  // #207: nax could not start this profile's interaction plugin in the runner's environment.
  if (needs.interaction?.ok === false) return 'interaction';
  return null;
}

function toolsMisfit(job: PlacementJob, caps: RunnerCapabilities): MisfitReason | null {
  const forgeTool = job.provider === 'github' ? caps.tools.gh : caps.tools.glab;
  return !caps.tools.git || !forgeTool ? 'tools' : null;
}

function capabilityMisfit(job: PlacementJob, caps: RunnerCapabilities): MisfitReason | null {
  if ((job.command === 'REVIEW' || job.command === 'FIX') && caps.botReview !== true) return 'bot_review';
  if (job.command === 'FIX' && caps.botFix !== true) return 'bot_fix';
  // Recoverable: a runner upgrade can add ruling support. Never refuse the pre-snapshot pin check.
  if (job.needsBotRulings && caps.botRulings !== true) return 'bot_rulings';
  // US-005: an AGENT job runs `nax agents run`, so only a runner advertising it can host one. Recoverable (a
  // runner upgrade clears it), so an unfit runner leaves the job QUEUED — never a terminal refusal.
  if (job.command === 'AGENT') {
    if (caps.agentsRun !== true) return 'agents_run';
    if (job.agentInputName === 'koda-job-review' && caps.missionReview !== true) return 'missions';
    if (job.needsBuiltinExplore && caps.builtinExplore !== true) return 'builtin_explore';
  }
  // Missions: only a runner that reports them can run a phase. Recoverable, like agents_run.
  if (job.command === 'PHASE' && caps.missions !== true) return 'missions';
  return variableMisfit(job, caps, hostingMisfit(job, caps));
}

/**
 * `misfit`, unless the runner cannot deliver the variables this job needs. Recoverable: a runner that predates them
 * never asks for them; an upgrade clears it. It is not named over a permanent misfit, which would queue a pinned job
 * on a runner that can never run it.
 */
function variableMisfit(job: PlacementJob, caps: RunnerCapabilities, misfit: MisfitReason | null): MisfitReason | null {
  if (!job.needsJobVariables || caps[variableCapabilityOf(job.command)] === true) return misfit;
  return misfit !== null && PERMANENT_MISFITS.has(misfit) ? misfit : 'job_variables';
}

/** What the runner's machine lacks to run the job at all: relay, profiles, interaction and tools. */
function hostingMisfit(job: PlacementJob, caps: RunnerCapabilities): MisfitReason | null {
  // Fleet S3 D470: a config job runs no agent, so only the S3 capability and the forge tools matter.
  if (isConfigKind(job.command)) return caps.configJobs === true ? toolsMisfit(job, caps) : 'config_jobs';
  // Plan D270: a gated/escalate job on a runner without the relay would have every ask denied (A7), so never place it.
  if (job.bashMode !== 'raw' && caps.approvals?.relay !== true) return 'approvals_relay';
  for (const name of job.profiles) {
    // A name the runner does not report is repo-provided and unknowable before clone (spec §2.1).
    if (!own(caps.profiles, name)) continue;
    const misfit = profileMisfit(caps.profiles[name], caps, job.vaultProviders);
    if (misfit) return misfit;
  }
  // #207: a job with no profiles runs on the machine's base config. A job naming profiles is judged on them only:
  // each reported profile's result already includes the base config it overlays.
  if (job.profiles.length === 0 && caps.interaction?.ok === false) return 'interaction';
  return toolsMisfit(job, caps);
}

function hasTrustDomainMisfit(job: PlacementJob, load: RunnerLoad): boolean {
  const isRawAgent = job.bashMode === 'raw' && !isConfigKind(job.command) && job.command !== 'CONFIG';
  return [...(load.projectIds ?? [])].some((projectId) => projectId !== job.projectId && isRawAgent)
    || [...(load.rawProjectIds ?? [])].some((projectId) => projectId !== job.projectId);
}

/**
 * Fleet S5a §4: can a runner advertising `backends` host a session on `backend`? A native backend without a model takes
 * any native model the runner offers; one with a model needs that exact id. An ACP backend needs its ready agent. #399: thread
 * create asks the same question of every enabled thread-capable runner and refuses a backend none of them offers.
 * Only the backend is judged there; placement's other thread rules (scope, modes, capacity) are not.
 */
export function servesThreadBackend(
  backends: RunnerCapabilities['threadBackends'],
  backend: ThreadBackend,
  nativeCatalog?: readonly string[],
  acpModelEfforts?: ThreadAcpModelEfforts,
): boolean {
  if (backend.kind === 'native') {
    const models = [...(backends?.native ?? []), ...(nativeCatalog ?? [])];
    return models.length > 0 && (backend.model === undefined || models.includes(backend.model));
  }
  if (!backends?.acp?.includes(backend.agent)) return false;
  const modelEfforts = acpModelEfforts?.[backend.agent];
  const model = backend.model;
  if (model !== undefined && modelEfforts !== undefined && Object.hasOwn(modelEfforts, model)) {
    const allowedEfforts = modelEfforts[model];
    if (backend.effort === undefined || !allowedEfforts.includes(backend.effort)) return false;
    return backends.acpOffers?.some(offer => offer.agent === backend.agent && offer.launchable && offer.loggedIn === true
      && offer.models.includes(model)) === true;
  }
  // Older runners can run agent defaults without a discovery catalog. Explicit selections
  // require a single confirmed offer on this runner, including both fields when both are set.
  if (backend.model === undefined && backend.effort === undefined) return true;
  return backends.acpOffers?.some(offer => offer.agent === backend.agent && offer.launchable && offer.loggedIn === true
    && (backend.model === undefined || offer.models.includes(backend.model))
    && (backend.effort === undefined || offer.efforts.includes(backend.effort))) === true;
}

/**
 * US-001 (#424): the thread capability a runner lacks, named for the 409 refusal it causes. The values are
 * placement's own thread reasons, so a refusal and a placement misfit never drift apart.
 * thread-images US-007 adds `thread_images`: an image turn needs a runner that can receive images.
 */
export type ThreadCapabilityMisfit = 'project_threads' | 'workspace_threads' | 'thread_modes' | 'thread_worktrees' | 'thread_backend' | 'thread_images' | 'thread_write';

/** The mode rule alone: `ask` and `full` need the runner's `threadModes` capability; `read` needs nothing. */
export function threadModeMisfit(mode: ThreadMode | undefined, capabilities: RunnerCapabilities): 'thread_modes' | null {
  return (mode === 'ask' || mode === 'full') && capabilities.threadModes !== true ? 'thread_modes' : null;
}

/**
 * thread-grow-in-place US-007: a PROJECT thread needs a runner that can open and drive its worktrees —
 * `threadWorktrees` — for a non-read mode or any worktree. REPO and WORKSPACE threads never do.
 *
 * US-008 reuses this rule for a mode change: the `modesOnly` judgement of a create or a mode change asks it with the
 * thread's own kind, mode and worktree count, so a PROJECT thread refused here is refused with the same cause
 * placement would report.
 */
export function threadWorktreesMisfit(kind: ChatThreadKind | undefined, mode: ThreadMode | undefined, worktreeCount: number | undefined, capabilities: RunnerCapabilities): 'thread_worktrees' | null {
  return kind === 'PROJECT' && capabilities.threadWorktrees !== true && ((mode ?? 'read') !== 'read' || (worktreeCount ?? 0) > 0)
    ? 'thread_worktrees' : null;
}

/**
 * US-001 (#424): placement's rule order, used to name the runner that got furthest when every runner misfits. The
 * two kind rules share a rank (a runner is asked for one kind at a time), then the mode rule, then the backend rule.
 * thread-images US-007 inserts `thread_images` after the backend rule: a runner that cannot host the session at all
 * has the earlier cause. `thread_write` is last: a session need never reaches it.
 */
export const THREAD_MISFIT_ORDER: Readonly<Record<ThreadCapabilityMisfit, number>> = Object.freeze({
  project_threads: 1,
  workspace_threads: 1,
  thread_modes: 2,
  thread_worktrees: 2,
  thread_backend: 3,
  thread_images: 4,
  thread_write: 5,
});

/**
 * US-001 (#424): placement's thread rules as one pure function, in `firstMisfit`'s order — the kind rules, then
 * the mode rule, then the backend rule (or `thread_write` for a non-session action). `firstMisfit` calls it, and so
 * does thread create and a mode change, so a thread no runner can host is refused with a cause instead of queueing
 * its first turn forever.
 */
export function threadCapabilityMisfit(thread: PlacementThread, capabilities: RunnerCapabilities): ThreadCapabilityMisfit | null {
  // S5b-R9: a PROJECT thread runs with no checkout, which only a runner advertising projectThreads can host.
  if (thread.kind === 'PROJECT' && capabilities.projectThreads !== true) return 'project_threads';
  // Recoverable: a daemon upgrade can enable workspace hosting.
  if (thread.kind === 'WORKSPACE' && capabilities.workspaceThreads !== true) return 'workspace_threads';
  // Fleet S5a §4: Publish and Discard run in the worktree, not on an agent, so they need threadWrite and no backend.
  const action = thread.action ?? 'SESSION';
  if (action === 'SESSION') {
    const mode = threadModeMisfit(thread.mode, capabilities);
    if (mode) return mode;
    const worktrees = threadWorktreesMisfit(thread.kind, thread.mode, thread.worktreeCount, capabilities);
    if (worktrees) return worktrees;
    if (!servesThreadBackend(capabilities.threadBackends, thread.backend, capabilities.threadNativeCatalog, capabilities.threadAcpModelEfforts)) return 'thread_backend';
    // thread-images US-007: an image turn is refused only after the backend, so a runner that cannot host the
    // session at all names that cause instead. Recoverable: a runner upgrade (US-011) advertises the capability.
    if (thread.images && capabilities.threadImages !== true) return 'thread_images';
    return null;
  }
  if (thread.kind === 'PROJECT' && capabilities.threadWorktrees !== true) return 'thread_worktrees';
  if (capabilities.threadWrite !== true) return 'thread_write';
  return null;
}

/**
 * thread-images US-007: the thread facts placement judges, from a THREAD job's turn. `images` is set only when the
 * turn's initial message carries one, so a text-only turn needs nothing beyond the backend, mode and kind rules.
 */
export function placementThreadOf(thread: Omit<ThreadAssign, 'worktrees'> & { worktrees?: readonly unknown[] }, threadsEnabled: boolean): PlacementThread {
  return {
    backend: thread.backend,
    enabled: threadsEnabled,
    action: thread.action,
    kind: thread.kind,
    mode: thread.mode,
    ...(thread.worktrees ? { worktreeCount: thread.worktrees.length } : {}),
    ...(thread.initialMessage?.images?.length ? { images: true as const } : {}),
  };
}

/** Spec §4 steps 1-3, in order. Pinned jobs ignore selector labels (the pin is the candidate set). */
export function firstMisfit(job: PlacementJob, runner: PlacementRunner, load: RunnerLoad, now: Date, offlineSec: number): MisfitReason | null {
  if (!runner.enabled) return 'disabled';
  if (!isRunnerOnline(runner.lastSeenAt, now, offlineSec)) return 'offline';
  // Fleet S3 D470: config jobs spend nothing, so a runner's budget pause does not hold them.
  if (runner.budgetPaused && !isConfigKind(job.command)) return 'budget_paused';
  if (job.pinnedRunnerId === null && !job.selectorLabels.every((label) => runner.labels.includes(label))) return 'labels';
  if (!runner.capabilities.executors?.includes('host')) return 'executor';
  if (isThreadKind(job.command)) {
    if (!job.thread?.enabled) return 'threads_disabled';
    if ((runner.protocolVersion ?? 0) < 4) return 'protocol';
    // US-001 (#424): the thread rules live in one pure function, so a create refusal and a placement misfit agree.
    // project_threads and workspace_threads are recoverable (a daemon upgrade clears them), so an unfit runner
    // leaves the job QUEUED, never cancels it.
    const threadMisfit = variableMisfit(job, runner.capabilities, threadCapabilityMisfit(job.thread, runner.capabilities));
    if (threadMisfit) return threadMisfit;
    if (hasTrustDomainMisfit(job, load)) return 'trust_domain';
    if ((load.threads ?? 0) >= (runner.threadCapacity ?? 0)) return 'thread_capacity';
    return null;
  }
  const capability = capabilityMisfit(job, runner.capabilities);
  if (capability) return capability;
  if (hasTrustDomainMisfit(job, load)) return 'trust_domain';
  if (load.repoIds.has(job.repoId)) return 'busy_repo';
  if (load.active >= runner.capacity) return 'capacity';
  return null;
}

/**
 * Returns whether at least one enabled identity candidate exists but none can run a flow's built-in explore agent.
 * Pins define the candidate set when present; otherwise all selector labels must match. Online state is deliberately
 * ignored because an offline runner retains its capabilities when it returns.
 */
export function lacksBuiltinExplore(job: PlacementJob, runners: readonly PlacementRunner[]): boolean {
  const candidates = runners.filter((runner) => runner.enabled && (
    job.pinnedRunnerId !== null
      ? runner.id === job.pinnedRunnerId
      : job.selectorLabels.every((label) => runner.labels.includes(label))
  ));
  return candidates.length > 0 && !candidates.some((runner) =>
    runner.capabilities.agentsRun === true && runner.capabilities.builtinExplore === true
  );
}

/**
 * Spec §4 step 4 ordering: fewest active jobs, then a runner that has reported a boot, then the
 * oldest `lastSeenAt`, then id. Protocol, thread capacity and the other rules are not sort terms —
 * they are hard misfits in `firstMisfit`, so an unfit runner never reaches this sort.
 */
export function orderCandidates<T extends { runner: PlacementRunner; load: RunnerLoad }>(fits: readonly T[]): T[] {
  return [...fits].sort(
    (a, b) =>
      a.load.active - b.load.active ||
      Number(b.runner.bootedAt !== null && b.runner.bootedAt !== undefined) - Number(a.runner.bootedAt !== null && a.runner.bootedAt !== undefined) ||
      a.runner.lastSeenAt.getTime() - b.runner.lastSeenAt.getTime() ||
      a.runner.id.localeCompare(b.runner.id),
  );
}

/** Oldest-first scan window per fill (moved from placement.service.ts, D413). The dashboard dry-run reads the same window (S2b (c) §2.3). */
export const QUEUED_SCAN_LIMIT = 50;

/**
 * US-004: how many pages one fill may read before it gives up. A page holds `QUEUED_SCAN_LIMIT` candidates, so a scan
 * that needs more than 500 rows means the queue is starving this runner; the fill logs a warn and leaves the rest for
 * the next sync instead of holding the placement transaction open.
 */
export const MAX_QUEUED_SCAN_PAGES = 10;

/** Runner-held job refs -> per-runner load (moved from placement.service.ts, D413). */
export function addJobToLoad(load: RunnerLoad, ref: { runnerId: string; repoId: string; command?: string; projectId: string; bashMode: string }): RunnerLoad {
  const isThread = isThreadKind(ref.command ?? '');
  const isRawAgent = ref.bashMode === 'raw' && !isConfigKind(ref.command ?? '') && ref.command !== 'CONFIG';
  return {
    active: load.active + (isThread ? 0 : 1),
    repoIds: isThread ? new Set(load.repoIds) : new Set([...load.repoIds, ref.repoId]),
    projectIds: new Set([...load.projectIds, ref.projectId]),
    rawProjectIds: isRawAgent ? new Set([...load.rawProjectIds, ref.projectId]) : new Set(load.rawProjectIds),
    threads: (load.threads ?? 0) + (isThread ? 1 : 0),
  };
}

export const toLoads = (refs: readonly { runnerId: string; repoId: string; command?: string; projectId: string; bashMode: string }[]): ReadonlyMap<string, RunnerLoad> =>
  refs.reduce((acc, ref) => {
    acc.set(ref.runnerId, addJobToLoad(acc.get(ref.runnerId) ?? EMPTY_LOAD, ref));
    return acc;
  }, new Map<string, RunnerLoad>());

export const toPlacementJob = (
  job: Pick<FleetJobRecord, 'command' | 'repoId' | 'profiles' | 'selectorLabels' | 'pinnedRunnerId' | 'bashMode' | 'prRulings' | 'agentInput' | 'flowId' | 'flowStep'>,
  repo: Pick<FleetRepoRef, 'provider' | 'projectId'>,
  thread?: PlacementThread,
): PlacementJob => ({
  command: job.command, repoId: job.repoId, projectId: repo.projectId, provider: repo.provider, profiles: job.profiles, selectorLabels: job.selectorLabels, pinnedRunnerId: job.pinnedRunnerId, bashMode: job.bashMode,
  // `flowStep` outlives the flow link: a step requeued after its flow stopped needs the same runner.
  ...(job.agentInput ? { agentInputName: job.agentInput.name } : {}),
  ...((job.flowId || job.flowStep) && job.agentInput?.name === 'explore' ? { needsBuiltinExplore: true as const } : {}),
  ...(thread ? { thread } : {}),
  ...(job.command === 'FIX' && job.prRulings && 'rulings' in job.prRulings && job.prRulings.rulings.length > 0 ? { needsBotRulings: true as const } : {}),
});

/**
 * C10 (branch review B3): the job as placement must judge it, carrying the providers the vault can serve for its
 * scope. An empty answer leaves the job untouched, so a fleet without the vault — or a scope koda holds no key for —
 * is judged exactly as before, and a caller that never resolved availability keeps today's stricter rules.
 */
export const withVaultProviders = <J extends PlacementJob>(job: J, providers: ReadonlySet<string>): J =>
  providers.size === 0 ? job : ({ ...job, vaultProviders: providers } as J);

/**
 * The job as placement must judge it when its scope holds job variables. `holding` is the scopes that do, as
 * `providerScopeLookupKey` keys (`JobVariableReader.hasAny`); only a job that receives variables is marked.
 */
export const withJobVariables = <J extends PlacementJob>(job: J, holding: ReadonlySet<string>): J => {
  const scope = variableScopeOf(job);
  return scope && holding.has(providerScopeLookupKey(scope)) ? ({ ...job, needsJobVariables: true } as J) : job;
};

/** S1b §2.3 pre-assign pause check; config jobs spend nothing, so a pause never holds or cancels them (fleet S3 D470). */
export function jobScopePause<T>(
  job: { command: string; projectId: string; repoId: string; pinnedRunnerId: string | null },
  match: (keys: readonly string[]) => T | null,
): T | null {
  return isConfigKind(job.command) ? null : match(jobGateKeys(job));
}

export interface RunnerVerdict<R extends PlacementRunner = PlacementRunner> {
  runner: R;
  load: RunnerLoad;
  reason: MisfitReason | null;
}

/**
 * Spec §4 steps 1-3 for every candidate, with the runner's own budget pause applied. Shared by
 * PlacementService.placeJob and the dashboard dry-run (S2b (c) §2.3) so the two cannot drift.
 */
export function evaluateRunners<R extends PlacementRunner>(
  job: PlacementJob,
  runners: readonly R[],
  loads: ReadonlyMap<string, RunnerLoad>,
  runnerPaused: (runnerId: string) => boolean,
  now: Date,
  offlineSec: number,
): Array<RunnerVerdict<R>> {
  return runners.map((row) => {
    const runner = { ...row, budgetPaused: runnerPaused(row.id) };
    const load = loads.get(row.id) ?? EMPTY_LOAD;
    return { runner, load, reason: firstMisfit(job, runner, load, now, offlineSec) };
  });
}
