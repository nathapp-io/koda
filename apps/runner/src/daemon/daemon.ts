import { chmod, mkdir, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import type { CommandAck, DoneWorktree } from '@nathapp/fleet-protocol';
import { configureCredentials as defaultConfigureCredentials, type CredentialsConfig } from '@nathapp/nax-agent/credentials';
import { uploadWithRetry } from '../bundle/upload-bundle';
import { ApprovalRelay } from '../approvals/approval-relay';
import type { AcpAgentProbe } from '../capabilities/acp-agent-probe';
import type { AcpModelVariantStore } from '../capabilities/acp-model-variant-store';
import { CapabilityReporter } from '../capabilities/capability-probe';
import { createCapabilityProbe } from '../capabilities/create-probe';
import { NaxJobCheck, StaticJobCheck, type JobCheck } from '../capabilities/job-check';
import { RetryingJobCheck } from '../capabilities/job-check-retry';
import { NaxJobRulesCheck, RetryingJobRulesCheck } from '../capabilities/job-rules-check';
import { vaultHelperProbe } from '../commands/vault';
import { type RunnerConfig, type RunnerHome, defaultFolders, resolveSocketDir } from '../config/runner-config';
import { errorMessage, StartupError } from '../errors';
import { CredentialBroker } from '../credentials/broker';
import { ForgeTokenFiles, sweepLegacyTokens } from '../credentials/forge-token-files';
import { JobVariableCache } from '../credentials/job-variable-cache';
import { MaskedValueCache } from '../credentials/masked-value-cache';
import { ProviderKeyCache } from '../credentials/provider-key-cache';
import { TokenCache } from '../credentials/token-cache';
import { ensureSocketDir } from '../credentials/socket-dir';
import { HostExecutor, type HostExecutorDeps } from '../executor/host-executor';
import { assertMinGitVersion, createGit, type Git } from '../executor/git';
import { inheritedJobIds, withoutJobMarkers } from '../executor/job-marker';
import type { JobExecutor } from '../executor/job-executor';
import { listMarkedProcesses } from '../executor/job-processes';
import { sweepOrphanProfiles, readProfileMaskedNames } from '../executor/job-profile';
import { runnerPrivatePaths } from '../executor/private-paths';
import { phaseTrashDir, sweepPhaseClones } from '../executor/phase-job/phase-clone';
import { sweepNoConfigFolders } from '../executor/phase-job/phase-remote';
import { PHASE_MIRRORS_DIR } from '../executor/phase-job/phase-mirror';
import { newBootId, type RunnerIdentityFile } from '../identity/identity-store';
import { Journal } from '../journal/journal';
import { createConsoleLogger, type Logger } from '../logger';
import { LogShipper } from '../logs/log-shipper';
import { createNaxCli, type NaxCli } from '../nax/nax-cli';
import { resolveNaxCommand } from '../nax/nax-command';
import { assertWorkspaceTrusted } from '../nax/trust';
import { assertInside } from '../paths/safe-segment';
import { helperCommand } from '../self-command';
import { rotateLogFile } from '../service/log-rotate';
import { CommandHandler } from '../supervisor/command-handler';
import { RepoMutex } from '../supervisor/repo-mutex';
import { Supervisor } from '../supervisor/supervisor';
import { isTerminalState } from '../supervisor/transitions';
import type { BundleUploader } from '../supervisor/job-run';
import { ServerClient, type FetchFn } from '../sync/http';
import { SyncLoop, type StopReason } from '../sync/sync-loop';
import { naxCredentialsConfig } from '../thread/nax-credentials';
import { moveThreadRecords } from '../thread/thread-records';
import { ThreadSessionFactory, type ThreadSessionFactoryOptions } from '../thread/session-factory';
import { ThreadWorktreeOwners } from '../thread/thread-worktree-owners';
import { threadNativeModels } from '../thread/thread-host';
import type { ThreadRunSetup } from '../thread/thread-job-run';
import { pruneThreads } from '../thread/thread-prune';
import { measureDiskUsage } from '../thread/runner-disk-usage';
import { pruneProjectCode } from '../thread/project-code/mirror-prune';
import { systemNow, systemSleep, type Now, type Sleep } from '../time';
import { installProcessRecording, OwnedProcessLedger, readHostBootId, reapPreviousBootProcesses } from './owned-processes';
import { CapacityTracker, freeSlots } from './capacity';
import { threadSyncDeps, wireThreadIdleWake } from './thread-sync-hooks';
import { DAEMON_VERSION } from '../version';
import { HousekeepingReport } from './housekeeping-report';
import { LeftoverWatch } from './leftover-watch';
import { TUNING, type Tuning } from './tuning';

export interface DaemonOptions {
  readonly home: RunnerHome;
  readonly config: RunnerConfig;
  readonly identity: RunnerIdentityFile;
  readonly fetchFn?: FetchFn;
  readonly tuning?: Partial<Tuning>;
  readonly log?: Logger;
  readonly now?: Now;
  readonly sleep?: Sleep;
  readonly bootId?: string;
  /**
   * US-001: the factory receives the credential broker, so a test's fake executor can wait for a credential the way
   * the real one does.
   */
  readonly executorFactory?: (broker: CredentialBroker) => JobExecutor;
  /** Builds the executor from its dependencies; a test reads them here. Default: `HostExecutor`. */
  readonly hostExecutor?: (deps: HostExecutorDeps) => JobExecutor;
  readonly git?: Git;
  /** D84: how git and the shims run this runner; tests pass ['bun', <src/main.ts>]. */
  readonly selfCommand?: readonly string[];
  /** D96: tests inject a scripted nax; otherwise `createNaxCli(config.naxCommand, config.naxHome)`. */
  readonly nax?: NaxCli;
  /**
   * thread-agents-modes US-002: the ACP agent probe the capability report advertises. The `run` command supplies
   * `probeAcpAgents`; every other caller gets none, and its report says `acp: []` with no `acpOffers`.
   */
  readonly acpProbe?: AcpAgentProbe;
  /** Fleet S5a §3: the thread session factory's `open`; tests inject a fake. Default: `ThreadSessionFactory`. */
  readonly threadSessions?: Pick<ThreadSessionFactory, 'open'> & Partial<Pick<ThreadSessionFactory, 'pendingTranscripts'>>;
  /** Fleet S5a §3: nax-agent's process-wide credential config; tests inject a spy. Default: nax-agent's own. */
  readonly configureCredentials?: (config: CredentialsConfig) => void;
  /**
   * review-1118 US-001, TEST-ONLY: admit `http:` and `file:` job clone URLs and allow the file transport for this
   * daemon's clone and fetch. A spec's origin is a local path or a loopback HTTP git front; `main.ts` and
   * `commands/run.ts` never set it, so a real runner clones over https only.
   */
  readonly allowLocalCloneUrls?: boolean;
  /**
   * cursor-reasoning-efforts US-006: the run's one ACP model variant store. The capability report advertises the table
   * the ACP probe writes into it, and a Cursor session open resolves its exact id against it. Unset on a caller that
   * does not probe ACP agents, whose report carries no `threadAcpModelEfforts`.
   */
  readonly acpModelVariants?: AcpModelVariantStore;
  /**
   * operator-actions US-008: a service manager starts this runner again after it exits, so it may report `restart`
   * and may restart itself on koda's request. `runCommand` sets it from `KODA_RUNNER_SUPERVISOR`; unset means a
   * runner started by hand, which would stay down, so it refuses a restart.
   */
  readonly supervised?: boolean;
}

/**
 * cursor-reasoning-efforts US-006: the thread session factory's options, built here so a spec can assert what the
 * daemon hands the factory without starting one. Everything a factory needs is passed through unchanged; the variant
 * store is the only conditional key, so a daemon without one builds exactly the options it built before.
 */
export type ThreadSessionFactoryOptionInput =
  Pick<ThreadSessionFactoryOptions, 'homeDir' | 'naxHome' | 'nativeModels' | 'privatePaths' | 'selfCommand' | 'processes' | 'acpModelVariants'>;

export function threadSessionFactoryOptions(input: ThreadSessionFactoryOptionInput): ThreadSessionFactoryOptions {
  const { homeDir, naxHome, nativeModels, privatePaths, selfCommand, processes, acpModelVariants } = input;
  return {
    homeDir, naxHome, nativeModels, privatePaths,
    ...(selfCommand === undefined ? {} : { selfCommand }),
    ...(processes === undefined ? {} : { processes }),
    ...(acpModelVariants === undefined ? {} : { acpModelVariants }),
  };
}

export interface DaemonHandle {
  readonly bootId: string;
  readonly journal: Journal;
  readonly supervisor: Supervisor;
  readonly stopped: Promise<StopReason | 'stopped'>;
  /**
   * operator-leftovers US-002: the jobs whose marker this daemon was started with, in any variable of its own
   * environment. A process with the marker of one of them is never reported and never signalled by this runner.
   */
  readonly inheritedJobIds: ReadonlySet<string>;
  stop(): Promise<void>;
  crash(): void;
  /** D102: probe again now (SIGHUP); a changed report is sent on the next sync. Never rejects. */
  reprobe(): Promise<void>;
}

async function pruneJobs(journal: Journal, config: RunnerConfig, log: Logger): Promise<void> {
  const jobsRoot = join(config.workspaceRoot, '.jobs');
  for (const pruned of journal.prune(config.jobRetentionDays)) {
    const jobDir = assertInside(jobsRoot, pruned.jobDir);
    try {
      const entries = await readdir(join(jobDir, 'nax-out'));
      if (entries.length > 0) log.warn('pruning a job directory whose nax-out still has files (cancel-during-upload?)', { jobId: pruned.jobId, count: entries.length });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('could not list nax-out before pruning', { jobId: pruned.jobId, error: errorMessage(error) });
    }
    try {
      await rm(jobDir, { recursive: true, force: true });
      journal.completePrune(pruned.jobDir);
    } catch (error) {
      // Keep the reservation: the next daemon start retries removal, and ASSIGN cannot reuse this path meanwhile.
      log.warn('could not remove a pruned job directory', { jobId: pruned.jobId, error: errorMessage(error) });
    }
  }
}

const SHUTDOWN_NOTICE_MS = 5_000;

/**
 * US-001: the ownership database of a runner home, beside the journal and inside the private home directory.
 * A file of its own, so the owner keeps committing job events to the journal normally and `status` keeps reading it.
 */
export const RUNNER_HOME_LOCK_FILE = 'daemon-lock.db';

/**
 * US-001: a start that may not have the home. `kind` separates a home another live daemon owns from a lock
 * database this process cannot use, so no caller has to match on the message. Both stop the start.
 */
export class HomeOwnershipError extends StartupError {
  constructor(readonly kind: 'occupied' | 'unusable', message: string) {
    super(message);
    this.name = 'HomeOwnershipError';
  }
}

/** US-001: the ownership interval of one home; `release` is idempotent and never throws. */
interface HomeOwnership {
  release(): void;
}

const LOCK_BUSY = /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i;

/**
 * Review B4: the key a completed worktree is retained under while the daemon waits for a prune pass — one entry per
 * thread and repository, the way `doneWorktreesFor` keys its rows.
 */
const doneWorktreeKey = (worktree: Pick<DoneWorktree, 'threadId' | 'repoId'>): string => `${worktree.threadId}\u0000${worktree.repoId}`;

function isLockBusy(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return (typeof code === 'string' && (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED')))
    || LOCK_BUSY.test(errorMessage(error));
}

/**
 * US-001: ownership is a live write transaction on a dedicated connection, so it is the transaction that claims the
 * home, never a pid string, the file's existence or its age. `busy_timeout = 0` makes a contender answer at once
 * instead of waiting behind the owner: a contending invocation does not retry, and a later one retries normally.
 *
 * The claim is `BEGIN IMMEDIATE` and nothing else: it takes RESERVED, which no other connection's read holds up. A
 * statement before it that writes (a schema bootstrap, say) needs the write lock instead, and then two starts
 * released together against a fresh home deny each other — one holding the SHARED read of its own attempt while the
 * other asks to write — so both answer `occupied` and the home is left owned by nobody. The lock database stays a
 * zero-length database; the held transaction is the whole of the claim.
 *
 * The diagnostic uses the caller's own spelling of the home, resolved against the working directory: an alias names
 * the home the operator passed, while the lock itself follows the physical directory the alias points at.
 */
async function acquireHomeOwnership(homeDir: string, log: Logger): Promise<HomeOwnership> {
  const absoluteHome = resolve(homeDir);
  const lockPath = join(absoluteHome, RUNNER_HOME_LOCK_FILE);
  let db: Database;
  try {
    db = new Database(lockPath, { create: true });
  } catch (error) {
    throw new HomeOwnershipError('unusable', `cannot open the runner home lock database ${lockPath}: ${errorMessage(error)}`);
  }
  try {
    db.exec('PRAGMA busy_timeout = 0');
    db.exec('BEGIN IMMEDIATE');   // held for the whole ownership interval; nothing is ever committed
  } catch (error) {
    try { db.close(); } catch { /* the connection is being refused anyway */ }
    if (isLockBusy(error)) throw new HomeOwnershipError('occupied', `Runner home is already in use: ${absoluteHome}`);
    throw new HomeOwnershipError('unusable', `cannot use the runner home lock database ${lockPath}: ${errorMessage(error)}`);
  }
  // SEC-1: the same mode as the journal — it holds no secrets, but it sits in the home the journal lives in.
  await chmod(lockPath, 0o600).catch(() => undefined);
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      try {
        db.exec('ROLLBACK');
      } catch (error) {
        log.warn('could not roll back the runner home lock', { error: errorMessage(error) });
      }
      try {
        db.close();   // closing drops the OS lock with the connection, and rolls the transaction back with it
      } catch (error) {
        log.warn('could not close the runner home lock database', { error: errorMessage(error) });
      }
    },
  };
}

/** US-001: how a start lets go of one resource it opened; it never throws at the caller. */
type StartupResource = () => Promise<void> | void;

/**
 * US-001: retire what a failed start opened, newest first, so the journal (opened first) closes last. Every entry is
 * attempted: one resource that cannot be released must not leave the others open on a home another daemon will take.
 */
async function retireStartup(opened: readonly StartupResource[], log: Logger): Promise<void> {
  for (const retire of [...opened].reverse()) {
    try {
      await retire();
    } catch (error) {
      log.warn('could not retire a resource of the failed start', { error: errorMessage(error) });
    }
  }
}

export async function startDaemon(options: DaemonOptions): Promise<DaemonHandle> {
  const { home } = options;
  const tuning: Tuning = { ...TUNING, ...options.tuning };
  const log = options.log ?? createConsoleLogger();
  const now = options.now ?? systemNow;
  const sleep = options.sleep ?? systemSleep;
  const git = options.git ?? createGit();
  // operator-leftovers US-002: a runner can itself be started from inside a job, or from a service file written
  // there, and then its own environment carries that job's marker — in PATH, or in another variable that holds a
  // copy of it. Everything it starts would count as a leftover of that job, live jobs included. Before any process
  // is started: the ids are remembered, so that a process with their marker is never reported and never signalled
  // by this runner, and the markers come out of its own PATH, so no job it starts carries one of them.
  const inheritedJobs = inheritedJobIds(process.env, options.config.workspaceRoot);
  if (inheritedJobs.size > 0) {
    const ownPath = process.env['PATH'];
    // An unset PATH stays unset: an empty one would send a lookup to the current folder instead of the default list.
    if (ownPath !== undefined) process.env['PATH'] = withoutJobMarkers(ownPath, options.config.workspaceRoot);
    log.warn('runner started with the marker of a job in its environment; leftovers of that job are never reported or signalled', { jobIds: [...inheritedJobs] });
  }
  await assertMinGitVersion(git);   // D69: refuse to start before anything is created
  // SEC-1: the home dir holds the journal (which carries clone URLs and runner metadata) — match identity.json's
  // 0o700 so a local user on a multi-tenant host cannot list the directory.
  await mkdir(home.dir, { recursive: true, mode: 0o700 });
  await chmod(home.dir, 0o700).catch(() => undefined);
  // US-001: one live daemon per physical home. Taken after the Git preflight and the home-directory preparation, and
  // before every daemon-owned startup side effect: workspace preparation, log rotation, socket preparation, the
  // writable journal and sync. A failure below relinquishes it once what this attempt opened has been retired.
  const ownership = await acquireHomeOwnership(home.dir, log);
  const opened: StartupResource[] = [];
  try {
    return await startOwnedDaemon(options, ownership, { tuning, log, now, sleep, git, inheritedJobs }, opened);
  } catch (error) {
    // US-001: partial startup cleanup happens here, before the home is handed back: a start that failed after the
    // journal opened must not leave that connection (or a relay, a socket, an upload or the sync loop) open on a home
    // the replacement is about to take. The order is the entry point's: retire, then release.
    await retireStartup(opened, log);
    ownership.release();
    throw error;
  }
}

/** US-001: the daemon proper; it runs only while `ownership` holds the home, and releases it when it retires. */
async function startOwnedDaemon(
  options: DaemonOptions,
  ownership: HomeOwnership,
  runner: { readonly tuning: Tuning; readonly log: Logger; readonly now: Now; readonly sleep: Sleep; readonly git: Git; readonly inheritedJobs: ReadonlySet<string> },
  /** What this attempt opens, in the order it opens it: the entry point's cleanup retires them if it fails. */
  opened: StartupResource[],
): Promise<DaemonHandle> {
  const { config, identity, home } = options;
  const { tuning, log, now, sleep, git } = runner;
  await mkdir(join(config.workspaceRoot, '.jobs'), { recursive: true });
  // OPS-1: launchd appends every stdout/stderr line to runner.log and never rotates it, so the daemon bounds it
  // here and every `runnerLogCheckMs`. A rotation failure (a directory in the way, permissions, a full disk) is a
  // warning: runner.log is not worth stopping the daemon for.
  const rotateLog = async (): Promise<void> => {
    try {
      await rotateLogFile(join(home.dir, 'runner.log'), tuning.runnerLogMaxBytes);
    } catch (error) {
      log.warn('could not rotate runner.log', { error: errorMessage(error) });
    }
  };
  await rotateLog();
  const uid = process.getuid?.() ?? 0;
  const socketDir = resolveSocketDir(config.socketDir, uid);
  await ensureSocketDir(socketDir, uid);
  await moveThreadRecords(home.dir, log);   // before any thread is prepared, readopted, pruned or measured
  const privatePaths = () => runnerPrivatePaths({ homeDir: home.dir, socketDir, naxHome: config.naxHome, neighbourDefaults: defaultFolders(uid), workspaceRoot: config.workspaceRoot, warn: (message) => log.warn(message) });

  const journal = Journal.open(home.journalPath, now);
  opened.push(() => { journal.close(); });   // pushed first: the journal retires last
  /**
   * operator-leftovers US-005: the watch that finds what this runner's finished jobs left running. It is built with
   * the journal, so its first look runs while the rest of the start is prepared and the report rides the first sync
   * that can carry it; `leftoverLookMs` repeats it with the other timers. Its `next()`/`settle()` are the sync loop's
   * `leftovers` dependency: one look's report is carried by one request and settled by that request's answer.
   */
  const leftoverWatch = new LeftoverWatch({
    list: () => listMarkedProcesses(config.workspaceRoot), journal, inheritedJobIds: runner.inheritedJobs, log,
  });
  // Retired before the journal closes, so a look in flight ends at its listing and reads nothing that is closed.
  opened.push(() => leftoverWatch.close());
  void leftoverWatch.look();
  const approvals = new ApprovalRelay({ journal, log, now });
  opened.push(() => { approvals.stopAll(); });
  const bootId = options.bootId ?? newBootId();
  journal.setMeta('boot_id', bootId);
  journal.setMeta('runner_id', identity.runnerId);
  // #518: a daemon killed outright (SIGKILL, OOM, a host crash) leaves its thread backends' process groups running,
  // and no thread session survives a restart. This daemon owns the home now, so it kills them before taking work,
  // then records every process its own backends start.
  const hostBoot = await readHostBootId();
  if (hostBoot === '') log.warn('cannot read the host boot identity; thread backend processes left by an earlier boot are not killed and their rows are kept for a later pass');
  await reapPreviousBootProcesses({ journal, bootId, hostBoot, log });
  const ownedProcesses = new OwnedProcessLedger({ journal, bootId, hostBoot, nowMs: Date.now, log });
  const restoreProcessRecording = installProcessRecording(ownedProcesses);
  opened.push(restoreProcessRecording);
  // Fleet S5a §3: nax-agent reads the credential store through this process-wide config, so a thread session
  // sees the runner's nax home. Once, before the first sync — never the runner's own key or a git token.
  (options.configureCredentials ?? defaultConfigureCredentials)(naxCredentialsConfig(config.naxHome));
  // Every start of nax goes through this one command: jobs, config jobs, the probe and the checks.
  const naxCommand = resolveNaxCommand(config.naxCommand, log);
  const nax = options.nax ?? createNaxCli(naxCommand, config.naxHome, tuning.naxCallTimeoutMs, config.naxCommand[0]);
  const naxMode = config.capabilities === null;   // D95: this runner asks nax; runner.json carries no capabilities block
  // D84, C10 US-010: the argv the broker hands a shim, the git helper and nax's exec helper, and the same argv the
  // probe compares `<naxHome>/config.json` against. Nothing here edits that file.
  const self = options.selfCommand ?? helperCommand();
  const vaultHelper = vaultHelperProbe(config.naxHome, self, log);
  const reporter = new CapabilityReporter(
    createCapabilityProbe(config, now, nax, options.acpProbe, vaultHelper, options.acpModelVariants, options.supervised), journal, log,
  );
  // US-001: no cleanup of its own — a probe or trust failure is retired with everything else by the entry point.
  await reporter.refresh();   // D97, D102: nax missing or older than 0.83.1 stops the start
  if (naxMode) await assertWorkspaceTrusted(nax, config);   // D103
  if (!naxMode) log.warn('capabilities come from runner.json; nax is not probed (remove the block to probe nax)');
  // No probe reads nax's config here, so it is read once for the report on an older helper; an unreadable one is left.
  if (!naxMode) await vaultHelper().catch(() => false);
  const carried = journal.activeJobs();
  const carriedJobIds = new Set(carried.map((job) => job.jobId));
  await sweepOrphanProfiles(config.naxHome, carriedJobIds);
  await new ForgeTokenFiles({ socketDir, runnerId: identity.runnerId, uid }).sweep(carried);
  await sweepLegacyTokens(config.workspaceRoot, carriedJobIds);
  await sweepPhaseClones(config.workspaceRoot, carriedJobIds, phaseTrashDir(join(home.dir, PHASE_MIRRORS_DIR)), (message) => log.warn(message));
  await sweepNoConfigFolders(join(home.dir, PHASE_MIRRORS_DIR), (message) => log.warn(message));
  approvals.sweepOrphans(journal.activeJobs());
  // Home ownership excludes the prior daemon's cleanup. Retry its unfinished claims once, before accepting work.
  journal.rearmPruneCleanup();
  await pruneJobs(journal, config, log);
  // Fleet S5a §3: the latest sync's archived thread ids (an absent field keeps the previous list); the prune
  // pass runs at start and every `pruneIntervalMs`. A throw is a warning — it never stops the daemon.
  const mutex = new RepoMutex();
  const worktrees = new ThreadWorktreeOwners((threadId, stage, error) => {
    const message = stage === 'shutdown' ? 'thread backend shutdown failed; retaining its worktree' : 'thread final transcript save failed';
    log.error(message, { threadId, error: errorMessage(error) });
  });
  let archivedThreadIds: readonly string[] = [];
  /**
   * US-008, review B4: the completed worktrees the prune pass will evaluate, keyed by thread and repository.
   *
   * The API answers a sync with one page of at most `MAX_DONE_WORKTREES` rows and stamps that page with
   * `doneOfferedAt`, so the next sync continues behind it; the prune pass itself runs once a day. A list that was
   * only replaced kept the last page served before a pass, so every page served between two passes was rotated past
   * without ever being evaluated — and a repeating sync/prune timing could hand the pass the same page again and
   * again while later safe worktrees starved. Here every page offered since the last pass is retained beside the
   * last list a sync answered with, and a pass is handed all of them.
   *
   * A pass takes its own snapshot; offers received while it runs remain queued for the next pass. The latest
   * list is also kept for retry (an absent field keeps that list). These retained pages are hints, NOT deletion
   * authorization: each done removal must confirm the offer's identity and eligibility with the API.
   */
  const doneWorktrees = new Map<string, DoneWorktree>();
  let lastOffered: readonly DoneWorktree[] = [];
  const housekeepingReport = new HousekeepingReport();
  /**
   * Review B1: the live THREAD job ids. The mirror prune reads this again under each mirror's mutex, so a job
   * assigned while the sweep runs — it journals its row, then pins under that same mutex — is never mistaken for an
   * abandoned pin whose `gc` would drop the objects a live session reads.
   */
  const activeThreadJobIds = (): ReadonlySet<string> =>
    new Set(journal.activeJobs().filter((job) => job.command === 'THREAD').map((job) => job.jobId));
  /** US-008: every thread id currently live on this runner: a registered worktree owner or an active THREAD job. */
  const currentActiveThreadIds = (): ReadonlySet<string> =>
    new Set([
      ...worktrees.activeIds(),
      ...journal.activeJobs()
        .filter((job) => job.command === 'THREAD')
        .flatMap((job) => (job.assign.thread ? [job.assign.thread.threadId] : [])),
    ]);
  const client = new ServerClient({ serverUrl: config.serverUrl, apiKey: identity.apiKey, fetchFn: options.fetchFn, syncTimeoutMs: tuning.syncTimeoutMs });
  // #702 R-M1: aborted by stop(), so a pass in flight stops between worktrees, clones and directories instead of
  // holding the shutdown for its whole walk.
  const housekeepingAbort = new AbortController();
  const pruneThreadAssets = async (): Promise<void> => {
    try {
      await pruneProjectCode({
        git, mutex, homeDir: home.dir, nowMs: now().getTime(), ttlMs: tuning.projectCodeMirrorTtlMs,
        activeJobIds: activeThreadJobIds(), currentActiveJobIds: activeThreadJobIds,
      });
    } catch (error) {
      log.warn('project code prune failed', { error: errorMessage(error) });
    }
    // Review B4: every worktree the syncs offered since the last pass, plus the last list a sync answered with.
    const offered = [...doneWorktrees.values()];
    // Detach the in-flight snapshot before yielding: later sync pages belong to the next pass.
    doneWorktrees.clear();
    try {
      await pruneThreads({
        git, homeDir: home.dir, workspaceRoot: config.workspaceRoot, log, archivedThreadIds, now,
        activeThreadIds: [...currentActiveThreadIds()],
        mutex, doneWorktrees: offered, currentActiveThreadIds, idleTtlMs: tuning.threadWorktreeIdleTtlMs,
        confirmDoneWorktree: async (worktree) => (await client.checkDoneWorktree(worktree)).eligible === true,
        signal: housekeepingAbort.signal,
        // US-008: a clone an active job holds is left alone; the journal is read again under each clone's key.
        jobHoldsRepo: (repoKey) => journal.activeJobs().some((job) => job.repoKey === repoKey),
        // Review B2: record the removals the moment the worktree phase reports them. A later phase of the pass can
        // throw — the pass then logs a warning and skips the rest of this function — and those worktrees are already
        // gone from disk and `thread.json`, so nothing would ever report them again.
        onRemoved: (removed) => housekeepingReport.recordAll(removed),
      });
    } catch (error) {
      log.warn('thread prune failed', { error: errorMessage(error) });
    } finally {
      // Retire only the detached snapshot. Never clear arrivals made while the pass was awaiting filesystem/git.
      for (const worktree of lastOffered) {
        const key = doneWorktreeKey(worktree);
        if (!doneWorktrees.has(key)) doneWorktrees.set(key, worktree);
      }
    }
    try {
      housekeepingReport.setDiskUsage(await measureDiskUsage(home.dir, config.workspaceRoot, now, housekeepingAbort.signal));
    } catch (error) {
      if (!housekeepingAbort.signal.aborted) log.warn('disk usage measurement failed', { error: errorMessage(error) });
    }
  };
  // Review R-M1: the startup pass (archived prune, idle checks, `git gc --auto`, the disk walk) runs beside the sync
  // loop rather than before it, so a slow pass does not hold back enrolment and the first sync. Its removals and disk
  // measurement ride whichever sync follows. `housekeeping` (below) adopts it, so the interval skips a second
  // overlapping pass and `stop()` waits for it as for any other pass.
  const startupPrune = pruneThreadAssets()
    .catch((error: unknown) => { log.warn('runner housekeeping failed', { error: errorMessage(error) }); });
  // Branch review H1: a start that fails from here on retires this pass before the journal closes and the home is
  // released, so it can never keep pruning on a home a replacement daemon has taken.
  opened.push(async () => { housekeepingAbort.abort(); await startupPrune; });
  const capacity = new CapacityTracker(client, log);
  await capacity.refresh();
  const tokens = new TokenCache({ refreshMarginMs: tuning.tokenRefreshMarginMs, cooldownMs: tuning.tokenCooldownMs });
  // US-008: the provider keys handed out over sync, in memory only, like the tokens.
  const providerKeys = new ProviderKeyCache({ refreshMarginMs: tuning.providerKeyRefreshMarginMs });
  const jobVariables = new JobVariableCache();   // holds requests only; a value passes through to its waiter
  const maskedValues = new MaskedValueCache();   // the same for masked values
  const broker = new CredentialBroker({
    tokens, providerKeys, jobVariables, maskedValues, socketDir, runnerId: identity.runnerId, selfCommand: self,
    maskedNames: (jobId) => readProfileMaskedNames(config.naxHome, jobId),
    nowMs: () => Date.now(), sleep,
    timing: { waitMs: tuning.tokenWaitMs, serveWaitMs: tuning.tokenServeWaitMs, pollMs: tuning.tokenPollMs, providerKeyWaitMs: tuning.providerKeyServeWaitMs, providerOAuthKeyWaitMs: tuning.providerOAuthKeyWaitMs },
    uid,
  });
  opened.push(() => broker.closeAll());

  // C10 US-009: `providerKey` resolves a provider through the job's own provider-key socket, so the post-checkout check
  // does not refuse a vault-only job for a key koda holds (branch review B1).
  // #406: a check that only timed out (a busy host) is asked again before the job fails.
  // Review B2: in static mode (D104) nax is asked for the job's config alone, but the job profile still forces the sandbox
  // on for RUN, REVIEW, FIX, AGENT and PHASE, so the machine's own configured report must satisfy that before nax spawns.
  const singleCheck: JobCheck = naxMode
    ? new NaxJobCheck({
      nax, capabilities: () => reporter.latest(), timeoutMs: tuning.jobCheckTimeoutMs,
      providerKey: (job, providerId) => broker.providerKeyGranted(job, providerId),
    })
    : new StaticJobCheck({ nax, capabilities: () => reporter.latest(), timeoutMs: tuning.jobCheckTimeoutMs });
  const jobCheck: JobCheck = new RetryingJobCheck({ inner: singleCheck, retries: tuning.jobCheckRetries, backoffMs: tuning.jobCheckRetryBackoffMs, sleep });
  const rulesCheck = new RetryingJobRulesCheck({
    inner: new NaxJobRulesCheck({ nax, timeoutMs: tuning.jobCheckTimeoutMs }),
    retries: tuning.jobCheckRetries, backoffMs: tuning.jobCheckRetryBackoffMs, sleep,
  });
  const hostExecutor = options.hostExecutor ?? ((deps: HostExecutorDeps) => new HostExecutor(deps));
  const executor = options.executorFactory?.(broker) ?? hostExecutor({
    config: { ...config, naxCommand }, shownNaxCommand: config.naxCommand,
    git, log, nowMs: () => now().getTime(), sleep, credentials: broker, approvals, jobCheck, rulesCheck, privatePaths, capabilities: () => reporter.latest(),
    // review-1118 US-001: test-only; unset in production, where a job clones over https only.
    allowLocalCloneUrls: options.allowLocalCloneUrls === true,
    phaseMirrorRoot: join(home.dir, PHASE_MIRRORS_DIR),
    liveJobIds: () => new Set(journal.activeJobs().map((job) => job.jobId)),
  });
  const uploader: BundleUploader = {
    upload: (job, file, rebuild) => uploadWithRetry({
      upload: ({ jobId, leaseEpoch, file: f }) => client.uploadBundle({ jobId, leaseEpoch, filePath: f.path, sha256: f.sha256 }),
      rebuild, sleep, log,
    }, job.jobId, job.leaseEpoch, file),
  };
  // S2a §2.4 (plan D321, D328): one shipper for every job; only this transport talks to the server.
  const shipper = new LogShipper({
    transport: { putLog: (args) => client.putLog(args) },
    log, nowMs: () => now().getTime(), sleep, random: Math.random,
    tuning: { chunkBytes: tuning.logChunkBytes, maxInFlight: tuning.logMaxInFlight, putTimeoutMs: tuning.logPutTimeoutMs, backoffMaxMs: tuning.logBackoffMaxMs },
  });
  opened.push(() => shipper.close());
  // Fleet S5a §3: the thread host. `threadSessions` is the session factory (or a test's fake); the native
  // models a session may name come from the nax home, filtered by the last capability report.
  const sessions = naxMode ? (options.threadSessions ?? new ThreadSessionFactory(threadSessionFactoryOptions({
    homeDir: home.dir, naxHome: config.naxHome, privatePaths,
    nativeModels: threadNativeModels(config.naxHome, () => reporter.latest()),
    selfCommand: self,
    processes: ownedProcesses,
    acpModelVariants: options.acpModelVariants,
  }))) : undefined;
  const threads: ThreadRunSetup | undefined = sessions ? {
    host: {
      sessions, worktrees,
      credentials: broker, repoCredentials: broker, git, homeDir: home.dir, workspaceRoot: config.workspaceRoot,
      // Fleet S5b §1: the session's koda tool proxies reach the API through this client; nothing else leaves the runner.
      kodaTools: { call: (args) => client.callKodaTool(args) },
      // US-012: a turn's images are read through the API, fenced by this job's lease epoch like every other runner write.
      threadImages: { fetch: (args) => client.getThreadImage(args) },
      // mock-publish: a publish reads the approved mocks through the same fenced client.
      threadMocks: { fetch: (args) => client.getThreadMock(args) },
      // US-012: `koda_open_worktree` opens a worktree through the API's runner route, fenced by the same lease.
      openThreadWorktree: (args) => client.openThreadWorktree(args),
      // US-004: a session's spec drafts go to the API's runner route, fenced by the same lease.
      uploadThreadSpecVersion: (args) => client.uploadThreadSpecVersion(args),
      // US-005: report a refused local spec through the same authenticated, lease-fenced route.
      reportThreadSpecRefusal: (args) => client.reportThreadSpecRefusal(args),
      // review-1118 US-001: test-only, the same value the executor got.
      allowLocalCloneUrls: options.allowLocalCloneUrls === true,
    },
    tuning,
  } : undefined;
  const supervisor = new Supervisor({
    journal, executor, mutex, uploader, log, now, sleep,
    tuning: {
      statusPollMs: tuning.statusPollMs, killGraceMs: tuning.killGraceMs, ackPollMs: tuning.ackPollMs, uploadAckWaitMs: tuning.uploadAckWaitMs, logDrainTimeoutMs: tuning.logDrainTimeoutMs,
      configJobTimeoutMs: tuning.configJobTimeoutMs, configHeartbeatMs: tuning.configHeartbeatMs,
    },
    readoptHeartbeatMs: tuning.readoptHeartbeatMs,
    logs: shipper,
    configEdits: { fetch: (jobId, leaseEpoch) => client.getConfigEdit(jobId, leaseEpoch) },   // S3 §3
    // Fleet S5a §3: only a nax-mode runner hosts threads — a runner.json capabilities block cannot report
    // threadBackends, so its THREAD rows fail `backend_unavailable` in the supervisor.
    ...(threads ? { threads } : {}),
  });
  opened.push(() => { supervisor.shutdown(); });
  /**
   * US-001: an ABANDON's ack is offered when its retirement's outcome is durable. The loop is wired once it exists,
   * so the ack rides a later request instead of being lost.
   */
  const deferredAck: { sink: (ack: CommandAck) => void } = { sink: () => undefined };
  const handler = new CommandHandler({
    journal, supervisor, workspaceRoot: config.workspaceRoot, log, now, approvals,
    // review-1118 US-001: test-only; a real runner's ASSIGN must carry an https clone URL.
    allowLocalCloneUrls: options.allowLocalCloneUrls === true,
    onDeferredAck: (ack) => { deferredAck.sink(ack); },
  });

  let stopReason: StopReason | null = null;
  let wakeLoop = (): void => undefined;
  let stopForRestart = (): void => undefined;
  /**
   * operator-actions US-008: koda asked this runner to restart, and the loop reported it after the commands of the
   * same answer were handled. The daemon decides whether it may. It may not when it is not supervised — a runner
   * started by hand would stay down — nor while it holds a job a restart would strand: one neither done nor in a
   * terminal state with no cancel recorded. The API checked before it asked, but the request takes a round trip and
   * a job may have arrived in between. A refusal is one warning; the request is not tried again.
   */
  let restartRefused: string | null = null;
  const refuseRestart = (reason: string): void => {
    if (restartRefused === reason) return;
    restartRefused = reason;
    log.warn(`refusing to restart: ${reason}`);
  };
  /**
   * Review B9: the jobs a restart would strand. The question is asked twice — when koda's request arrives, and again
   * right before the restart is committed — because the commit waits for the stop work the same answer accepted and
   * the sync loop goes on taking work through that wait.
   */
  const strandedJobs = () => journal.activeJobs().filter((job) => job.doneAt === null && !isTerminalState(job.state) && job.cancelRequestedAt === null);
  let restarting = false;
  const restart = (): void => {
    if (restarting) return;
    if (options.supervised !== true) {
      refuseRestart('this runner is not supervised, so it would stay down');
      return;
    }
    const stranded = strandedJobs();
    if (stranded.length > 0) {
      refuseRestart(`holding ${stranded.length} job(s) that a restart would strand: no cancel was recorded`);
      return;
    }
    restarting = true;
    log.warn('koda asked for a restart; stopping so a service manager starts this runner again');
    // Review B6: one answer can carry both a leftover stop and the restart. koda consumed the one-shot stop
    // request with that answer, while the shutdown closes the watch, drops its queued passes and fences every
    // signal: a restart that started at once would discard stop work this runner accepted. The passes end first.
    void leftoverWatch.idle().then(() => {
      // Review B9: the check above is a whole stop pass old by now, and the loop went on advertising capacity and
      // taking assignments while the accepted work drained. A job that arrived in that window is one the restart
      // would strand, so the journal is read again here and the restart is refused instead of committed. Nothing
      // was stopped or dropped yet: the runner simply goes on.
      const arrived = strandedJobs();
      if (arrived.length > 0) {
        restarting = false;
        refuseRestart(`holding ${arrived.length} job(s) that a restart would strand: assigned while this runner drained the work it accepted`);
        return;
      }
      stopReason = { kind: 'restart', message: 'koda asked for a restart' };
      stopForRestart();
    });
  };
  const reprobe = async (): Promise<void> => {
    try {
      if (await reporter.refresh()) wakeLoop();
    } catch (error) {
      // D102, Review focus 3: nax upgraded or removed under a running daemon; the last report stays.
      log.warn('capability probe failed; keeping the last report', { error: errorMessage(error) });
    }
  };
  const loop = new SyncLoop({
    client, journal, bootId, daemonVersion: DAEMON_VERSION,
    // Fleet S5a B1-R1: a THREAD job holds no nax slot; the server counts thread slots.
    // Review B9: a restart that waits for accepted stop work advertises no slot, so koda stops offering work for the
    // wait; the journal is read again right before the restart is committed, so a job that slipped in still wins.
    freeSlots: () => (restarting ? 0 : freeSlots(capacity.capacity, journal.activeCountExcluding('THREAD'))),
    capabilityReport: () => reporter.report(),
    onCapabilitiesSent: (hash) => reporter.markSent(hash),
    handleCommands: (commands) => handler.handle(commands),
    // US-001: the epochs of a job the server does not know are retired in the background; the poll goes on.
    abandonUnknown: (jobIds) => { for (const id of jobIds) supervisor.retireUnknown(id); },
    tokenRequests: () => tokens.requests(Date.now()),
    // US-008: the provider keys a job's model calls are waiting for, and the server's answer, applied at once.
    providerRequests: () => providerKeys.requests(),
    onProviderKeys: (requested, granted, errors) => {
      providerKeys.apply(requested, granted, errors);
      for (const error of errors) log.warn('provider key refused', { jobId: error.jobId, providerId: error.providerId, reason: error.reason });
    },
    variableRequests: () => jobVariables.requests(),
    onJobVariables: (requested, granted, errors, unknownJobIds, keysPresent) => {
      jobVariables.apply(requested, granted, errors, unknownJobIds, keysPresent);
      for (const error of errors) log.warn('job variables refused', { jobId: error.jobId, reason: error.reason });
    },
    maskedValueRequests: () => maskedValues.requests(),
    onMaskedValues: (requested, values, errors, unknownJobIds, keysPresent) => {
      maskedValues.apply(requested, values, errors, unknownJobIds, keysPresent);
      for (const error of errors) log.warn('masked value refused', { jobId: error.jobId, reason: error.reason });
    },
    ...threadSyncDeps(supervisor),
    onArchivedThreads: (ids) => { archivedThreadIds = [...ids]; },
    // Review B4: merge each sync's page into the worktrees the prune pass will evaluate, so a page the API has
    // already rotated past is not lost before a pass sees it. The list is remembered separately so that a response
    // without the field keeps the previous one instead of emptying the retained worktrees.
    onDoneWorktrees: (list) => {
      lastOffered = [...list];
      for (const worktree of list) doneWorktrees.set(doneWorktreeKey(worktree), worktree);
    },
    housekeeping: housekeepingReport,
    leftovers: leftoverWatch,
    onReprobe: () => { void reprobe(); },
    onRestart: restart,
    onStopLeftovers: (jobIds) => leftoverWatch.stop(jobIds),
    onTokens: (requested, granted, errors) => {
      tokens.apply(requested, granted, errors, Date.now());
      for (const error of errors) log.warn('git token refused', { jobId: error.jobId, reason: error.reason });
    },
    onStop: (reason) => {
      stopReason = reason;
      log.error(reason.kind === 'protocol' ? 'server does not support this runner protocol; stopped' : 'server rejected the runner key; stopped', { message: reason.message });
    },
    log, sleep, random: Math.random, nowMs: () => performance.now(), minGapMs: tuning.syncMinGapMs,
  });
  wakeLoop = () => loop.wake();
  stopForRestart = () => { loop.stop(); };
  deferredAck.sink = (ack) => { loop.queueAck(ack); };
  const stopNeedListener = tokens.onNeed(() => loop.wake());
  const stopThreadIdleListener = wireThreadIdleWake(supervisor, loop);
  const stopProviderKeyNeedListener = providerKeys.onNeed(() => loop.wake());   // US-008: a new request wakes the poll
  const stopJobVariableNeedListener = jobVariables.onNeed(() => loop.wake());
  const stopMaskedValueNeedListener = maskedValues.onNeed(() => loop.wake());
  const running = loop.run().then((): StopReason | 'stopped' => stopReason ?? 'stopped');
  opened.push(async () => {
    stopNeedListener();
    stopThreadIdleListener();
    stopProviderKeyNeedListener();
    stopJobVariableNeedListener();
    stopMaskedValueNeedListener();
    loop.stop();
    await running;
  });

  // One outstanding invocation of each filesystem task. Clearing an interval prevents future
  // ticks, but its last invocation can still be copying the log or pruning a mirror.
  const housekeeping = new Map<() => Promise<void>, Promise<void>>();
  const pendingHomeWork = (): Promise<void>[] => {
    const pending = [...housekeeping.values(), ...worktrees.pending()];
    const transcript = sessions?.pendingTranscripts?.();
    if (transcript) pending.push(transcript);
    return pending;
  };
  const runHousekeeping = (task: () => Promise<void>): void => {
    if (housekeeping.has(task)) return;
    const done = task()
      .catch((error: unknown) => { log.warn('runner housekeeping failed', { error: errorMessage(error) }); })
      .finally(() => { housekeeping.delete(task); });
    housekeeping.set(task, done);
  };
  housekeeping.set(pruneThreadAssets, startupPrune.finally(() => { housekeeping.delete(pruneThreadAssets); }));
  const pruneJobDirs = () => pruneJobs(journal, config, log);
  const timers = [
    setInterval(() => { void capacity.refresh(); }, tuning.capacityRefreshMs),
    setInterval(() => { runHousekeeping(pruneJobDirs); runHousekeeping(pruneThreadAssets); }, tuning.pruneIntervalMs),
    setInterval(() => { void reprobe(); }, tuning.capabilityProbeMs),
    setInterval(() => { runHousekeeping(rotateLog); }, tuning.runnerLogCheckMs),
    // operator-leftovers US-005: the watch coalesces overlapping looks itself, so no bookkeeping is needed here.
    setInterval(() => { void leftoverWatch.look(); }, tuning.leftoverLookMs),
  ];
  for (const timer of timers) timer.unref();
  const stopTimers = (): void => { for (const timer of timers) clearInterval(timer); };
  opened.push(async () => {
    stopTimers();
    housekeepingAbort.abort();
    await Promise.all(housekeeping.values());
  });

  let stopping: Promise<void> | null = null;
  let crashed = false;
  const stop = (): Promise<void> => {
    if (crashed) return stopping ?? Promise.resolve();
    stopping ??= (async () => {
      stopTimers();
      housekeepingAbort.abort();   // #702 R-M1: a prune pass in flight stops at its next item rather than finishing
      loop.stop();
      stopNeedListener();
      stopThreadIdleListener();
      stopProviderKeyNeedListener();
      stopJobVariableNeedListener();
      stopMaskedValueNeedListener();
      await running;
      supervisor.shutdown();
      await shipper.close();
      approvals.stopAll();   // no new asks are accepted while runs drain; READOPT re-binds on the next boot
      await broker.closeAll();   // D90: sockets close; a prepare waiting for its first token ends now instead of in 120 s
      // D67: a halted run ends at its next check, or when its current executor call returns. The journal must outlive it.
      const notice = setTimeout(() => log.warn('waiting for halted job runs to end before closing the journal'), SHUTDOWN_NOTICE_MS);
      try {
        await supervisor.idle();
        // US-001: the command-outcome writers settle too: a retiring ABANDON writes its outcome after its cleanup,
        // and that write must reach the journal before the journal closes.
        await handler.idle();
        await Promise.all(pendingHomeWork());
      } finally {
        clearTimeout(notice);
      }
      restoreProcessRecording();   // #518: every session has closed; a later spawn is no thread backend's
      // operator-leftovers US-005: no look is left running over a journal that is about to close.
      await leftoverWatch.close();
      journal.close();
      // US-001: the home is held through the last journal writer, and only then released. A stop repeated on this
      // retired handle is a no-op above, so it can never release a successor's ownership.
      ownership.release();
    })();
    return stopping;
  };
  /** D40, D67: the in-process stand-in for `kill -9` of the daemon. Nothing is drained and no child is signalled. */
  const crash = (): void => {
    if (crashed || stopping) return;
    crashed = true;
    stopTimers();
    housekeepingAbort.abort();   // branch review M1: a pass in flight stops at its next item, as on stop()
    loop.stop();
    stopNeedListener();
    stopThreadIdleListener();
    stopProviderKeyNeedListener();
    stopJobVariableNeedListener();
    stopMaskedValueNeedListener();
    supervisor.shutdown();   // a real kill ends every run; in one process they must at least stop emitting
    void shipper.close();   // a killed daemon's uploads die with it; the next daemon resumes at the server's size (R3)
    approvals.stopAll();   // a killed daemon's listeners die with it; READOPT re-binds on the next boot
    void broker.closeAll();   // D90: a killed daemon's listeners die with it; the files stay (the next daemon replaces them)
    restoreProcessRecording();   // #518: the ledger rows stay for the next daemon to reap; only this process stops recording
    void leftoverWatch.close();   // US-005: not waited for, so a killed daemon's look ends at its listing at once
    journal.close();
    // A real process death stops its housekeeping. The in-process stand-in keeps the
    // lock for any filesystem operation already submitted, even though its journal has closed.
    const pending = pendingHomeWork();
    if (pending.length === 0) ownership.release();
    else stopping = Promise.all(pending).then(() => ownership.release());
  };
  return { bootId, journal, supervisor, stopped: running, stop, crash, reprobe, inheritedJobIds: runner.inheritedJobs };
}
