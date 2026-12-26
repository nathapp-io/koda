import { randomUUID } from 'node:crypto';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { validateImageAttachments, type AgentSession, type EmbedderTool, type SendInput, type SessionEvent } from '@nathapp/nax-agent';
import { THREAD_LIMITS, type ChatThreadKind, type StateEventPayload, type ThreadAssign, type ThreadCommandType, type ThreadImageRef, type ThreadMockSkipReason, type ThreadPublishedPr } from '@nathapp/fleet-protocol';
import type { RepoCredentialProvider } from '../credentials/broker';
import { buildProjectCodeTools, type ProjectCodePin } from './project-code/code-tools';
import { projectCodeDirFor, refreshMirror } from './project-code/mirror-store';
import { sanitizeDiagnostic } from '../diagnostics';
import { withoutCredentialVars } from '../credentials/credential-env';
import { errorMessage } from '../errors';
import { trackedRun } from '../executor/config-job/subprocess';
import type { ProcResult } from '../executor/config-job/types';
import type { Git } from '../executor/git';
import type { JobRow } from '../journal/types';
import type { Logger } from '../logger';
import type { Sleep } from '../time';
import type { DrainResult, LogShipping, ThreadLogJob } from '../logs/types';
import { assertSegment, jobDirFor, repoDirFor } from '../paths/safe-segment';
import { JobEvents } from '../supervisor/job-events';
import type { JobRunDeps, RunStart } from '../supervisor/job-run';
import type { RepoMutex } from '../supervisor/repo-mutex';
import { publishThreadDocs, type PublishThreadDocsInput } from './thread-publish';
import { publishThreadPullRequest, type ThreadPrRepo, type ThreadPullRequestInput, type ThreadPrCredentials } from './thread-publish-pr';
import { threadVariablesFor } from './thread-variables';
import { ThreadLivePublish, publishInputMutex, type ThreadPublishRequest, type ThreadPublishTarget, type ThreadTargetResolution } from './thread-live-publish';
import { runThreadAction, threadActionTarget, type ThreadDiscardInput, type ThreadDiscardResult } from './thread-action-run';
import { isTerminalState } from '../supervisor/transitions';
import { ensureSkills as defaultEnsureSkills, type EnsureSkillsOptions } from './skill-fetch';
import type { OpenThreadSessionOptions, SessionMcp, SessionMcpComposer, ThreadProviderKeys, ThreadWebInput } from './session-factory';
import type { ThreadWorktreeLease, ThreadWorktreeOwners } from './thread-worktree-owners';
import { ThreadEventWriter } from './thread-event-writer';
import { ESTIMATE_PROVIDERS, estimateUsageCost, loadBundledCatalog, resolveEstimateRates } from './cost-estimate';
import type { Catalog, Pricing } from '@nathapp/nax-ai';
import { prepareThreadWorktree as defaultPrepareThreadWorktree, type PrepareThreadWorktreeInput } from './thread-worktree';
import {
  ThreadSpecUploader, THREAD_SPEC_UPLOAD_CLOSE_MS, type ReportThreadSpecRefusalFn, type ThreadSpecTarget, type UploadThreadSpecVersionFn,
} from './thread-spec-upload';
import { prepareProjectWorktrees, ProjectWorktreeSet, type PreparedProjectWorktrees, type ProjectWorktreeFailure } from './project-worktrees';
import { stampProjectWorktreeUse } from './thread-worktree';
import { threadProjectDir, threadScratchDir } from './thread-paths';
import { cleanThreadImageRefs } from './image-refs';
import { IMAGES_UNSUPPORTED_REASON, prepareTurnImages, type ThreadImageFetcher } from './images/thread-images';
import { threadMockSource, type ThreadMockFetcher } from './mocks/thread-mock-sync';
import { buildKodaToolProxies, type KodaToolCaller } from './tools/koda-proxies';
import { buildProjectThreadTools, buildThreadTools } from './tools';
import type { OpenWorktreeToolContext, OpenThreadWorktreeFn } from './tools/open-worktree';
import { moveThreadRecord, recordsFailure, ThreadRecordsError } from './thread-records';
import { createThreadExposureStore, type ThreadExposureStore } from './web/exposure-store';
import { prepareThreadWeb, trackThreadWeb, type TrackedThreadWeb, type ThreadWebOpened } from './web/thread-web-run';
import { WebReviewBindings, enrichApproval, readWebTrust, refuseGrant } from './web/web-review';
import type { WebExposure } from '@nathapp/nax-agent/web';
import { buildJobMcpInput, type RepoMcpReader } from './mcp/job-mcp-input';
import { expandMcpMentions, prepareMcpPrompt } from '@nathapp/nax-agent/mcp';
import type { ThreadMcpInput } from './mcp/session-mcp';

/** The thread stream file, inside the job's own `.jobs/<jobId>` directory. */
export const THREAD_EVENTS_FILE = 'thread-events.jsonl';

const PROJECT_CODE_FETCH_CONCURRENCY = 3;

/**
 * A seam input re-spelled as an anonymous object type. An interface carries no implicit index signature, so a
 * seam typed with the interface itself refuses a test double whose parameter is `Record<string, unknown>`; the
 * shape is unchanged — every property keeps its type.
 */
type Seam<T> = { [K in keyof T]: T[K] };

export type ThreadWorktreeInput = Seam<PrepareThreadWorktreeInput>;
export type ThreadSkillsInput = Seam<EnsureSkillsOptions>;
export type ThreadOpenInput = Seam<OpenThreadSessionOptions>;
export type ThreadLogInput = Seam<ThreadLogJob>;
export type ThreadPublishInput = Seam<PublishThreadDocsInput>;
export type ThreadPublishResult =
  | {
    ok: true; sha: string; paths: string[]; ignored: string[]; specPresent: boolean; specSha256?: string; pr?: ThreadPublishedPr;
    mockSetSha256?: string; mockSkip?: ThreadMockSkipReason;
  }
  | { ok: false; reason: string; detail?: string };

/**
 * US-013: what a session's start announces about the worktree it could not refresh. A REPO thread has one worktree
 * and reports `stale`; a PROJECT session names the worktrees whose preparation reported `stale`, and none at all
 * writes no key.
 */
export interface ThreadStartStale {
  readonly stale?: boolean;
  readonly staleRepoIds?: readonly string[];
}

/**
 * US-013: the worktree and branch one PR step runs for. `repo` is set for a PROJECT worktree — its own repository,
 * its own base branch and its own token — and absent for a REPO thread's worktree, which uses the job's repository.
 */
export interface ThreadPublishPrTarget {
  readonly worktree: string;
  readonly feature: string;
  readonly repo?: ThreadPrRepo;
}

/**
 * US-010: how long one gh / glab call of the PR step may run. Long enough for a forge round trip, short enough that a
 * hung tool cannot hold a session's publish open for the job's whole lifetime.
 */
export const THREAD_PR_TIMEOUT_MS = 120_000;

/**
 * The seams answer what the B3a functions answer, except that a refusal `reason` is a plain string: the run
 * reports it verbatim in the row's FAILED event, and a test double that widens it (`reason: string`) fits.
 */
export type ThreadPrepareResult =
  | { ok: true; worktree: string; tipSha: string; stale?: boolean }
  | { ok: false; reason: string };

export type ThreadSkillsResult = { ok: true } | { ok: false; reason: string };

/** What `open` answers, widened the same way. */
export type ThreadOpenResult =
  | { ok: true; session: AgentSession; resumed: boolean; resolvedModel?: string; web?: ThreadWebOpened; mcp?: SessionMcp }
  | { ok: false; reason: string };

/** `ThreadSessionFactory`'s `open`, with its input re-spelled through `Seam`. */
export interface ThreadSessionOpener {
  open(input: ThreadOpenInput): Promise<ThreadOpenResult>;
}

/** What a thread run needs from the runner-wide log shipper: `LogShipping` with its job input re-spelled through `Seam`. */
export type ThreadLogShipping = Omit<LogShipping, 'register'> & { register(job: ThreadLogInput): void };

/** What a thread run needs from the daemon (daemon.ts). */
export interface ThreadHostDeps {
  readonly sessions: ThreadSessionOpener;
  readonly worktrees?: ThreadWorktreeOwners;
  /**
   * US-013: the job's git credentials, and — when the broker wires them — a named repository's, which a PROJECT
   * worktree's PR step acquires for that worktree's own repository.
   */
  readonly credentials: ThreadPrCredentials;
  readonly repoCredentials?: RepoCredentialProvider;
  readonly refreshMirror?: typeof refreshMirror;
  readonly git: Git;
  /** RunnerHome.dir: the skill cache lives in `<homeDir>/skills`, the worktrees in `<homeDir>/threads`. */
  readonly homeDir: string;
  readonly workspaceRoot: string;
  /** B3a's `prepareThreadWorktree`; a test supplies its own. */
  readonly prepareWorktree?: (input: ThreadWorktreeInput) => Promise<ThreadPrepareResult>;
  /** B3a's `ensureSkills`; a test supplies its own. */
  readonly ensureSkills?: (input: ThreadSkillsInput) => Promise<ThreadSkillsResult>;
  /**
   * thread-mcp US-015: US-011's `readRepoMcp`, which reads the repository's `.nax/config.json` and `.nax/mcp-lock.json`
   * at the ASSIGN's base ref. Absent, production's own runs; a test supplies its own.
   */
  readonly readRepoMcp?: RepoMcpReader;
  /** An alternate publisher must check `publishedLineFits` before committing; the writer's size guard only runs afterwards. */
  readonly publish?: (input: ThreadPublishInput) => Promise<ThreadPublishResult>;
  /**
   * US-010: the push-and-draft-PR step, run after a publish that asked for a PR. Absent, production's own
   * `publishThreadPullRequest` runs; a spec supplies its own so it can watch the step and its inputs.
   */
  readonly publishPullRequest?: (input: ThreadPullRequestInput) => Promise<ThreadPublishedPr>;
  readonly discard?: (input: ThreadDiscardInput) => Promise<ThreadDiscardResult>;
  /**
   * US-011: the thread's exposure store. Production creates the one over `<homeDir>/thread-records/<threadId>/transcript`;
   * a spec supplies its own so it can hold a write open and see whether the run really awaits the flush.
   */
  readonly exposureStore?: (homeDir: string, now: () => Date, warn: (message: string) => void) => ThreadExposureStore;
  /** The skills remote's base URL; the default fetches from `https://github.com`. */
  readonly skillOrigin?: string;
  /**
   * Fleet S5b US-006: the API's koda tools, proxied into a session whose ASSIGN carries `thread.kodaTools`.
   * Absent, the session keeps the kind's own tools and reaches no koda data.
   */
  readonly kodaTools?: KodaToolCaller;
  /**
   * review-1118 US-001: test-only. Passed to the worktree prepare, which hands it to `ensureClone`, so a spec's
   * `file://` origin can be cloned. Production leaves it unset: a thread clones over https only.
   */
  readonly allowLocalCloneUrls?: boolean;
  /**
   * US-012: the image transport a turn's images are read through. `daemon.ts` wires it over
   * `ServerClient.getThreadImage`. Absent, a turn that carries images is refused rather than sent without them.
   */
  readonly threadImages?: ThreadImageFetcher;
  /**
   * mock-publish: the transport a publish reads the approved mocks through. `daemon.ts` wires it over
   * `ServerClient.getThreadMock`. Absent, a publish that was sent a set reports `fetch_failed`.
   */
  readonly threadMocks?: ThreadMockFetcher;
  /**
   * US-012: the open-worktree route of this runner's server, which `koda_open_worktree` calls. `daemon.ts` wires it
   * over `ServerClient.openThreadWorktree`; absent, a PROJECT session is offered no way to open a worktree.
   */
  readonly openThreadWorktree?: OpenThreadWorktreeFn;
  /**
   * US-004: the spec-version route of this runner's server. `daemon.ts` wires it over
   * `ServerClient.uploadThreadSpecVersion`; absent, no spec pass runs at all.
   */
  readonly uploadThreadSpecVersion?: UploadThreadSpecVersionFn;
  /** US-005: optional refusal-report route; older hosts continue uploading without it. */
  readonly reportThreadSpecRefusal?: ReportThreadSpecRefusalFn;
  /** Optional catalog seam for thread usage estimates; production defaults to the bundled catalog. */
  readonly costCatalog?: () => Promise<Catalog>;
}

export interface ThreadRunTuning {
  readonly threadIdleMs: number;
  readonly threadHeartbeatMs: number;
  readonly threadWakeGapMs: number;
  readonly threadSearchTimeoutMs: number;
  readonly threadSkillFetchTimeoutMs: number;
  readonly projectCodeFetchTimeoutMs?: number;
  readonly logDrainTimeoutMs: number;
  /**
   * B3b: how long a wait on a hung `session.close()` gets before the run gives up on it. Review-1125 finding 9: the
   * run's own close arms one budget from it, spends it first on the cancelled turn and then waits only its remainder.
   */
  readonly threadCloseTimeoutMs: number;
  /**
   * Fleet S5b US-006 (review B3): how often, and for how long, a proxied koda tool call waits for the server to
   * ack the job's RUNNING event before it calls the API; a call still unacked when the wait ends is not sent (review
   * B3, D-6). 0 waits for nothing and forwards every call. `src/daemon/tuning.ts` carries the
   * daemon's values; only tests override them.
   */
  readonly threadRunningAckPollMs: number;
  readonly threadRunningAckWaitMs: number;
  /** Passed to the writer; default `THREAD_STREAM_LIMITS.streamMaxBytes`. Tests lower it. */
  readonly streamMaxBytes?: number;
}

export interface ThreadRunSetup {
  readonly host: ThreadHostDeps;
  readonly tuning: ThreadRunTuning;
}

/**
 * REPO preparation receives the mutex; PROJECT code refreshes use it only under `project-code:<repoId>`
 * keys. The seam is `acquire`, and `logs` is `LogShipping` with its job input re-spelled (`Seam`).
 */
export type ThreadRunDeps =
  Pick<JobRunDeps, 'journal' | 'log' | 'now' | 'sleep'>
  & {
    readonly mutex: Pick<RepoMutex, 'acquire'> & Partial<Pick<RepoMutex, 'isLocked'>>;
    readonly logs: ThreadLogShipping;
    /**
     * US-003: called at the end of `armIdle`, once the idle timer is armed — never on its early return — so a
     * listener that reads `idleSince` already sees this run counted. Absent, the run arms no differently.
     */
    readonly onIdle?: () => void;
  }
  & ThreadRunSetup;

export type ThreadCommandOutcome = { result: 'ok' | 'rejected'; detail?: string };

/** B3b-R3: the reasons a live thread run closes itself with; the first one that arrives wins. */
type ThreadCloseReason = 'idle' | 'closed' | 'cost_cap' | 'stream_cap' | 'cancelled';

/** The one reason a turn's own failure ends the run with. */
const SESSION_ERROR = 'session_error';
const MODEL_UNAVAILABLE = 'The provider rejected this model. Choose another model or update the runner’s model adapter.';

/** Some ACP versions forward a provider rejection as a warning and JSON instead of a turn error. */
function rejectedModel(event: Extract<SessionEvent, { type: 'turn_end' }>, backend?: ThreadAssign['backend']): boolean {
  if (event.status === 'errored' && event.error?.code === 'model_not_found') return true;
  if (backend?.kind !== 'acp' || backend.agent !== 'codex') return false;
  const text = event.status === 'errored' ? event.error?.message : event.output;
  if (typeof text !== 'string' || text.length > 16384 || !text.includes('model_not_found')) return false;
  const start = text.indexOf('{');
  if (start < 0) return false;
  // Never treat ordinary assistant prose or an example JSON object as an instruction to close.
  if (event.status !== 'errored' && !text.slice(0, start).trim().startsWith('Warning: Model metadata for')) return false;
  try {
    const data = JSON.parse(text.slice(start));
    return data?.type === 'error' && data.status === 400 && data.error?.code === 'model_not_found'
      && data.error.subreason === 'model_not_in_accessible_catalog';
  } catch {
    return false;
  }
}

/** What a turn sends: the text alone (`input` undefined), the text with the images it may read, or nothing at all
 * because the run stopped before the turn could be planned. */
type TurnSendPlan =
  | { readonly ok: true; readonly input?: SendInput }
  | { readonly ok: false; readonly reason: string }
  | { readonly stopped: true };

/** The ask transport's request-id rule: 1..200 printable ASCII characters. */
const REQUEST_ID_RE = /^[\x20-\x7e]{1,200}$/;

/** Review B3: the same generous scan bound `JobRun` uses for its ack waits — the RUNNING event is never far from the tail. */
const PENDING_SCAN_LIMIT = 100_000;

/** Review B3 (D-6): the unavailable answer for a proxied call that was not sent because RUNNING was never acked. Same shape as the proxy layer's own unavailable answers. */
const UNAVAILABLE_NOT_RUNNING = 'koda tool unavailable: job is not running yet';

/** A string of at most `messageMaxBytes` UTF-8 bytes — the bound the API applies to a message and an answer. */
function isMessageText(value: unknown): value is string {
  return typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= THREAD_LIMITS.messageMaxBytes;
}

/** A safe path segment: the same rule every path built from server data goes through. */
function isSafeSegment(value: unknown): value is string {
  try {
    assertSegment('messageId', value);
    return true;
  } catch {
    return false;
  }
}

/** The `THREAD_INPUT` payload, or null when its text, id or optional image refs are unusable. */
function readInput(payload: unknown): { messageId: string; text: string; images?: ThreadImageRef[] } | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const { messageId, text, images } = payload as { messageId?: unknown; text?: unknown; images?: unknown };
  if (!isSafeSegment(messageId) || !isMessageText(text)) return null;
  if (images === undefined) return { messageId, text };
  const refs = cleanThreadImageRefs(images);
  return refs === null ? null : { messageId, text, images: refs };
}

/** The `THREAD_ANSWER` payload, or null when its request id and text/decision are unusable. */
function readAnswer(payload: unknown): { requestId: string; reply: { text: string } | { decision: 'allow' | 'deny' } } | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const { requestId, text, decision } = payload as { requestId?: unknown; text?: unknown; decision?: unknown };
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) return null;
  if (isMessageText(text)) return { requestId, reply: { text } };
  if (decision === 'allow' || decision === 'deny') return { requestId, reply: { decision } };
  return null;
}

/**
 * Fleet S5b 1d: a thread kind that owns no checkout and no project repositories — `PROJECT` and `WORKSPACE`.
 * Both run the same no-checkout session path. A PROJECT thread's PUBLISH and DISCARD (#675) never reach it: they
 * take the thread-action path on the worktree `targetRepoId` names.
 */
function isNoCheckoutKind(kind: ChatThreadKind | undefined): boolean {
  return kind === 'PROJECT' || kind === 'WORKSPACE';
}

/** How long a closing session lets the mock reads of its accepted publishes go on, all of them together. */
export const THREAD_MOCK_READS_CLOSE_MS = 60_000;

/**
 * Fleet S5a slice B3b: one THREAD job, from ASSIGN to cleanup. It is deliberately not a `JobRun` — a thread
 * spawns no nax, uploads no bundle and reaps no clone. Only PROJECT code mirror refreshes take the mutex
 * directly, under project-code keys. `start` resolves only once the run has ended: a terminal transition and its `markDone`, an abandon
 * or a halt. The Supervisor keeps the run in its map until then, so a command reaches it while it prepares,
 * runs or closes.
 */
export class ThreadJobRun {
  private readonly events: JobEvents;
  private writer: ThreadEventWriter | null = null;
  private session: AgentSession | null = null;
  private projectWorktreeUse: { readonly threadId: string; readonly repoIds: readonly string[] } | null = null;
  private livePublish: ThreadLivePublish | null = null;
  private halted = false;
  private readonly endWaiters: Array<() => void> = [];
  private ended = false;
  /** A turn's iteration is in flight: the idle timer is stopped and a close waits for it to end. */
  private turnRunning = false;
  private activeTurnId: string | null = null;
  /**
   * B3: the running turn's own abort, so `THREAD_STOP_TURN` ends that turn's image reads without touching the run —
   * the session stays open for the next input. Null while no turn runs; cleared with the turn slot.
   */
  private turnAbort: AbortController | null = null;
  private turnSettled: Promise<void> = Promise.resolve();
  private turnDone: (() => void) | null = null;
  /**
   * STEER-ENH-1: the steers this turn accepted whose `applied` has not settled yet, by message id. The turn's ending
   * reports the ones still here, and each entry records that its verdict is written so a settlement that arrives
   * afterwards — or the ending after a settlement — never writes a second line.
   */
  private readonly pendingSteers = new Map<string, { reported: boolean }>();
  /** The one-shot idle timer's abort, while it is armed. */
  private idleAbort: AbortController | null = null;
  private idleAt = 0;
  /** The heartbeat's abort, while it is armed. */
  private heartbeatAbort: AbortController | null = null;
  /**
   * The session close, started once per run by `halt`, `closeSession` or `closeHeldSession`. Every wait on it is
   * bounded by `threadCloseTimeoutMs`, so a close that timed out may still outlive the run.
   */
  private sessionClose: Promise<void> | null = null;
  /** B3b-R3: set synchronously when a close or a fail is requested; a later reason is ignored. */
  private closing = false;
  /** The close's reason and whether it failed the session. The first close wins; a later one is ignored. */
  private closeReason: ThreadCloseReason | typeof SESSION_ERROR = 'closed';
  private closeFailed = false;
  /** The one close owner: it starts once, and it waits for the startup window before it seals the stream. */
  private closeStarted = false;
  /**
   * The RUNNING-to-stream-ready window. It opens before the row goes RUNNING and closes when the stream is ready
   * (or when its setup failed), so a close that lands inside it waits for the stream instead of sealing none.
   */
  private startup: Promise<void> | null = null;
  private settleStartup: (() => void) | null = null;
  /** The window's failure: a stream that never came up owns the row, and the run fails with it. */
  private startupFailure: string | null = null;
  /**
   * Review-1125 finding 9: the run's one close budget, armed by `openCloseBudget` after the startup window and any
   * live publish. Settling the cancelled turn and then closing the session both spend it, so a turn that never
   * settles cannot hold the run past `threadCloseTimeoutMs`.
   */
  private closeDeadlineMs: number | null = null;
  /**
   * Review-1125 finding 9: the terminal stream line is written. From then on a turn that settles late writes nothing,
   * re-arms no timer, counts no spend and journals nothing — it is fenced, not merely unreferenced.
   */
  private terminalWritten = false;
  private readonly toolLifetime = new AbortController();
  /** The mock reads of live publishes. A plain close lets accepted publishes finish, so it outlives `toolLifetime`. */
  private readonly publishReads = new AbortController();
  private worktreeLease?: ThreadWorktreeLease;
  private readonly transcriptLifetime = new AbortController();
  /** Resolves on a halt, so a bounded close wait never outlives the daemon stop that made it pointless. */
  private haltWait: Promise<void> | null = null;
  private settleHalt: (() => void) | null = null;
  /**
   * US-011: the row whose provider keys this run serves. Kept here because `abandon` deletes the journal row before the
   * run ends, and the final release still needs the job it releases.
   */
  private providerKeyRow: JobRow | null = null;
  /** US-010: the thread's stored exposure, over the runner's home; opened on the first web-aware open. */
  private exposureStore: ThreadExposureStore | null = null;
  /** US-011: the opened web session's exposure, persisted until the session closes; null when the open had no web. */
  private trackedWeb: TrackedThreadWeb | null = null;
  /** US-011: the flush `stopTrackedWeb` started, kept so a synchronous halt's caller can still await it. */
  private trackedWebStop: Promise<void> | null = null;
  /** thread-web-trust US-002: the active native exposure and the approval reviews bound to this session's requests. */
  private nativeExposure: WebExposure | null = null;
  private readonly reviewBindings = new WebReviewBindings();
  /**
   * thread-mcp US-015: the pool the opened session's MCP providers run on. The session owns it, so the run takes it
   * over as soon as the open answers and closes it on every path that ends the session — `startSessionClose` does the
   * closing, which is why it is cleared there and not before.
   */
  private sessionMcp: SessionMcp | null = null;
  /** US-011: session-scoped MCP access handles for subsequent composer turns. */
  private sessionMcpComposer: SessionMcpComposer | null = null;
  /** Cost is the sum of `usage.costUsd` over the whole job (a `turn_end.costUsd` repeats its turn's usage). */
  private spent = 0;
  private maxCostUsd = Number.POSITIVE_INFINITY;
  private estimateRates: Pricing | null = null;
  /** The resolved Auto model belongs to this session only, never the thread's requested backend. */
  private resolvedModel?: string;
  /** US-004: this session's spec uploader, and null when the host wired no upload route. */
  private specUploader: ThreadSpecUploader | null = null;

  private readonly deps: ThreadRunDeps;
  readonly jobId: string;
  readonly leaseEpoch: number;

  constructor(deps: ThreadRunDeps, jobId: string, leaseEpoch: number) {
    this.deps = deps;
    this.jobId = jobId;
    this.leaseEpoch = leaseEpoch;
    this.events = new JobEvents(this.deps.journal, this.jobId, this.leaseEpoch, this.deps.log);
  }

  private row(): JobRow | null {
    return this.deps.journal.getJob(this.jobId, this.leaseEpoch);
  }

  private cancelRequested(): boolean {
    return this.row()?.cancelRequestedAt != null;
  }

  private skillsRoot(): string {
    return join(this.deps.host.homeDir, 'skills');
  }

  /**
   * US-010: this job's PR step, shared by both publish paths. A cancel or a halt ends the step's tool call, and the
   * step itself (US-008) re-acquires the credentials session setup released before the job ever ran. US-013: the
   * step runs for the worktree and branch the publication named, and for a PROJECT worktree its own repository.
   */
  private prStep(row: JobRow, thread: ThreadAssign, target: ThreadPublishPrTarget): (prBody: string) => Promise<ThreadPublishedPr> {
    return threadPrStep({
      host: this.deps.host,
      log: this.deps.log,
      sleep: this.deps.sleep,
      nowMs: () => this.deps.now().getTime(),
      isCancelled: () => this.cancelRequested() || this.halted,
    }, row, thread, target);
  }

  async start(from: RunStart): Promise<void> {
    // Retain the cleanup identity before a crash can close the journal while the turn is still settling.
    const cleanupRow = this.row();
    try {
      await this.run(from);
    } catch (error) {
      await this.failSafe(error);
    } finally {
      this.toolLifetime.abort();
      this.transcriptLifetime.abort();
      this.publishReads.abort();
      // A halt releases the turn immediately. A publish already changing the shared worktree still owns it.
      await this.livePublish?.wait();
      this.worktreeLease?.release();
      // Every exit gives up the job's log streams, including a halt, an abandon and a failure whose own recording failed.
      this.deps.logs.stopJob(this.jobId, this.leaseEpoch);
      // US-011: and the session's exposure, which is flushed here for every exit — a failSafe, an abandon, or a close
      // that gave up waiting. The session close owns it in the ordinary case, so this is usually a no-op.
      await this.stopTrackedWeb();
      // US-011: and its provider-key socket. It outlives the git socket by design (a model call needs it to the last
      // turn), so it is released here rather than with the checkout — after a still-pending `open` has settled, which
      // is what closes a lookup that raced an abandon. `abandon` releases it too; a second release on a socket that is
      // already gone is a no-op, and the retained row keeps this cleanup working after `abandon` deleted the journal row.
      await this.releaseProviderKeys(cleanupRow);
    }
  }

  private async run(from: RunStart): Promise<void> {
    const row = this.row();
    if (row === null || row.doneAt !== null) return;   // abandoned before the run picked the row up
    if (from === 'watch' || from === 'finish') {
      // A session dies with the daemon that held it: there is nothing to resume.
      await this.failSafe(new Error('a thread job cannot be resumed'));
      return;
    }
    const thread = row.assign.thread;
    if (thread === undefined) {
      await this.failSafe(new Error('thread assignment missing'));
      return;
    }
    if (this.stopped()) return;
    if (this.deps.host.worktrees) {
      this.worktreeLease = await this.deps.host.worktrees.acquire(thread.threadId, this.toolLifetime.signal);
      if (this.stopped()) return;
    }
    if (!(await this.recordsInPlace(thread.threadId))) return;

    if (thread.action === 'PUBLISH' || thread.action === 'DISCARD') {
      this.events.transition('RUNNING', undefined, { pid: null, pgid: null, branch: null });
      await this.openStream(thread, false, {}, false);
      if (this.halted) { this.releaseEnd(); return; }
      const writer = this.writer;
      if (writer === null) throw new Error('thread action stream was not opened');
      // US-013: the job's worktree, resolved the same way `runThreadAction` resolves it, so the PR step pushes the
      // worktree the publication committed in.
      const target = threadActionTarget({ homeDir: this.deps.host.homeDir, thread, row });
      await runThreadAction({
        deps: {
          ...this.deps,
          publishPullRequest: this.prStep(row, thread, { worktree: target.worktree, feature: target.feature }),
          signal: this.toolLifetime.signal,
        },
        row, thread, writer,
        transition: (to, reason) => this.events.transition(to, reason), halted: () => this.halted,
        cancelled: () => this.cancelRequested() || this.halted,
      });
      this.releaseEnd();
      return;
    }

    // A PROJECT or WORKSPACE thread has no checkout: both take the no-checkout path.
    if (isNoCheckoutKind(thread.kind)) {
      await this.runProject(row, thread);
      return;
    }

    // Step 1: the git credentials, waiting for the job's first token. The wait polls the cancel request and a
    // halt, so an abandon does not sit out the token timeout. A refusal holds the socket, the wanted token and
    // the shims the broker opened before it waited, so it gives them back too — as the RUN path's cleanup does.
    const acquired = await this.deps.host.credentials.acquire(row, { wait: true, isCancelled: () => this.cancelRequested() || this.halted });
    if (this.halted) {
      await this.releaseCredentials(row);
      return;
    }
    if (!acquired.ok) {
      await this.releaseCredentials(row);
      if (acquired.cancelled) this.endBeforeRunning('CANCELLED', 'cancelled before start');
      else this.endBeforeRunning('FAILED', acquired.reason);
      return;
    }
    if (this.stopped()) {
      await this.releaseCredentials(row);
      return;
    }

    // Steps 2-4: the thread's worktree, with the credentials released whatever it returns.
    const prepared = await this.prepare(row, thread, acquired.credentials.helper);
    if (this.stopped()) return;
    if (!prepared.ok) {
      this.endBeforeRunning('FAILED', prepared.reason);
      return;
    }

    // Step 5: the assigned skill sources into the runner's cache.
    const skills = await this.setUpSkills(thread);
    if (this.stopped()) return;
    if (!skills.ok) {
      this.endBeforeRunning('FAILED', skills.reason);
      return;
    }
    const variables = await this.sessionVariables(row, thread);
    if (variables === null) return;

    // Step 6: the session, on the prepared worktree. A cancel or halt that lands while it opens ends the run
    // as above, and the session `open` then resolved is closed rather than dropped.
    const providerKeys = await this.providerKeysFor(row);
    const web = await this.threadWeb(thread, prepared.worktree);
    // thread-mcp US-015: the repository's own servers, read from this worktree at the ASSIGN's base ref, plus the
    // project's servers the ASSIGN carries.
    const mcp = await this.jobMcp(thread, prepared.worktree, row.assign.ref, providerKeys);
    const opened = await this.deps.host.sessions.open({
      jobId: this.jobId,
      thread,
      worktree: prepared.worktree,
      worktreeLease: this.worktreeLease,
      transcriptSignal: this.transcriptLifetime.signal,
      tools: [
        ...buildThreadTools({
          worktree: prepared.worktree,
          skillsRoot: this.skillsRoot(),
          skills: thread.skills,
          git: this.deps.host.git,
          searchTimeoutMs: this.deps.tuning.threadSearchTimeoutMs,
          nowMs: () => this.deps.now().getTime(),
          feature: thread.feature,
          sessionSignal: this.toolLifetime.signal,
          onDocWritten: (path, bytes) => { if (this.accepting()) this.writer?.docWritten(path, bytes); },
        }),
        ...this.kodaToolProxies(thread),
      ],
      approvalTimeoutSec: row.assign.approvalTimeoutSec,
      commandEnv: variables,
      ...(providerKeys === undefined ? {} : { providerKeys }),
      ...(web === undefined ? {} : { web }),
      ...(mcp === undefined ? {} : { mcp }),
    });
    // thread-mcp US-015: the pool belongs to the run from here on, so the halted and cancelled branches below — which
    // close a session the run never adopts — close it with them through `startSessionClose`. A failed open carries no
    // pool: the factory closed the one it built before answering (US-014).
    if (opened.ok) {
      this.sessionMcp = opened.mcp ?? null;
      this.sessionMcpComposer = opened.mcp?.composer ?? null;
    }
    if (this.halted) {
      // There is no close of the run's own to await: the session `open` resolved is closed then, unawaited, so a
      // hung `close()` cannot block `start` — the `abandon` that halted this run has already returned.
      if (opened.ok) this.startSessionClose(opened.session);
      return;
    }
    if (this.cancelRequested()) {
      if (opened.ok) await this.closeSession(opened.session);
      this.endBeforeRunning('CANCELLED', 'cancelled before start');
      return;
    }
    if (!opened.ok) {
      this.endBeforeRunning('FAILED', opened.reason);
      return;
    }

    // Steps 7-8: the row goes RUNNING, the stream is created and announced, the heartbeat starts and the first
    // turn (or, with no initial message, the idle timer) begins.
    this.session = opened.session;
    this.resolvedModel = opened.resolvedModel;
    await this.prepareEstimate(thread);
    if (this.halted) { this.startSessionClose(opened.session); return; }
    if (this.cancelRequested()) {
      await this.closeSession(opened.session);
      this.endBeforeRunning('CANCELLED', 'cancelled before start');
      return;
    }
    // US-011: the exposure is tracked before the first turn, so the initial message's URLs are recorded with it.
    this.trackWeb(thread, opened.web);
    this.maxCostUsd = Number(row.assign.maxCostUsd);
    // The window opens before the row goes RUNNING: a cancel that lands at the RUNNING notification finds it open
    // and waits for the stream, instead of sealing one that does not exist yet.
    this.openStartupWindow();
    this.events.transition('RUNNING', undefined, { pid: null, pgid: null, branch: null });
    await this.createStream(thread, opened.resumed, { stale: prepared.stale === true });
    this.writeMcpStatus(opened, thread.backend.kind === 'native');
    this.writeTodoList(thread, opened);
    if (this.afterStartup() === 'stop') { await this.waitForEnd(); return; }
    // US-004: the session has started, so its worktree's spec goes up now — and again at the end of every turn.
    // R-M3: this pass can reach the API before it has seen the RUNNING event (a 409, logged); nothing is lost, because the
    // hash is only acknowledged on success, so the next turn-end pass and the close pass upload it again.
    this.specUploader = this.specUploaderFor(() => [{ dir: prepared.worktree, feature: thread.feature }]);
    void this.specUploader?.pass();
    // US-013: a REPO session's single worktree, which a live publish names with no `repoId` at all.
    const repoWorktree: ThreadPublishTarget = { worktree: prepared.worktree, repoKey: row.repoKey, feature: thread.feature };
    this.livePublish = this.livePublishFor(
      row, thread,
      (repoId) => repoId === undefined ? { ok: true, target: repoWorktree } : { ok: false, detail: 'bad_payload' },
      (_target, prBody) => this.prStep(row, thread, { worktree: prepared.worktree, feature: thread.feature })(prBody),
    );
    this.startHeartbeat();
    this.startInitialTurn(thread);
    await this.waitForEnd();
  }

  /** The thread's record is where this run reads it, or the run has ended. */
  private async recordsInPlace(threadId: string): Promise<boolean> {
    try {
      await moveThreadRecord(this.deps.host.homeDir, threadId);
    } catch (error) {
      if (!(error instanceof ThreadRecordsError)) throw error;
      this.warnOperator(`${error.message}: ${recordsFailure(error)}`);
      if (!this.stopped()) this.endBeforeRunning('FAILED', error.message);
      return false;
    }
    return !this.stopped();
  }

  /**
   * US-013: the live-publication seam both session kinds share — the same single in-flight publish, the same result
   * line and the same timer handling. What differs is which worktree a command names (`target`) and which repository's
   * PR step runs afterwards.
   */
  private livePublishFor(
    row: JobRow,
    thread: ThreadAssign,
    target: (repoId: string | undefined) => ThreadTargetResolution,
    publishPullRequest: (target: ThreadPublishTarget, prBody: string) => Promise<ThreadPublishedPr>,
  ): ThreadLivePublish {
    return new ThreadLivePublish({
      publish: this.deps.host.publish ?? publishThreadDocs,
      target,
      // US-010: the input is built per command, so a publish that asked for no PR reserves no PR bytes.
      input: (request: ThreadPublishRequest) => ({
        git: this.deps.host.git, mutex: publishInputMutex(this.deps.mutex), repoKey: request.target.repoKey,
        worktree: request.target.worktree, feature: request.target.feature, threadId: thread.threadId,
        title: thread.title ?? thread.feature, identity: row.assign.gitIdentity, mode: thread.mode ?? 'read',
        ...(request.reservePr ? { reservePr: true } : {}),
        ...(request.target.repoId === undefined ? {} : { repoId: request.target.repoId }),
        ...(request.mocks === undefined ? {} : { mocks: threadMockSource(request.mocks, this.deps.host.threadMocks, row, this.publishReads.signal) }),
      }),
      publishPullRequest,
      writer: () => this.writer,
      turnRunning: () => this.turnRunning,
      stopped: () => !this.accepting(),
      cancelled: () => this.cancelRequested() || this.halted,
      stopIdle: () => this.stopIdle(),
      armIdle: () => this.armIdle(),
    });
  }

  /**
   * US-004: this session's spec uploader, or null when the host wired no upload route. `targets` is read on every
   * pass, so a worktree a PROJECT session opened mid-session is covered without rewiring.
   */
  private specUploaderFor(targets: () => readonly ThreadSpecTarget[]): ThreadSpecUploader | null {
    const upload = this.deps.host.uploadThreadSpecVersion;
    if (upload === undefined) return null;
    return new ThreadSpecUploader({
      jobId: this.jobId, leaseEpoch: this.leaseEpoch, upload, targets, log: this.deps.log,
      now: () => this.deps.now().getTime(), sleep: this.deps.sleep,
      ...(this.deps.host.reportThreadSpecRefusal === undefined ? {} : { report: this.deps.host.reportThreadSpecRefusal }),
    });
  }

  /**
   * US-013: which of a PROJECT session's worktrees a live publication names. A payload with no `repoId`, or a `repoId`
   * this session has no worktree for, names none of them — refused `no_worktree`, no idempotent guess among the others.
   */
  private projectPublishTarget(worktrees: ProjectWorktreeSet | undefined, repoId: string | undefined): ThreadTargetResolution {
    const entry = repoId === undefined ? undefined : worktrees?.entries().find((candidate) => candidate.repoId === repoId);
    if (entry === undefined) return { ok: false, detail: 'no_worktree' };
    return {
      ok: true,
      target: {
        worktree: entry.dir, repoKey: entry.repo, feature: entry.feature, repoId: entry.repoId,
        pr: {
          repoId: entry.repoId, slug: entry.repo, cloneUrl: entry.cloneUrl, baseRef: entry.baseRef,
          // branch fix B4: the target worktree's own forge opens its PR, never the session's anchor repository's.
          ...(entry.provider === undefined ? {} : { provider: entry.provider }),
          ...(entry.host === undefined ? {} : { host: entry.host }),
        },
      },
    };
  }

  /**
   * A PROJECT or WORKSPACE thread never checks out the job's own repository. A WORKSPACE session opens on its scratch
   * directory and has no worktree, so it has no live publish either — its `THREAD_PUBLISH` is refused
   * `not_repo_thread`. A PROJECT session (US-011) opens on `threads/<id>/project`, where it prepares one worktree
   * per repository the ASSIGN carries, and optional read-only repository mirrors are pinned before the session opens —
   * a WORKSPACE ASSIGN carries no `projectRepos`, so it gets none. US-013: a PROJECT session's live publish addresses
   * one of its worktrees, named by the payload's `repoId`.
   */
  private async runProject(row: JobRow, thread: ThreadAssign): Promise<void> {
    this.projectWorktreeUse = thread.kind === 'PROJECT' && thread.worktrees !== undefined
      ? { threadId: thread.threadId, repoIds: thread.worktrees.map(({ repoId }) => repoId) }
      : null;
    const skills = await this.setUpSkills(thread);
    if (this.stopped()) return;
    if (!skills.ok) {
      this.endBeforeRunning('FAILED', skills.reason);
      return;
    }
    const variables = await this.sessionVariables(row, thread);
    if (variables === null) return;
    // US-011: a PROJECT session's worktrees, each prepared over its own repository's clone. Their unavailability is
    // reported through `list_repos` rather than failing the session.
    const worktrees: PreparedProjectWorktrees = thread.kind === 'PROJECT'
      ? await this.projectWorktrees(row, thread)
      : { worktrees: [], unavailable: [], staleRepoIds: [] };
    if (this.stopped()) return;
    // US-012: the set the code tools and `koda_open_worktree` share. A PROJECT ASSIGN that carries `worktrees` is a
    // worktree-capable session even when every preparation failed, so it also gets the tool that opens one more.
    const worktreeSet = thread.kind === 'PROJECT' && thread.worktrees !== undefined
      ? new ProjectWorktreeSet(worktrees.worktrees)
      : undefined;
    const scratch = threadScratchDir(this.deps.host.homeDir, thread.threadId);
    await mkdir(scratch, { recursive: true, mode: 0o700 });
    // US-011: `threads/<id>/project` is the PROJECT session's working directory; `scratch` stays the directory the
    // web and MCP inputs read, and the only directory a WORKSPACE session opens on.
    const sessionDir = thread.kind === 'PROJECT' ? threadProjectDir(this.deps.host.homeDir, thread.threadId) : scratch;
    await mkdir(sessionDir, { recursive: true, mode: 0o700 });
    const codeTools = await this.projectCodeTools(row, thread, worktrees.unavailable, worktreeSet);
    if (this.stopped()) return;
    // US-011: a PROJECT or WORKSPACE session gets the same provider keys a REPO one does — the key is the model's, and
    // neither kind has a checkout to serve it from.
    const providerKeys = await this.providerKeysFor(row);
    // US-010: a PROJECT thread's web input (a WORKSPACE thread has none). It reads its hosts from `projectRepos`, so
    // the scratch directory it opens on is never asked for git remotes.
    const web = await this.threadWeb(thread, scratch);
    // thread-mcp US-015: a PROJECT or WORKSPACE thread has no checkout, so it carries the project's servers only and
    // never reads a repository's config.
    const mcp = await this.jobMcp(thread, scratch, row.assign.ref, providerKeys);
    // US-012: `koda_open_worktree` needs the route, this job's repository credentials and the shared worktree set.
    const openWorktree = worktreeSet === undefined ? undefined : this.openWorktreeContext(row, thread, worktreeSet);
    const opened = await this.deps.host.sessions.open({
      jobId: this.jobId,
      thread,
      worktree: sessionDir,
      worktreeLease: this.worktreeLease,
      transcriptSignal: this.transcriptLifetime.signal,
      tools: [
        ...buildProjectThreadTools({
          worktree: sessionDir,
          skillsRoot: this.skillsRoot(),
          skills: thread.skills,
          git: this.deps.host.git,
          searchTimeoutMs: this.deps.tuning.threadSearchTimeoutMs,
          nowMs: () => this.deps.now().getTime(),
          sessionSignal: this.toolLifetime.signal,
          // US-012: a PROJECT write names the repository whose worktree it wrote, so the line carries its repoId.
          onDocWritten: (path, bytes, repoId) => {
            if (this.accepting()) this.writer?.docWritten(path, bytes, repoId);
          },
          ...(worktreeSet === undefined ? {} : { worktrees: worktreeSet }),
          ...(openWorktree === undefined ? {} : { openWorktree }),
        }),
        ...codeTools,
        ...this.kodaToolProxies(thread),
      ],
      approvalTimeoutSec: row.assign.approvalTimeoutSec,
      commandEnv: variables,
      ...(providerKeys === undefined ? {} : { providerKeys }),
      ...(web === undefined ? {} : { web }),
      ...(mcp === undefined ? {} : { mcp }),
    });
    // thread-mcp US-015: the pool goes with the session on every path below, as on the REPO path.
    if (opened.ok) {
      this.sessionMcp = opened.mcp ?? null;
      this.sessionMcpComposer = opened.mcp?.composer ?? null;
    }
    if (this.halted) {
      if (opened.ok) this.startSessionClose(opened.session);
      return;
    }
    if (this.cancelRequested()) {
      if (opened.ok) await this.closeSession(opened.session);
      this.endBeforeRunning('CANCELLED', 'cancelled before start');
      return;
    }
    if (!opened.ok) {
      this.endBeforeRunning('FAILED', opened.reason);
      return;
    }
    this.session = opened.session;
    this.resolvedModel = opened.resolvedModel;
    await this.prepareEstimate(thread);
    if (this.halted) { this.startSessionClose(opened.session); return; }
    if (this.cancelRequested()) {
      await this.closeSession(opened.session);
      this.endBeforeRunning('CANCELLED', 'cancelled before start');
      return;
    }
    // US-011: a PROJECT thread's exposure is tracked exactly as a REPO thread's: the session is the one that read the web.
    this.trackWeb(thread, opened.web);
    this.maxCostUsd = Number(row.assign.maxCostUsd);
    // The window opens before the row goes RUNNING: a cancel that lands at the RUNNING notification finds it open
    // and waits for the stream, instead of sealing one that does not exist yet.
    this.openStartupWindow();
    this.events.transition('RUNNING', undefined, { pid: null, pgid: null, branch: null });
    await this.createStream(thread, opened.resumed, { staleRepoIds: worktrees.staleRepoIds });
    this.writeMcpStatus(opened, thread.backend.kind === 'native');
    this.writeTodoList(thread, opened);
    if (this.afterStartup() === 'stop') { await this.waitForEnd(); return; }
    // US-013: a PROJECT session publishes one of its worktrees, named by the command's `repoId` — and answers
    // `no_worktree` when it has none (an ASSIGN without worktrees) or the payload names none of them. A WORKSPACE
    // session has no worktree and keeps its `not_repo_thread` refusal in `command`, so it gets no live publish at all.
    if (thread.kind === 'PROJECT') {
      // US-004: the live set, read on every pass, so a worktree opened after the start is covered too.
      this.specUploader = this.specUploaderFor(() => worktreeSet?.entries().map((entry) => ({
        dir: entry.dir, feature: entry.feature, repoId: entry.repoId,
      })) ?? []);
      void this.specUploader?.pass();
      this.livePublish = this.livePublishFor(
        row, thread,
        (repoId) => this.projectPublishTarget(worktreeSet, repoId),
        (target, prBody) => this.prStep(row, thread, {
          worktree: target.worktree, feature: target.feature,
          ...(target.pr === undefined ? {} : { repo: target.pr }),
        })(prBody),
      );
    }
    this.startHeartbeat();
    this.startInitialTurn(thread);
    await this.waitForEnd();
  }

  /**
   * US-011: prepare every worktree the PROJECT session's ASSIGN carries. A worktree that cannot be prepared is
   * returned rather than thrown: the session still opens, and `list_repos` names what failed.
   */
  private async projectWorktrees(row: JobRow, thread: ThreadAssign): Promise<PreparedProjectWorktrees> {
    const worktrees = thread.worktrees;
    if (worktrees === undefined || worktrees.length === 0) return { worktrees: [], unavailable: [], staleRepoIds: [] };
    const provider = this.deps.host.repoCredentials;
    if (provider === undefined) {
      // No repository credentials at all: nothing can be cloned, so the session opens without a checkout and the
      // operator hears why. This runner never prepares a worktree.
      this.deps.log.warn('project worktrees need repository credentials', { jobId: this.jobId, threadId: thread.threadId });
      return { worktrees: [], unavailable: [], staleRepoIds: [] };
    }
    return prepareProjectWorktrees({
      git: this.deps.host.git,
      mutex: this.deps.mutex,
      credentials: provider,
      row,
      homeDir: this.deps.host.homeDir,
      workspaceRoot: this.deps.host.workspaceRoot,
      threadId: thread.threadId,
      identity: row.assign.gitIdentity,
      worktrees,
      allowLocalCloneUrls: this.deps.host.allowLocalCloneUrls === true,
      isCancelled: () => this.cancelRequested() || this.halted,
      log: this.deps.log,
    });
  }

  /**
   * US-012: what `koda_open_worktree` needs. Absent without repository credentials or the route: the session then keeps
   * the tools it has and the worktrees it was assigned, and offers no way to open another.
   */
  private openWorktreeContext(
    row: JobRow, thread: ThreadAssign, worktrees: ProjectWorktreeSet,
  ): OpenWorktreeToolContext | undefined {
    const provider = this.deps.host.repoCredentials;
    const openThreadWorktree = this.deps.host.openThreadWorktree;
    if (provider === undefined || openThreadWorktree === undefined) return undefined;
    return {
      git: this.deps.host.git,
      mutex: this.deps.mutex,
      credentials: provider,
      row,
      homeDir: this.deps.host.homeDir,
      workspaceRoot: this.deps.host.workspaceRoot,
      threadId: thread.threadId,
      identity: row.assign.gitIdentity,
      worktrees,
      openThreadWorktree,
      allowLocalCloneUrls: this.deps.host.allowLocalCloneUrls === true,
      isCancelled: () => this.cancelRequested() || this.halted,
      log: this.deps.log,
      sessionSignal: this.toolLifetime.signal,
    };
  }

  /** Want every token before waiting; bound only the mirror fetches, not credential acquisition. */
  private async projectCodeTools(
    row: JobRow, thread: ThreadAssign,
    worktreeUnavailable: readonly ProjectWorktreeFailure[] = [],
    worktrees?: ProjectWorktreeSet,
  ): Promise<EmbedderTool[]> {
    const { host, tuning } = this.deps;
    const provider = host.repoCredentials;
    const repos = thread.projectRepos;
    // US-011: a session with worktrees but no `projectRepos` still needs `list_repos`, which is where an unavailable
    // worktree is reported; with neither, the session keeps the skill tools alone.
    if (provider === undefined || (repos === undefined && worktreeUnavailable.length === 0)) return [];
    const list = repos ?? [];
    const pins: ProjectCodePin[] = [];
    const unavailable: Array<{ repo: string; reason: string }> = [];
    const isCancelled = () => this.cancelRequested() || this.halted;
    try {
      const acquired = await Promise.all(list.map(async (repo) => {
        try {
          return await provider.acquireRepo(row, { repoId: repo.repoId, cloneUrl: repo.cloneUrl }, { wait: true, isCancelled });
        } catch {
          // Keep operational failures local to this repository; never expose a credential-bearing exception.
          this.deps.log.warn('project code token acquisition failed', { jobId: this.jobId, repoId: repo.repoId });
          return { ok: false as const, reason: 'git token: acquisition failed' };
        }
      }));
      const results: Array<ProjectCodePin | { repo: string; reason: string } | undefined> = new Array(list.length);
      let next = 0;
      const worker = async () => {
        while (!isCancelled()) {
          const index = next++;
          const repo = list[index];
          const token = acquired[index];
          if (repo === undefined || token === undefined) return;
          const name = `${repo.owner}/${repo.name}`;
          if (!token.ok) {
            results[index] = { repo: name, reason: `token: ${token.reason}` };
            continue;
          }
          try {
            const refreshed = await (host.refreshMirror ?? refreshMirror)({
              git: host.git, mutex: this.deps.mutex, homeDir: host.homeDir, repo,
              credentialHelper: token.credentials.helper, pinId: this.jobId,
              timeoutMs: tuning.projectCodeFetchTimeoutMs ?? 120_000,
              nowMs: () => this.deps.now().getTime(),
            });
            results[index] = refreshed.ok
              ? { repo: name, sha: refreshed.sha, gitDir: projectCodeDirFor(host.homeDir, repo.repoId) }
              : { repo: name, reason: refreshed.reason };
          } catch {
            this.deps.log.warn('project code fetch failed', { jobId: this.jobId, repoId: repo.repoId });
            results[index] = { repo: name, reason: 'fetch failed' };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(PROJECT_CODE_FETCH_CONCURRENCY, list.length) }, worker));
      for (const result of results) {
        if (result === undefined) continue;
        if ('sha' in result) pins.push(result);
        else unavailable.push(result);
      }
    } finally {
      // A refused/cancelled acquisition can still own a wanted token and socket, so release every attempt.
      await Promise.all(list.map(async (repo) => {
        try { await provider.releaseRepo(row, repo.repoId); }
        catch { this.deps.log.warn('project code credential release failed', { jobId: this.jobId, repoId: repo.repoId }); }
      }));
    }
    unavailable.push(...(thread.projectReposUnavailable ?? []).map((repo) => ({ repo: `${repo.owner}/${repo.name}`, reason: repo.reason })));
    return buildProjectCodeTools({
      pins, unavailable, worktreeUnavailable, git: host.git,
      searchTimeoutMs: tuning.threadSearchTimeoutMs, nowMs: () => this.deps.now().getTime(),
      ...(worktrees === undefined ? {} : { worktrees }),
    });
  }

  /** Every start step begins here: a halt ends the run silently, a cancel request ends it CANCELLED. */
  private stopped(): boolean {
    if (this.halted) return true;
    if (!this.cancelRequested()) return false;
    this.endBeforeRunning('CANCELLED', 'cancelled before start');
    return true;
  }

  /**
   * The thread's variables, asked for afresh for the session about to open. `null` when the run is over: halted,
   * cancelled, or refused them. The answer is secret, so it is handed to the caller and kept nowhere on the run.
   */
  private async sessionVariables(row: JobRow, thread: ThreadAssign): Promise<Readonly<Record<string, string>> | null> {
    const answer = await threadVariablesFor(row, thread, this.deps.host.credentials, () => this.cancelRequested() || this.halted);
    if (this.stopped()) return null;
    if (answer.ok) return answer.variables;
    // Cancelled with no cancel request and no halt. A closing runner halts its runs first, so its thread stays put.
    if (answer.cancelled) this.endBeforeRunning('CANCELLED', 'cancelled before start');
    else this.endBeforeRunning('FAILED', answer.reason);
    return null;
  }

  /**
   * Steps 2-3: the thread's own worktree, then the credentials go whatever it returned — nothing after this
   * needs git credentials. The thread's feature is the one the ASSIGN carries, never the job's `thread-<id>`.
   */
  private async prepare(row: JobRow, thread: ThreadAssign, credentialHelper: string | null): Promise<ThreadPrepareResult> {
    const prepare = this.deps.host.prepareWorktree ?? defaultPrepareThreadWorktree;
    try {
      return await prepare({
        git: this.deps.host.git,
        mutex: this.deps.mutex,
        repoKey: row.repoKey,
        repoDir: repoDirFor(this.deps.host.workspaceRoot, row.assign.repo.owner, row.assign.repo.name),
        cloneUrl: row.assign.repo.cloneUrl,
        identity: row.assign.gitIdentity,
        credentialHelper,
        homeDir: this.deps.host.homeDir,
        threadId: thread.threadId,
        baseRef: row.assign.ref,
        feature: thread.feature,
        allowLocalCloneUrls: this.deps.host.allowLocalCloneUrls === true,
      });
    } finally {
      // Step 3: the socket and the shims go whatever the worktree step returned. A release that fails must not
      // mask a clean refusal — a `worktree_conflict` stays that, not a `runner error`.
      await this.releaseCredentials(row);
    }
  }

  /** D90: the job's socket, token and shims go. A release that fails is reported and never changes the outcome. */
  private async releaseCredentials(row: JobRow): Promise<void> {
    try {
      await this.deps.host.credentials.release(row);
    } catch (error) {
      this.deps.log.warn('credential release failed', { jobId: this.jobId, error: errorMessage(error) });
    }
  }

  /**
   * US-010: the web input a native REPO or PROJECT open carries, or `undefined` when the thread has nothing to expose.
   * A WORKSPACE (personal) thread has no web tools, so it opens exactly as it did before.
   */
  private async threadWeb(thread: ThreadAssign, worktree: string): Promise<ThreadWebInput | undefined> {
    if (thread.kind === 'WORKSPACE') return undefined;
    return prepareThreadWeb({
      thread,
      worktree,
      git: this.deps.host.git,
      store: this.exposureStoreFor(),
      warn: (message) => this.warnOperator(message),
    });
  }

  /**
   * thread-mcp US-015: the MCP input this run's open carries. A REPO thread reads its repository's servers and lock
   * from the worktree at the ASSIGN's base ref; a PROJECT or WORKSPACE thread carries the project's servers only. A
   * thread with nothing to attach gets no input, and so opens exactly as it did before this feature.
   *
   * The halt signal is the run's own tool lifetime, which `halt` aborts: a prewarm still waiting on a server ends with
   * the run instead of holding a daemon that is stopping.
   */
  private jobMcp(thread: ThreadAssign, worktree: string, baseRef: string, providerKeys: ThreadProviderKeys | undefined): Promise<ThreadMcpInput | undefined> {
    const readRepoMcp = this.deps.host.readRepoMcp;
    return buildJobMcpInput({
      thread, worktree, baseRef,
      git: this.deps.host.git,
      providerKeys,
      signal: this.toolLifetime.signal,
      warn: (message) => this.events.lifecycle('warn', message),
      ...(readRepoMcp === undefined ? {} : { readRepoMcp }),
    });
  }

  /**
   * thread-mcp US-015: the session's fixed MCP status, written once right after `session_started`. A session that
   * opened without MCP (no input, or a build US-014 degraded to a warning) writes no line at all.
   */
  private writeMcpStatus(opened: Extract<ThreadOpenResult, { ok: true }>, native: boolean): void {
    if (opened.mcp === undefined) return;
    this.writer?.mcpStatus(opened.mcp.status);
    if (native) {
      for (const entry of opened.mcp.catalog ?? []) this.writer?.mcpCatalog(entry);
    }
  }

  /** Writes the current restored plan, or clears an earlier session's plan on a fresh open. */
  private writeTodoList(
    thread: ThreadAssign,
    opened: Extract<ThreadOpenResult, { ok: true }>,
  ): void {
    const source = thread.backend.kind === 'acp' ? 'acp' : 'tool';
    let items: readonly { text: string; status: 'pending' | 'in_progress' | 'completed' }[];
    if (!opened.resumed) {
      items = [];
    } else {
      try {
        const restored = opened.session.todos?.();
        if (restored === undefined || restored.length === 0) return;
        items = restored;
      } catch {
        // A transcript todo reader is optional; a bad restore must not prevent the session from reaching RUNNING.
        return;
      }
    }
    this.writer?.event({ type: 'todo_list', source, items, at: Date.prototype.toISOString.call(this.deps.now()) });
  }

  /** US-010: the thread's exposure, beside its transcript in the runner's home, on this run's injected clock. */
  private exposureStoreFor(): ThreadExposureStore {
    const create = this.deps.host.exposureStore ?? createThreadExposureStore;
    this.exposureStore ??= create(
      this.deps.host.homeDir,
      () => this.deps.now(),
      (message) => this.warnOperator(message),
    );
    return this.exposureStore;
  }

  /**
   * US-011: an opened session that carries web pieces keeps its exposure for the rest of the run, persists every change
   * of it beside the thread's transcript, and tells the person once when search had no key. A session the open gave no
   * web (a thread with nothing to expose, a WORKSPACE thread, an ACP backend whose agent brings its own) tracks nothing.
   */
  private trackWeb(thread: ThreadAssign, opened: ThreadWebOpened | undefined): void {
    if (opened === undefined) return;
    if (thread.backend.kind === 'native') this.nativeExposure = opened.exposure;
    this.trackedWeb = trackThreadWeb({
      threadId: thread.threadId,
      backend: thread.web?.search?.backend,
      web: opened,
      store: this.exposureStoreFor(),
      warn: (message) => this.events.lifecycle('warn', message),
    });
  }

  /**
   * US-011: the run's hold on the exposure goes with the session — the unsubscribe is synchronous, so a change that
   * lands right after this call is already too late to be written. A second call is a no-op, and a failed flush is
   * reported by the store itself rather than thrown at the run that is ending.
   *
   * The promise is retained: `halt` is synchronous by contract and so cannot await the flush itself, and dropping the
   * promise there would let the run (and the daemon behind it) finish with a queued snapshot still unwritten — a later
   * session would then read an exposed thread as unexposed. Every later caller, the session close's chain and the
   * `start` cleanup included, awaits this same flush.
   */
  private stopTrackedWeb(): Promise<void> {
    const tracked = this.trackedWeb;
    this.trackedWeb = null;
    this.nativeExposure = null;
    this.reviewBindings.clear();
    if (tracked !== null) {
      this.trackedWebStop = tracked.stop();
      return this.trackedWebStop;
    }
    return this.trackedWebStop ?? Promise.resolve();
  }

  /**
   * US-010: the runner's own line for this job — an operator log line, never a job-log line. Web exposure problems are
   * the runner's observations about a checkout, not something the person in the thread has to read.
   */
  private warnOperator(message: string): void {
    this.deps.log.warn(message, { jobId: this.jobId });
  }

  /**
   * US-011: what a session `open` needs to read this job epoch's provider keys — the socket a per-session exec helper
   * asks, and the credential provider's own lookup deciding whether koda holds a key for a provider (the same lookup
   * the socket answers, so the decision and the hand-out cannot disagree). A credential provider that serves no
   * provider keys (a broker with no vault wired, or a spec's acquire/release fake) answers undefined, so the session
   * opens exactly as it did before the vault existed and nax's process-wide store — the machine's own credentials —
   * serves it. A socket that could not be opened is a warning for the same reason: a thread that runs without koda
   * keys behaves as it always did, and failing the thread over it would deny a run the machine could serve.
   *
   * The row is retained for the run's own cleanup, and a halted run serves nothing and grants nothing: an abandon that
   * lands while `open` is still preparing must not leave a provider request behind for a job that is already gone
   * (round 1, F1). The `granted` closure repeats the halt check because the session factory may call it after the
   * abandonment released the socket.
   */
  private async providerKeysFor(row: JobRow): Promise<ThreadProviderKeys | undefined> {
    this.providerKeyRow = row;
    if (this.halted) return undefined;
    const credentials = this.deps.host.credentials;
    const serve = credentials.serveProviderKeys;
    const granted = credentials.providerKeyGranted;
    const providerKey = credentials.providerKey;
    const providerOAuthKey = credentials.providerOAuthKey;
    if (serve === undefined || granted === undefined) return undefined;
    try {
      const socket = await serve.call(credentials, row);
      return {
        socket,
        granted: (providerId) => (this.halted ? Promise.resolve(false) : granted.call(credentials, row, providerId)),
        // US-010: a search backend's key, asked once per search. A halted run serves none, and asks the broker nothing,
        // so an abandoned job's search cannot leave a provider request behind (the receiver is the broker itself).
        ...(providerKey === undefined ? {} : {
          key: (providerId: string) => (this.halted ? Promise.resolve(undefined) : providerKey.call(credentials, row, providerId)),
        }),
        ...(providerOAuthKey === undefined ? {} : {
          oauthKey: (providerId: string, opts: { refused: boolean }) => (this.halted ? Promise.resolve({ kind: 'unavailable' as const }) : providerOAuthKey.call(credentials, row, providerId, opts)),
        }),
      };
    } catch (error) {
      this.deps.log.warn('provider-key socket unavailable', { jobId: this.jobId, error: errorMessage(error) });
      return undefined;
    }
  }

  /**
   * US-011: this epoch's provider-key socket and its grants go when the run ends, whatever ended it. Independent of the
   * git release, and a failure only warns: it must never replace the error that ended the run or skip the cleanup
   * after it. The row is the one this run served (retained above) or, before any serve, the journal's own; after an
   * abandon deleted the journal row, the retained one is what still lets the final cleanup run.
   */
  private async releaseProviderKeys(row: JobRow | null): Promise<void> {
    const release = this.deps.host.credentials.releaseProviderKeys;
    const target = this.providerKeyRow ?? row;
    if (release === undefined || target === null) return;
    try {
      await release.call(this.deps.host.credentials, target);
    } catch (error) {
      this.deps.log.warn('provider-key socket could not be released', { jobId: this.jobId, error: errorMessage(error) });
    }
  }

  /**
   * Fleet S5b US-006: the ASSIGN's koda tool proxies, appended after the kind's own tools in descriptor order.
   * The API defines and executes the tools; this run only forwards each call with the provider's tool call id.
   * Without descriptors, or without a host caller (a runner that was never wired to one), the kind's tools stand
   * alone — a session whose runner cannot proxy koda tools reaches no koda data.
   */
  private kodaToolProxies(thread: ThreadAssign): EmbedderTool[] {
    const descriptors = thread.kodaTools;
    const caller = this.deps.host.kodaTools;
    if (descriptors === undefined || caller === undefined) return [];
    // Review B3 (D-6): the proxies are attached while the row is still ASSIGNED — only this journal knows RUNNING
    // yet. Every proxied call therefore waits for the server's ack of the RUNNING event first, and is forwarded only
    // once that ack is confirmed. A call that reaches the API too early is refused `fleet.jobState` and is never
    // retried, so it is never sent at all when the ack does not arrive: a timed-out wait, a halt or an aborted turn
    // answers the unavailable result the proxy layer uses for a failed call, and the model sees the job is not
    // running yet.
    const gated: KodaToolCaller = {
      call: async (args) => {
        const lifetime = this.toolLifetime.signal;
        const signal = args.signal ? AbortSignal.any([lifetime, args.signal]) : lifetime;
        if (!(await this.awaitRunningAck(signal)) || signal.aborted) {
          return { content: UNAVAILABLE_NOT_RUNNING, isError: true };
        }
        return caller.call({ ...args, signal });
      },
    };
    return buildKodaToolProxies(descriptors, { jobId: this.jobId, leaseEpoch: this.leaseEpoch, caller: gated });
  }

  /** Review B3: the RUNNING state event is still unacked, so the server has not applied the transition yet. */
  private runningAckPending(): boolean {
    return this.deps.journal.pendingEvents(this.jobId, this.leaseEpoch, PENDING_SCAN_LIMIT)
      .some((event) => event.type === 'state' && (event.payload as StateEventPayload).to === 'RUNNING');
  }

  /**
   * Review B3 (D-6): waits until the server has acked the RUNNING transition, so a session's first tool call does not
   * race the sync that reports it. Resolves `true` when the call may go out: no RUNNING event is pending, the wait is
   * disabled (`threadRunningAckWaitMs <= 0`), or the ack arrived in time. The wait is bounded twice over — by the
   * injected clock and by the number of polls that bound can hold, so neither a standing clock nor a sleeper that
   * returns early can spin it — and it ends early on a halt or the turn's own abort signal. Resolves `false` when the
   * wait ends without the ack (it ran out, the run halted or the turn aborted); the caller then sends nothing, since
   * a call that reaches the API before RUNNING is applied is refused and never retried.
   */
  private async awaitRunningAck(signal: AbortSignal): Promise<boolean> {
    const { threadRunningAckPollMs: pollMs, threadRunningAckWaitMs: waitMs } = this.deps.tuning;
    if (signal.aborted) return false;
    if (waitMs <= 0) return true;
    const interval = Math.max(1, pollMs);
    const deadline = this.deps.now().getTime() + waitMs;
    for (let polls = 0; this.runningAckPending(); polls += 1) {
      if (polls >= Math.ceil(waitMs / interval) || this.deps.now().getTime() >= deadline) return false;
      await this.deps.sleep(interval, signal);
      if (signal.aborted) return false;
    }
    return true;
  }

  /** Step 5: the assigned skill sources, fetched into the runner's own skill cache. */
  private setUpSkills(thread: ThreadAssign): Promise<ThreadSkillsResult> {
    const ensure = this.deps.host.ensureSkills ?? defaultEnsureSkills;
    return ensure({
      skills: thread.skills,
      skillsRoot: this.skillsRoot(),
      git: this.deps.host.git,
      timeoutMs: this.deps.tuning.threadSkillFetchTimeoutMs,
      origin: this.deps.host.skillOrigin,
    });
  }

  /** A session the run no longer needs is closed, bounded by `threadCloseTimeoutMs`; a throwing `close` is logged, never fatal. */
  private async closeSession(session: AgentSession, deadlineMs?: number): Promise<void> {
    this.startSessionClose(session);
    await this.awaitSessionClose(deadlineMs);
  }

  /**
   * The session does not outlive the run: it is closed through the same bounded path as every other exit, with what
   * is left of the close budget when the close is the run's own.
   */
  private async closeHeldSession(deadlineMs?: number): Promise<void> {
    const session = this.session;
    this.session = null;
    if (session !== null) await this.closeSession(session, deadlineMs);
  }

  /**
   * Review-1125 finding 9: the run's one close budget, armed once and read by every step of the close. A turn that is
   * still settling and the session close that follows it share `threadCloseTimeoutMs` instead of each taking one.
   */
  private openCloseBudget(): number {
    if (this.closeDeadlineMs === null) this.closeDeadlineMs = this.deps.now().getTime() + this.deps.tuning.threadCloseTimeoutMs;
    return this.closeDeadlineMs;
  }

  /** A fresh budget for a wait that is not the close (an abandon, a close before RUNNING): it is not part of one. */
  private freshCloseDeadline(): number {
    return this.deps.now().getTime() + this.deps.tuning.threadCloseTimeoutMs;
  }

  /**
   * Waits for `pending` for what is left of the close budget, and never past a halt: a daemon stop ends the wait at
   * once instead of leaving a timer to fire for a row nobody will read. False when the wait ran out, the run halted,
   * or the budget was already spent — the caller then goes on without it.
   */
  private async settleWithin(pending: Promise<void>, deadlineMs: number): Promise<boolean> {
    if (this.halted) return false;
    const remaining = deadlineMs - this.deps.now().getTime();
    if (remaining <= 0) return false;
    const abort = new AbortController();
    const ranOut = this.deps.sleep(remaining, abort.signal).then(() => false);
    try {
      return await Promise.race([pending.then(() => true), ranOut, this.awaitHalt().then(() => false)]);
    } finally {
      abort.abort();
    }
  }

  /** Resolves when this run halts; `halt` settles it once, and every later caller sees the same answer. */
  private awaitHalt(): Promise<void> {
    if (this.halted) return Promise.resolve();
    if (this.haltWait === null) this.haltWait = new Promise<void>((resolve) => { this.settleHalt = resolve; });
    return this.haltWait;
  }

  /** No turn writes, no timer re-arms and no spend counts once the run halted or its terminal line is written. */
  private accepting(): boolean {
    return !this.halted && !this.terminalWritten;
  }

  /**
   * The window opens before the row goes RUNNING: a cancel that lands at the RUNNING notification finds it open
   * and waits for the stream, instead of sealing one that does not exist yet.
   */
  private openStartupWindow(): void {
    this.startup = new Promise<void>((resolve) => { this.settleStartup = resolve; });
  }

  /** The window closes: the stream is ready, or its failure is recorded. */
  private closeStartupWindow(): void {
    const settle = this.settleStartup;
    this.settleStartup = null;
    settle?.();
  }

  /** The window settles before the close seals the stream. It never rejects: a failure is recorded, not thrown. */
  private async awaitStartup(): Promise<void> {
    await this.startup;
  }

  /**
   * The stream, inside the window a close waits for. Its failure is recorded rather than thrown: the close owner
   * reads it and fails the run the way any startup failure does, exactly once.
   */
  private async createStream(thread: ThreadAssign, resumed: boolean, start: ThreadStartStale): Promise<void> {
    try {
      await this.openStream(thread, resumed, start);
    } catch (error) {
      this.deps.log.error('thread stream could not be opened', { jobId: this.jobId, error: errorMessage(error) });
      // Read in the thread by people on other machines; the local log above keeps the full text.
      this.startupFailure = sanitizeDiagnostic(errorMessage(error));
    } finally {
      this.closeStartupWindow();
    }
  }

  /**
   * What the run does once the stream is ready. A close that landed inside the window owns the row from there; a
   * startup failure fails it; a cancel that arrived without a close ends it. `stop` means the run has nothing left
   * to start: no initial input, no idle timer and no heartbeat. The decision is synchronous, so nothing can slip
   * between it and the turn it guards.
   */
  private afterStartup(): 'continue' | 'stop' {
    if (this.halted) return 'stop';
    if (this.closing) return 'stop';
    if (this.startupFailure !== null) { this.requestFailure(); return 'stop'; }
    if (this.cancelRequested()) { this.requestClose('cancelled'); return 'stop'; }
    return 'continue';
  }

  /**
   * Step 7: the stream file is recreated — it is keyed by job id only, so a requeued epoch must never re-ship
   * the lines of the epoch it replaces — then registered with the shipper and announced to the server.
   */
  private async openStream(thread: ThreadAssign, resumed: boolean, start: ThreadStartStale, announce = true): Promise<void> {
    const jobDir = jobDirFor(this.deps.host.workspaceRoot, this.jobId);
    const threadPath = join(jobDir, THREAD_EVENTS_FILE);
    await mkdir(jobDir, { recursive: true, mode: 0o700 });
    await chmod(jobDir, 0o700);   // D93: a requeued epoch reuses the directory, which keeps its old mode
    await rm(threadPath, { force: true });
    // A halt that landed while the directory was prepared stops the run here: it registers nothing and announces
    // nothing, so a halted run leaves no stream behind and no log registration to ship.
    if (this.halted) return;
    const writer = new ThreadEventWriter({
      filePath: threadPath,
      jobId: this.jobId,
      leaseEpoch: this.leaseEpoch,
      logs: this.deps.logs,
      wakeGapMs: this.deps.tuning.threadWakeGapMs,
      now: this.deps.now,
      sleep: this.deps.sleep,
      streamMaxBytes: this.deps.tuning.streamMaxBytes,
      onCap: () => this.requestClose('stream_cap'),
      onWarn: (message) => this.events.lifecycle('warn', message),
    });
    this.writer = writer;
    this.deps.logs.register({
      jobId: this.jobId,
      leaseEpoch: this.leaseEpoch,
      threadPath,
      lifecycle: (level, message) => this.events.lifecycle(level, message),
    });
    if (announce) writer.started({
      resumed, mode: thread.mode ?? 'read', backend: thread.backend, skillShas: thread.skills.map((source) => source.sha),
      ...(start.stale === true ? { stale: true } : {}),
      ...(start.staleRepoIds !== undefined && start.staleRepoIds.length > 0 ? { staleRepoIds: start.staleRepoIds } : {}),
    });
  }

  /** Step 8: the initial message's turn, off the `start` path; with no initial message the run only idles. */
  private startInitialTurn(thread: ThreadAssign): void {
    const message = thread.initialMessage;
    if (message === null) {
      this.armIdle();
      return;
    }
    void this.runTurn(message.messageId, message.text, message.images);
  }

  /**
   * One turn: the flag goes up and the idle timer stops before anything is written, every session event reaches
   * the writer, and the flag comes down only once the iteration has ended. An iteration that throws while the run
   * is neither closing nor halted is the run's own failure. After a halt the turn is abandoned where it stands:
   * its tail writes no stream line, no journal event and no transition.
   *
   * US-012: a turn that carries images is planned before it is sent — read, verified against their checksums and
   * handed to the session — and a plan that refuses writes the refused turn's two lines instead of sending. A
   * refusal is a finished turn, not a failure: the session stays open, the run stays RUNNING and the idle timer is
   * re-armed, so the person can resend without the images or pick a model that reads them.
   *
   * B3: the turn has a lifetime of its own (`turnAbort`), apart from the run's. `THREAD_STOP_TURN` ends it wherever
   * it stands — during the model question, the image reads or the expansion — while the run and its session stay open
   * for the next input. A turn stopped while it was still preparing writes no turn line and sends nothing: the person
   * asked for no turn, so there is no refusal to report. It does end with a line of its own (`turn_stopped`), because
   * the API reads a turn's ending from a line and asks for the thread's waiting check on it — without one, a follow-up
   * queued behind the stopped turn waits for the sweep instead of starting.
   *
   * US-013: the text this turn sends is the TYPED text expanded — a mention turn sends the resource bodies nax attaches
   * to it — while what the web-exposure tracker records above is the typed text alone: a body must not teach the
   * thread that it may fetch the URLs the body happens to carry.
   *
   * `input_consumed` acknowledges taking the message before recording its typed text and preparing its MCP content
   * or images. It is written once, even if preparation is later stopped or refuses to send.
   */
  private async runTurn(messageId: string, text: string, images?: readonly ThreadImageRef[]): Promise<void> {
    const session = this.session;
    const writer = this.writer;
    if (session === null || writer === null) return;
    const turn = new AbortController();
    // US-013: the fence below guards a turn whose send was deferred by an asynchronous step — the expansion, the
    // image reads, or both. A turn with neither reaches the session in this same tick, so a stop that lands on it
    // stays the session's own cancel, exactly as before.
    const imagesPending = images !== undefined && images.length > 0;
    let heldBeforeSend = imagesPending;
    this.turnAbort = turn;
    this.turnRunning = true;
    this.stopIdle();
    this.turnSettled = new Promise<void>((resolve) => { this.turnDone = resolve; });
    let failure: unknown = null;
    try {
      writer.inputConsumed(messageId);
      // US-011: the URLs this message names are seen before the turn reads them, so the thread may fetch one it was
      // just given without asking. Only message text reaches here — model output and tool results never do — and a
      // thread with no exposure records nothing.
      this.trackedWeb?.recordMessage(text);
      let sendText = text;
      let promptRefusal: string | undefined;
      let promptImages: SendInput['images'] = undefined;
      let refusalCode: 'images_refused' | 'mcp_prompt_refused' = 'images_refused';
      let expansionLine: {
        messageId: string;
        prompt?: { serverId: string; name: string };
        mentions: Array<{ ref: string; status: string; note: string }>;
      } | undefined;
      if (this.sessionMcpComposer !== null) {
        // US-013: the expansion is an asynchronous step in front of the send, so this turn too is held by it: a stop
        // that lands while a resource body is being read discards that answer instead of sending the turn with it.
        heldBeforeSend = true;
        const composer = this.sessionMcpComposer;
        const promptMatch = /^\/(?<server>[^\s:]+):(?<prompt>\S+)(?:\s+(?<rest>[\s\S]*))?$/.exec(text);
        const serverId = promptMatch?.groups?.['server'];
        const prompt = promptMatch?.groups?.['prompt'];
        if (promptMatch !== null && serverId !== undefined && prompt !== undefined && composer.prompts.ids.includes(serverId)) {
          const prepared = await prepareMcpPrompt({
            serverId,
            prompt,
            rest: promptMatch.groups?.['rest'] ?? '',
            prompts: composer.prompts,
            cwd: composer.workdir,
            model: composer.model,
            acceptsImages: () => session.acceptsImages?.() ?? Promise.resolve(false),
          });
          if ('notice' in prepared) {
            promptRefusal = sanitizeDiagnostic(prepared.notice);
            refusalCode = 'mcp_prompt_refused';
          } else {
            sendText = prepared.message;
            promptImages = prepared.images;
            expansionLine = { messageId, prompt: { serverId, name: prompt }, mentions: [] };
          }
        } else {
          const expanded = await expandMcpMentions(text, {
            workdir: composer.workdir,
            resources: {
              ids: composer.resources.ids,
              entries: (...args) => composer.resources.entries(...args),
              async read(...args) {
                const answer = await composer.resources.read(...args);
                // nax cuts refusal text before returning a note. Redact first so a long local path (or secret)
                // cannot be cut into a prefix that the stream writer's diagnostic sanitizer no longer recognizes.
                return answer.isError ? { ...answer, content: sanitizeDiagnostic(answer.content) } : answer;
              },
            },
          });
          if (expanded.records.length > 0) {
            sendText = expanded.message;
            expansionLine = {
              messageId,
              mentions: expanded.records.map((record) => ({ ref: record.path, status: record.status, note: record.note })),
            };
          }
        }
      }
      // US-012: the images are read before the session is asked to send, so a model that cannot read them, a read
      // the API refuses and bytes that do not match their checksum all refuse the turn instead of dropping them.
      let plan: TurnSendPlan = promptRefusal === undefined
        ? await this.turnSendPlan(session, images, turn.signal)
        : { ok: false, reason: promptRefusal };
      if ('ok' in plan && plan.ok && promptImages !== undefined && promptImages.length > 0) {
        const combined = [...(plan.input?.images ?? []), ...promptImages];
        const invalid = validateImageAttachments(combined);
        if (invalid !== undefined) {
          // The prompt's own images are already prepared by nax; a combined-list refusal uses the same public prefix.
          promptRefusal = `images not sent: ${invalid}`;
          refusalCode = 'images_refused';
          plan = { ok: false, reason: promptRefusal };
        } else {
          plan = { ok: true, input: { images: combined } };
        }
      }
      // Fix round 1 (F1): a run that stopped while the plan was being made reads nothing for it and has nothing left
      // to re-arm.
      if (!this.accepting()) return;
      // A stop that landed while this turn was still preparing refuses to send it — whether what stood in front of the
      // send was the expansion or the image reads; the tail below re-arms the idle timer, so the session takes the next
      // input the way it does after any finished turn. Nothing is sent for it and there is no refusal and no
      // `input_expanded` note, because the person asked for no turn. A halt or a close during the preparation is
      // already fenced by `accepting()` above.
      const stoppedByTurn = heldBeforeSend && turn.signal.aborted;
      // Branch fix B3: a preparation that ended this way writes no turn line at all, so the API — which reads a turn's
      // ending from `turn_end` — would never ask for the thread's waiting check again. A follow-up the person queued
      // while the first message was still in flight would then wait for the minute-scale sweep or the session's own
      // end. This line is that ending, and nothing else: no assistant turn, no refusal, no notes.
      if ('stopped' in plan || stoppedByTurn) writer.turnStopped(messageId);
      else {
        if (expansionLine !== undefined) writer.inputExpanded(expansionLine);
        if (plan.ok) {
          // Session adapters may return the stream directly or resolve it asynchronously; await handles both forms.
          // A resolved void means the adapter has no more events for this turn, not a failed session.
          const stream = plan.input === undefined ? await session.send(sendText) : await session.send(sendText, plan.input);
          if (stream !== undefined && stream !== null) for await (const event of stream) {
            if (!this.accepting()) break;
            if (event?.type === 'turn_start') this.activeTurnId = event.turnId;
            if (event?.type === 'turn_end') this.activeTurnId = null;
            if (event?.type === 'turn_end' && rejectedModel(event, this.row()?.assign.thread?.backend)) {
              const error = { code: 'model_not_found', message: MODEL_UNAVAILABLE };
              this.consume({ ...event, status: 'errored', output: '', error }, writer);
              failure = error;
              break;
            }
            this.consume(event, writer);
          }
          if (this.accepting()) writer.flush();
        } else {
          this.refuseTurn(writer, session.id, refusalCode, plan.reason);
        }
      }
    } catch (error) {
      failure = error;
    } finally {
      this.releaseTurn();
    }
    // A halted or sealed run is fenced, not fed: no idle timer, no failure of its own, and nothing on the stream.
    if (!this.accepting()) return;
    if (failure !== null) {
      if (!this.closing) await this.failSession();
      return;
    }
    this.armIdle();
  }

  /**
   * US-012: what this turn sends. A turn with no images sends its text alone — exactly the call it made before images
   * existed, with no second argument — and reads nothing. A turn with images asks the session whether its model reads
   * them first, so a model that does not refuses the turn without a single image read, and only then reads and
   * verifies them.
   *
   * B3: both awaits take the turn's own signal, so a stop that lands while the model question or the reads are pending
   * ends this plan rather than letting it fetch images for a turn that will not be sent.
   */
  private async turnSendPlan(session: AgentSession, images: readonly ThreadImageRef[] | undefined, turnSignal: AbortSignal): Promise<TurnSendPlan> {
    if (images === undefined || images.length === 0) return { ok: true };
    if (!((await session.acceptsImages?.()) ?? false)) return { ok: false, reason: IMAGES_UNSUPPORTED_REASON };
    // Fix round 1 (F1): that answer is awaited, so the run may have stopped while it was pending. A stopped run reads
    // nothing: the images would be fetched for a turn that can no longer be sent, and a long read would outlive the
    // halt that made it pointless.
    if (!this.accepting() || turnSignal.aborted) return { stopped: true };
    const prepared = await prepareTurnImages({
      jobId: this.jobId,
      leaseEpoch: this.leaseEpoch,
      refs: images,
      fetcher: this.deps.host.threadImages,
      // Either lifetime ends the read: the run's (a halt, a cancel, a close) or the turn's (a `THREAD_STOP_TURN`).
      signal: AbortSignal.any([this.toolLifetime.signal, turnSignal]),
    });
    return prepared.ok ? { ok: true, input: { images: prepared.images } } : prepared;
  }

  /**
   * US-012: a turn the run could not send, reported as the two lines the API ingest reads as one finished, errored
   * assistant message: a `turn_start` and its `turn_end`, sharing a fresh turn id, with no output, zero usage and no
   * cost. Nothing is thrown and the session is left open — the person resends, or picks a model that reads images.
   */
  private refuseTurn(writer: ThreadEventWriter, sessionId: string, code: 'images_refused' | 'mcp_prompt_refused', reason: string): void {
    const turnId = randomUUID();
    const at = this.deps.now().toISOString();
    writer.event({ type: 'turn_start', sessionId, turnId, at, metadata: {} });
    writer.event({
      type: 'turn_end',
      sessionId,
      turnId,
      at,
      status: 'errored',
      output: '',
      usage: { inputTokens: 0, outputTokens: 0 },
      costUsd: 0,
      error: { code, message: reason },
      metadata: {},
    });
  }

  /**
   * Every event of a turn is streamed; the cost of a `usage` event is added to the job's spend and may close it.
   * The writer drops a malformed chunk (a null or non-object event) with a warning, and the cost read must not
   * take the job down in its place. A halted or sealed run counts nothing: the row it would close is already closed.
   */
  private async prepareEstimate(thread: ThreadAssign): Promise<void> {
    this.estimateRates = null;
    const backend = thread.backend;
    if (backend.kind !== 'acp' || typeof backend.model !== 'string' || backend.model.length === 0 || ESTIMATE_PROVIDERS[backend.agent].length === 0) return;
    try {
      const catalog = await (this.deps.host.costCatalog ?? loadBundledCatalog)();
      const rates = resolveEstimateRates(catalog, backend);
      if (rates === undefined) {
        this.deps.log.warn('thread cost estimate: model not in catalog', {
          jobId: this.jobId, threadId: thread.threadId, agent: backend.agent, model: backend.model,
        });
        return;
      }
      this.estimateRates = rates;
    } catch (error) {
      this.deps.log.warn('thread cost estimate catalog unavailable', { jobId: this.jobId, error });
    }
  }

  private consume(raw: SessionEvent, writer: ThreadEventWriter): void {
    if (!this.accepting()) return;
    let event = raw;
    if (typeof event === 'object' && event !== null) {
      if (event.type === 'approval_resolved') this.reviewBindings.release(event.requestId);
      else if (event.type === 'approval_requested') {
        event = enrichApproval(event, this.nativeExposure, this.reviewBindings, this.deps.now().getTime());
      }
    }
    let estimatedCostUsd: number | undefined;
    if (typeof event === 'object' && event !== null && event.type === 'usage' && event.costSource === 'unpriced' && this.estimateRates !== null) {
      const estimate = estimateUsageCost(this.estimateRates, event);
      estimatedCostUsd = typeof estimate === 'number' ? estimate : undefined;
      writer.event(estimatedCostUsd !== undefined ? { ...event, estimatedCostUsd } : event);
    } else if (this.resolvedModel && (event?.type === 'usage' || event?.type === 'turn_end')) {
      // Each line can reach the API in its own ingest batch. Both may contribute a cost row.
      writer.event({ ...event, resolvedModel: this.resolvedModel });
    } else {
      writer.event(event);
    }
    if (typeof event !== 'object' || event === null || event.type !== 'usage') return;
    // External nax-agent data: a cost that is not a finite, non-negative number is not a cost. A NaN would disable
    // the cap for the rest of the job and a negative value would un-count spend.
    const costUsd: unknown = event.costUsd;
    if (typeof costUsd !== 'number' || !Number.isFinite(costUsd) || costUsd < 0) return;
    // The API-price estimate of an unpriced agent counts toward the cap like cost (owner ruling 2026-12-10), the
    // same sum the API checks a send against. It is written on the line only, never as cost.
    const estimate = estimatedCostUsd !== undefined && Number.isFinite(estimatedCostUsd) && estimatedCostUsd >= 0 ? estimatedCostUsd : 0;
    this.spent += costUsd + estimate;
    if (this.spent >= this.maxCostUsd) this.requestClose('cost_cap');
  }

  private releaseTurn(): void {
    const worktreeUse = this.projectWorktreeUse;
    if (worktreeUse !== null) {
      const lastUsedAt = this.deps.now().getTime();
      void stampProjectWorktreeUse(this.deps.host.homeDir, worktreeUse.threadId, worktreeUse.repoIds, lastUsedAt)
        .catch((error: unknown) => this.deps.log.warn('thread worktree last-use stamp failed', {
          jobId: this.jobId, threadId: worktreeUse.threadId, error: errorMessage(error),
        }));
    }
    // US-004: a turn's ending is when the drafts it wrote reach the API. The pass is queued, never awaited here.
    if (this.accepting()) void this.specUploader?.pass();
    // STEER-ENH-1: the turn owns its still-pending steers until it ends, and its ending is their verdict.
    this.releasePendingSteers();
    this.activeTurnId = null;
    this.turnRunning = false;
    // The turn's own lifetime ends with it: nothing of this turn is left to stop, and the next turn gets its own.
    this.turnAbort = null;
    const done = this.turnDone;
    this.turnDone = null;
    done?.();
  }

  /** thread-web-trust: how many approval reviews are bound right now (observed by specs). */
  get webReviewBindingCount(): number {
    return this.reviewBindings.size;
  }

  get isClosing(): boolean {
    return this.closing || this.halted;
  }

  get idleSince(): number | null {
    return this.idleAbort && !this.turnRunning && !this.closing && this.accepting() ? this.idleAt : null;
  }

  releaseIdle(): void {
    if (this.idleSince !== null) this.requestClose('idle');
  }

  /** The idle timer runs only while no turn does; its expiry closes the run. */
  private armIdle(): void {
    this.stopIdle();
    if (!this.accepting() || this.closing) return;
    const abort = new AbortController();
    this.idleAbort = abort;
    this.idleAt = this.deps.now().getTime();
    const dueAtMs = this.idleAt + this.deps.tuning.threadIdleMs;
    void this.deps.sleep(this.deps.tuning.threadIdleMs, abort.signal).then(() => {
      // A sleeper that returns before the injected clock reaches the deadline cannot pace the timer: it neither
      // expires now nor re-arms, because either would busy-loop instead of waiting out `threadIdleMs`.
      if (abort.signal.aborted || this.deps.now().getTime() < dueAtMs) return;
      this.requestClose('idle');
    }, (error: unknown) => this.deps.log.warn('thread idle wait failed', { jobId: this.jobId, error: errorMessage(error) }));
    // US-003: last, once the timer is armed, so the listener reads a run whose `idleSince` is already set. A run
    // that took the early return above arms nothing and reports nothing.
    this.deps.onIdle?.();
  }

  private stopIdle(): void {
    this.idleAbort?.abort();
    this.idleAbort = null;
  }

  /** A RUNNING run stamps `heartbeatAt` every `threadHeartbeatMs`, until the close stops it. */
  private startHeartbeat(): void {
    this.stopHeartbeat();
    // A run that has already ended (a close that landed while the stream was coming up) never starts one.
    if (this.ended || this.closing || !this.accepting()) return;
    const abort = new AbortController();
    this.heartbeatAbort = abort;
    void this.heartbeat(abort.signal);
  }

  private async heartbeat(signal: AbortSignal): Promise<void> {
    for (;;) {
      const dueAtMs = this.deps.now().getTime() + this.deps.tuning.threadHeartbeatMs;
      try {
        await this.deps.sleep(this.deps.tuning.threadHeartbeatMs, signal);
      } catch (error) {
        this.deps.log.warn('thread heartbeat wait failed', { jobId: this.jobId, error: errorMessage(error) });
        return;
      }
      // Same rule as the idle timer: a wait that returns before the clock reaches its deadline cannot pace the
      // heartbeat, and re-arming it would spin.
      if (signal.aborted || this.deps.now().getTime() < dueAtMs) return;
      if (!this.accepting()) return;
      // A run that has ended stamps nothing more: its close already sealed the row.
      if (this.ended) return;
      try {
        this.events.snapshot({ heartbeatAt: this.deps.now().toISOString() });
      } catch (error) {
        // A journal that refuses one snapshot (a closed or failing database) must not reach this void-fired loop
        // as an unhandled rejection, and must not kill the liveness signal: the next interval tries again.
        this.deps.log.warn('thread heartbeat snapshot failed', { jobId: this.jobId, error: errorMessage(error) });
      }
    }
  }

  private stopHeartbeat(): void {
    this.heartbeatAbort?.abort();
    this.heartbeatAbort = null;
  }

  /** B3b-R3: the first close reason wins, and the turn check is made before the close's first await. */
  private requestClose(reason: ThreadCloseReason): void {
    if (this.closing || this.halted) return;
    this.closing = true;
    this.closeReason = reason;
    this.closeFailed = false;
    this.startClose();
  }

  private async failSession(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.closeReason = SESSION_ERROR;
    this.closeFailed = true;
    this.startClose();
  }

  /**
   * A startup failure owns the row: the run fails the way a failure after RUNNING does, and it is written once.
   * A close that is already running keeps its own reason: the failure is read by the close owner, which replaces
   * that reason with the failure.
   */
  private requestFailure(): void {
    if (this.closing || this.halted) return;
    this.closing = true;
    this.closeReason = SESSION_ERROR;
    this.closeFailed = true;
    this.startClose();
  }

  /**
   * The one close owner. It waits for the RUNNING-to-stream-ready window, so a close that landed inside it seals
   * the stream that the window produced instead of one that does not exist yet.
   */
  private startClose(): void {
    if (this.closeStarted) return;
    this.closeStarted = true;
    this.toolLifetime.abort();
    this.worktreeLease?.revoke();
    this.boundPublishReads();
    void this.finishRun(this.closeReason, this.closeFailed);
  }

  /**
   * The close waits for accepted publishes, which still have to commit their mocks, so their reads go on for a bounded
   * time. A cancel stops them at once (`requestCancel`), as a halt does.
   */
  private boundPublishReads(): void {
    const { signal } = this.publishReads;
    if (this.livePublish?.publishing !== true || signal.aborted) return;
    void this.deps.sleep(THREAD_MOCK_READS_CLOSE_MS, signal).then(() => this.publishReads.abort());
  }

  /**
   * The one close and the one fail: the idle timer stops, a running turn is cancelled and waited out inside the one
   * close budget, the session is closed with what is left of it, the stream is sealed, the logs drain under the
   * transition, the heartbeat stops, and the row ends `UPLOADING` → the terminal state. `failed` seals the stream
   * with `session_failed` and ends `FAILED`.
   *
   * Review-1125 finding 9: the budget starts here, after the startup window and any live publish — coordination, not
   * settlement — so a transcript finalizer that is still held when it runs out cannot keep the run from sealing its
   * stream, ending its row and stopping its timers. The session close is started either way; only its wait is cut.
   */
  private async finishRun(reason: ThreadCloseReason | typeof SESSION_ERROR, failed: boolean): Promise<void> {
    try {
      // The RUNNING-to-stream-ready window owns the stream while it is open: the close waits for it, so a cancel
      // that lands there seals a stream that exists rather than none.
      await this.awaitStartup();
      // A stream that never came up owns the row: the run fails, and a cancel that was pending does not get a
      // terminal transition of its own.
      const startupFailure = this.startupFailure;
      if (startupFailure !== null) {
        this.events.lifecycle('error', `runner error: ${startupFailure}`);
        reason = SESSION_ERROR;
        failed = true;
      }
      this.stopIdle();
      // A halt that lands before the close does: the row is left as it stands and nothing more is written.
      if (this.halted) return;
      // R-M1: queued publications are skipped once a cancel or halt is requested, so only the running one is left; it
      // is bounded by the git step timeouts, and the close waits for it so its `published` line is written.
      await this.livePublish?.wait();
      if (this.halted) return;
      const deadlineMs = this.openCloseBudget();
      if (this.turnRunning) {
        // A cancel that throws must not abandon the close: the stream still gets sealed and the row still ends.
        try {
          this.session?.cancel(reason);
        } catch (error) {
          this.deps.log.warn('thread session cancel failed', { jobId: this.jobId, error: errorMessage(error) });
        }
        if (!(await this.settleWithin(this.turnSettled, deadlineMs))) {
          // The turn is fenced, not waited for: the close goes on without its transcript.
          this.deps.log.warn('thread turn did not settle within the close budget', { jobId: this.jobId, leaseEpoch: this.leaseEpoch });
        }
      }
      if (this.halted) return;
      // US-004: the pending pass and one final pass before the session closes, on their own budget: a hung upload
      // spends it and the close goes on. This wait is the last place a draft of this session can reach the API. R-M2:
      // the pass is not part of the close budget, so the session close gets back whatever the pass spent.
      const specPassStart = this.deps.now().getTime();
      if (this.specUploader !== null) {
        const settled = await this.settleWithin(this.specUploader.close(), specPassStart + THREAD_SPEC_UPLOAD_CLOSE_MS);
        if (!settled && !this.halted) {
          this.deps.log.warn('thread spec upload did not finish within the close budget', { jobId: this.jobId, leaseEpoch: this.leaseEpoch });
        }
      }
      if (this.halted) return;
      const specPassMs = Math.max(0, this.deps.now().getTime() - specPassStart);
      await this.closeHeldSession(deadlineMs + specPassMs);
      // A halt that landed while the turn settled or the session closed: nothing after this writes a stream line.
      if (this.halted) return;
      const writer = this.writer;
      if (writer !== null) {
        writer.flush();
        if (failed) writer.failed(reason);
        else writer.closed(reason);
      }
      // The stream is sealed. A turn that settles from here writes no line, re-arms no timer and journals nothing.
      this.terminalWritten = true;
      this.transcriptLifetime.abort();
      await this.awaitLogs(this.deps.logs.drain(this.jobId, this.leaseEpoch, this.deps.tuning.logDrainTimeoutMs));
      this.stopHeartbeat();
      if (this.halted) return;
      this.events.transition('UPLOADING');
      if (failed) this.events.transition('FAILED', reason);
      else this.events.transition(reason === 'cancelled' ? 'CANCELLED' : 'COMPLETED', reason);
      this.deps.logs.stopJob(this.jobId, this.leaseEpoch);
      this.deps.journal.markDone(this.jobId, this.leaseEpoch);
    } catch (error) {
      this.deps.log.error('thread run could not be finished', { jobId: this.jobId, error: errorMessage(error) });
    } finally {
      this.releaseEnd();
    }
  }

  /** A drain that times out is reported; the bundle the API builds carries the rest of the stream. */
  private async awaitLogs(drained: Promise<DrainResult>): Promise<void> {
    if ((await drained) !== 'timeout') return;
    const seconds = Math.max(1, Math.round(this.deps.tuning.logDrainTimeoutMs / 1000));
    this.events.lifecycle('warn', `log upload did not finish within ${seconds} s; the bundle fills the rest`);
  }

  /** The promise `start` resolves on covers the whole run: it resolves on a halt, an abandon or a terminal end. */
  private async waitForEnd(): Promise<void> {
    if (this.halted || this.ended) return;
    await new Promise<void>((resolve) => this.endWaiters.push(resolve));
  }

  private releaseEnd(): void {
    this.ended = true;
    for (const resolve of this.endWaiters.splice(0)) resolve();
  }

  /** A failure or a cancellation before RUNNING: the row is told and marked done, and no stream line is written. */
  private endBeforeRunning(to: 'FAILED' | 'CANCELLED', reason: string): void {
    this.events.transition(to, reason);
    this.deps.journal.markDone(this.jobId, this.leaseEpoch);
  }

  /** A throw in `start` still ends the job legally: RUNNING has no direct way to FAILED. */
  private async failSafe(error: unknown): Promise<void> {
    if (this.halted) return;
    this.deps.log.error('thread run failed', { jobId: this.jobId, error: errorMessage(error) });
    try {
      this.stopIdle();
      this.stopHeartbeat();
      if (this.events.currentState() === 'RUNNING') {
        this.events.lifecycle('error', `runner error: ${sanitizeDiagnostic(errorMessage(error))}`);
        this.events.transition('UPLOADING');
        this.events.transition('FAILED', SESSION_ERROR);
      } else {
        this.events.transition('FAILED', `runner error: ${sanitizeDiagnostic(errorMessage(error))}`);
      }
      this.deps.journal.markDone(this.jobId, this.leaseEpoch);
    } catch (inner) {
      this.deps.log.error('thread failure could not be recorded', { jobId: this.jobId, error: errorMessage(inner) });
    } finally {
      await this.closeHeldSession();
      this.releaseEnd();
    }
  }

  /**
   * B3b-R2: a thread command is applied synchronously — `CommandHandler.handle` is awaited inline by the sync loop,
   * so a command never waits on a turn, a close or a drain. A `THREAD_INPUT` that returns `ok` has already claimed
   * the turn slot, so a second one in the same batch sees `turn_running` (B3-R5, no input queue).
   */
  command(type: 'THREAD_INPUT' | 'THREAD_STOP_TURN' | 'THREAD_CLOSE' | 'THREAD_PUBLISH' | 'THREAD_STEER', payload: unknown): ThreadCommandOutcome;
  command(type: ThreadCommandType, payload: unknown): ThreadCommandOutcome | Promise<ThreadCommandOutcome>;
  command(type: ThreadCommandType, payload: unknown): ThreadCommandOutcome | Promise<ThreadCommandOutcome> {
    if (type === 'THREAD_INPUT' && this.closing && this.closeReason === 'idle') {
      return { result: 'rejected', detail: 'idle_released' };
    }
    if (this.closing || this.halted) return { result: 'rejected', detail: 'session_closed' };
    const action = this.row()?.assign.thread?.action;
    if (action === 'PUBLISH' || action === 'DISCARD') return { result: 'rejected', detail: 'no_session' };
    // A command only applies once the run can actually keep it: the row goes RUNNING before `openStream` awaits
    // its way to the writer, and in that window a turn could not be streamed — so the run is not ready yet.
    if (this.events.currentState() !== 'RUNNING' || this.writer === null) return { result: 'rejected', detail: 'session_not_ready' };
    // US-013: a PROJECT session has worktrees of its own to publish, so only a WORKSPACE session — which has none —
    // keeps the `not_repo_thread` refusal. A PROJECT session's payload names one of its worktrees, or is refused
    // `no_worktree` by the live publish.
    if (type === 'THREAD_PUBLISH' && this.row()?.assign.thread?.kind === 'WORKSPACE') return { result: 'rejected', detail: 'not_repo_thread' };
    if (type === 'THREAD_PUBLISH') return this.livePublish?.command(payload) ?? { result: 'rejected', detail: 'session_not_ready' };
    switch (type) {
      case 'THREAD_INPUT': return this.applyInput(payload);
      case 'THREAD_STEER': return this.applySteer(payload);
      case 'THREAD_ANSWER': return this.applyAnswer(payload);
      case 'THREAD_STOP_TURN':
        if (payload && typeof payload === 'object' && 'expectedTurnId' in payload &&
          (!this.activeTurnId || payload.expectedTurnId !== this.activeTurnId)) {
          return { result: 'rejected', detail: 'turn_changed' };
        }
        return this.applyStopTurn();
      case 'THREAD_CLOSE': return this.applyClose();
      default: return { result: 'rejected', detail: 'unsupported' };
    }
  }

  /** A steer ack is synchronous; only its eventual application is reported to the thread stream. */
  private applySteer(payload: unknown): ThreadCommandOutcome {
    const message = readInput(payload);
    if (message === null || message.images !== undefined) return { result: 'rejected', detail: 'invalid payload' };
    const report = (applied: boolean) => this.writer?.steerResult(message.messageId, applied);
    if (!this.turnRunning) { report(false); return { result: 'ok' }; }
    try {
      const result = this.session?.steer?.(message.text);
      if (result === undefined || result.status !== 'accepted') { report(false); return { result: 'ok' }; }
      this.trackedWeb?.recordMessage(message.text);
      // STEER-ENH-1: an accepted steer is this turn's until it settles — or until the turn ends first, which the
      // turn's own release reports. Whichever comes first writes the one verdict for it.
      const entry = { reported: false };
      this.pendingSteers.set(message.messageId, entry);
      void result.applied.then(
        (applied) => this.settleSteer(message.messageId, entry, applied),
        () => this.settleSteer(message.messageId, entry, false),
      );
    } catch {
      report(false);
    }
    return { result: 'ok' };
  }

  /**
   * One accepted steer's answer arrived. A steer the turn's ending already reported is dropped: it was still pending
   * when the turn finished, and that unapplied verdict stands.
   */
  private settleSteer(messageId: string, entry: { reported: boolean }, applied: boolean): void {
    if (entry.reported) return;
    entry.reported = true;
    if (this.pendingSteers.get(messageId) === entry) this.pendingSteers.delete(messageId);
    this.writer?.steerResult(messageId, applied);
  }

  /**
   * STEER-ENH-1: a turn that ends with a steer still pending reports it unapplied, once. A session may drop an
   * accepted steer's `applied` promise (a cancelled, stopped or failed turn), and the API waits on a line per steer:
   * without this the message stays in flight forever.
   */
  private releasePendingSteers(): void {
    const pending = [...this.pendingSteers.entries()];
    this.pendingSteers.clear();
    for (const [messageId, entry] of pending) {
      if (entry.reported) continue;
      entry.reported = true;
      this.writer?.steerResult(messageId, false);
    }
  }

  /** The turn starts in the background; the ack does not wait for it. */
  private applyInput(payload: unknown): ThreadCommandOutcome {
    const message = readInput(payload);
    if (message === null) return { result: 'rejected', detail: 'invalid payload' };
    if (this.livePublish?.publishing) return { result: 'rejected', detail: 'publishing' };
    if (this.turnRunning) return { result: 'rejected', detail: 'turn_running' };
    // US-012: the image refs travel with the turn; it reads and verifies them itself, and a refusal is a turn of its
    // own, so the ack is still `ok` — a refused turn is a finished turn the person can answer by resending.
    void this.runTurn(message.messageId, message.text, message.images);
    return { result: 'ok' };
  }

  /** nax-agent decides whether the ask is still answerable; its status is the ack's detail when it is not. */
  private applyAnswer(payload: unknown): ThreadCommandOutcome | Promise<ThreadCommandOutcome> {
    // thread-web-trust US-003: a grant-bearing answer is validated against its binding before the ordinary decoder.
    const trust = typeof payload === 'object' && payload !== null && !Array.isArray(payload)
      ? readWebTrust(payload as Record<string, unknown>)
      : undefined;
    if (trust === null) return { result: 'rejected', detail: 'invalid payload' };
    const answer = readAnswer(payload);
    if (answer === null) return { result: 'rejected', detail: 'invalid payload' };
    const session = this.session;
    if (session === null) return { result: 'rejected', detail: 'session_not_ready' };
    if (trust !== undefined) return this.applyGrantAnswer(session, answer.requestId, trust);
    try {
      const status: unknown = session.answer(answer.requestId, answer.reply);
      if (status instanceof Promise) {
        return status.then((value: string) => value === 'accepted' ? { result: 'ok' as const } : { result: 'rejected' as const, detail: String(value) })
          .catch((error: unknown) => {
            this.deps.log.warn('thread session answer failed', { jobId: this.jobId, error: errorMessage(error) });
            return { result: 'rejected' as const, detail: 'unknown' };
          });
      }
      return status === 'accepted' ? { result: 'ok' } : { result: 'rejected', detail: String(status) };
    } catch (error) {
      // A throwing answer must not escape `command`: the sync loop awaits `CommandHandler.handle` inline. nax-agent
      // throws `AGENT_SESSION_INVALID_ANSWER` for a request id it never issued, so the ask is gone either way — the
      // same `unknown` its non-throwing path answers for a request that is no longer pending.
      this.deps.log.warn('thread session answer failed', { jobId: this.jobId, error: errorMessage(error) });
      return { result: 'rejected', detail: 'unknown' };
    }
  }

  /**
   * thread-web-trust US-003: an allow that vouches for the bound review. Every check runs before `session.answer`; the
   * grant is applied only on a synchronous `accepted`, before the resumed tool continuation, and through exactly the
   * bound count (a later read stays unvouched). The binding is consumed first, so a replay finds none. A
   * promise-returning answer is forwarded as before but never grants.
   */
  private applyGrantAnswer(session: AgentSession, requestId: string, trust: NonNullable<ReturnType<typeof readWebTrust>>): ThreadCommandOutcome | Promise<ThreadCommandOutcome> {
    const exposure = this.nativeExposure;
    const binding = this.reviewBindings.get(requestId);
    const refusal = refuseGrant(trust, binding, exposure, this.deps.now().getTime());
    if (refusal !== null || binding === undefined || exposure === null) {
      return { result: 'rejected', detail: `web trust refused: ${refusal ?? 'no review'}` };
    }
    this.reviewBindings.release(requestId);
    let status: unknown;
    try {
      status = session.answer(requestId, { decision: 'allow' });
    } catch (error) {
      this.deps.log.warn('thread session answer failed', { jobId: this.jobId, error: errorMessage(error) });
      return { result: 'rejected', detail: 'unknown' };
    }
    if (status instanceof Promise) {
      // Not native: the answer still stands, but trust is never applied after the continuation may have resumed.
      return status.then((value: string) => value === 'accepted' ? { result: 'ok' as const } : { result: 'rejected' as const, detail: String(value) })
        .catch((error: unknown) => {
          this.deps.log.warn('thread session answer failed', { jobId: this.jobId, error: errorMessage(error) });
          return { result: 'rejected' as const, detail: 'unknown' };
        });
    }
    if (status !== 'accepted') return { result: 'rejected', detail: String(status) };
    exposure.grant('until-next-read', binding.readCount);
    return { result: 'ok' };
  }

  /**
   * `THREAD_STOP_TURN` stops the turn, never the session: the row stays RUNNING and may run another turn.
   *
   * B3: a turn that is still reading its images has not reached the session yet, so the stop also ends that work
   * through the turn's own abort — its fence then refuses to send. The session's cancel stays as it was (it is a
   * no-op while the session has no turn of its own), so a turn already sent is cancelled exactly as before.
   */
  private applyStopTurn(): ThreadCommandOutcome {
    if (this.turnRunning) {
      this.turnAbort?.abort();
      // A cancel that throws must not escape `command`: the sync loop awaits `CommandHandler.handle` inline.
      try {
        this.session?.cancel('stopped');
      } catch (error) {
        this.deps.log.warn('thread session cancel failed', { jobId: this.jobId, error: errorMessage(error) });
      }
    }
    return { result: 'ok' };
  }

  /** B3b-R2: the close runs in the background; the ack does not wait for it. */
  private applyClose(): ThreadCommandOutcome {
    this.requestClose('closed');
    return { result: 'ok' };
  }

  /**
   * B3b-R3: before RUNNING the request only records `cancelRequestedAt` — the next start step ends CANCELLED; while
   * RUNNING it closes the run with `cancelled`; while it is already closing it changes nothing. Only a terminal row
   * answers false.
   */
  requestCancel(): boolean {
    const row = this.row();
    if (row === null || isTerminalState(row.state)) return false;
    if (row.cancelRequestedAt === null) {
      this.deps.journal.updateJob(this.jobId, this.leaseEpoch, { cancelRequestedAt: this.deps.now().toISOString() });
    }
    this.publishReads.abort();
    const action = row.assign.thread?.action;
    if (this.events.currentState() !== 'RUNNING') this.toolLifetime.abort();
    if (this.events.currentState() === 'RUNNING' && action !== 'PUBLISH' && action !== 'DISCARD') this.requestClose('cancelled');
    return true;
  }

  /**
   * Daemon stop: the run's background tasks stop writing, the session is closed without waiting, and `start`
   * resolves without waiting for the turn. The close promise is kept so each later wait on it is bounded.
   */
  halt(): void {
    this.halted = true;
    this.toolLifetime.abort();
    this.publishReads.abort();
    this.worktreeLease?.revoke();
    this.transcriptLifetime.abort();
    // US-011: the exposure is unsubscribed at once, so a daemon that is stopping writes no further snapshot. The flush
    // itself is awaited where a halt can be: `stopTrackedWeb` retains it, and `start`'s cleanup awaits the same promise,
    // so a snapshot queued just before this halt is on disk before the run is done (fix round 1, F1).
    void this.stopTrackedWeb();
    this.stopIdle();
    this.stopHeartbeat();
    // A bounded close wait races this, so a halt never leaves a timer behind for a row nobody will read.
    const settleHalt = this.settleHalt;
    this.settleHalt = null;
    settleHalt?.();
    if (this.turnRunning) {
      try {
        this.session?.cancel('halted');
      } catch (error) {
        this.deps.log.warn('thread session cancel failed', { jobId: this.jobId, error: errorMessage(error) });
      }
    }
    const session = this.session;
    this.session = null;
    if (session !== null) this.startSessionClose(session);
    this.deps.logs.stopJob(this.jobId, this.leaseEpoch);
    this.releaseEnd();
  }

  /** `session.close()` is called once per run; a throw is logged and the stored promise still resolves. */
  private startSessionClose(session: AgentSession): void {
    if (this.sessionClose !== null) return;
    // thread-mcp US-015: the MCP pool goes with the session it serves, after the session has let its last tool call
    // finish — the same order the exposure takes. It is taken off the run here, so a second close path closes nothing
    // twice, and a pool close that fails is reported rather than replacing the run's own ending.
    const mcp = this.sessionMcp;
    this.sessionMcp = null;
    // US-011: the exposure's persistence ends with the session it belongs to, after the close has let any last web
    // tool finish — so the close promise the run waits on is also the one that has flushed the last snapshot.
    // `Promise.resolve().then(...)` starts the close inside the chain: a `close()` that throws before it answers is
    // the same failed close as one that rejects, so the pool and the exposure are still released and the run ends.
    this.sessionClose = Promise.resolve()
      .then(() => session.close())
      .catch((error: unknown) => {
        this.deps.log.warn('thread session close failed', { jobId: this.jobId, error: errorMessage(error) });
      })
      .then(() => this.closeSessionMcp(mcp))
      .then(() => this.stopTrackedWeb());
  }

  /**
   * thread-mcp US-015: the pool a session's MCP providers ran on. It is closed once, after the session's own close, and
   * a close that throws — or rejects — is reported and never turns into the run's own failure: the row has already
   * been told how this run ended.
   */
  private async closeSessionMcp(mcp: SessionMcp | null): Promise<void> {
    if (mcp === null) return;
    try {
      await mcp.close();
    } catch (error) {
      this.deps.log.warn('thread MCP pool close failed', { jobId: this.jobId, error: errorMessage(error) });
    }
  }

  /**
   * Retire the epoch's credentials, bounded session close and any publish already mutating its worktree.
   */
  async abandon(): Promise<void> {
    this.halt();
    const row = this.row();
    this.deps.journal.abandon(this.jobId, this.leaseEpoch);
    if (row !== null) {
      try {
        await this.deps.host.credentials.release(row);
      } catch (error) {
        this.deps.log.warn('credential release failed', { jobId: this.jobId, error: errorMessage(error) });
      }
    }
    // US-011: the row is read before `abandon` drops it, and the run's retained one covers a row it read even earlier;
    // this is the release `start()`'s own finally then repeats once a still-pending `open` has settled.
    await this.releaseProviderKeys(row);
    await Promise.all([this.awaitSessionClose(), this.livePublish?.wait()]);
  }

  /**
   * Waits for the stored session close for at most what is left of `deadlineMs` — a full `threadCloseTimeoutMs` when
   * the wait is not part of the run's close. An exhausted budget still starts nothing less: the close was already
   * started by its one owner, and this only reports that the run is not waiting for it any longer. A timeout is
   * reported and never fatal. With `open` still pending there is no close to await — the session `open` resolves is
   * closed then, unawaited.
   */
  private async awaitSessionClose(deadlineMs: number = this.freshCloseDeadline()): Promise<void> {
    const close = this.sessionClose;
    if (close === null) return;
    const remaining = deadlineMs - this.deps.now().getTime();
    if (remaining <= 0) {
      this.deps.log.warn('thread session close timed out', { jobId: this.jobId, leaseEpoch: this.leaseEpoch });
      return;
    }
    const abort = new AbortController();
    const timedOut = this.deps.sleep(remaining, abort.signal).then(() => true);
    try {
      if (await Promise.race([close.then(() => false), timedOut])) {
        this.deps.log.warn('thread session close timed out', { jobId: this.jobId, leaseEpoch: this.leaseEpoch });
      }
    } finally {
      abort.abort();
    }
  }
}

/** What the PR step needs from a run: the host's seam and the inputs the publish cannot supply. */
export interface ThreadPrStepDeps {
  readonly host: ThreadHostDeps;
  readonly log: Logger;
  readonly sleep: Sleep;
  /** The job's clock, in wall-clock milliseconds (the same one `trackedRun` bounds a call with). */
  readonly nowMs: () => number;
  /** A cancel was requested or the run was halted. */
  readonly isCancelled: () => boolean;
}

/**
 * US-010: one publication's PR step. It gives both publish paths the same seam, the same default and the same inputs
 * the publish cannot build — the git credentials are re-acquired inside the step (US-008), because session setup
 * released the checkout's long before a publish runs. US-013: the worktree, branch and (for a PROJECT worktree) the
 * repository it opens the pull request on come from the target the publication named.
 */
export function threadPrStep(
  deps: ThreadPrStepDeps,
  row: JobRow,
  thread: ThreadAssign,
  target: ThreadPublishPrTarget,
): (prBody: string) => Promise<ThreadPublishedPr> {
  const pullRequest = deps.host.publishPullRequest ?? publishThreadPullRequest;
  return (prBody) => pullRequest({
    git: deps.host.git,
    credentials: deps.host.credentials,
    row,
    worktree: target.worktree,
    feature: target.feature,
    title: thread.title ?? target.feature,
    prBody,
    ...(target.repo === undefined ? {} : { repo: target.repo }),
    runTool: (argv, env) => runForgeTool(deps, target.worktree, argv, env),
    baseEnv: withoutCredentialVars(process.env),
    isCancelled: deps.isCancelled,
    sleep: (ms) => deps.sleep(ms),
    timeoutMs: () => THREAD_PR_TIMEOUT_MS,
    log: deps.log,
  });
}

/**
 * One gh / glab call of the PR step: the job's shims first on `PATH` (so the credential shim answers, and no token
 * reaches argv or the environment), the worktree as its directory, and `THREAD_PR_TIMEOUT_MS` as its bound. A cancel
 * or a halt ends the call, which the PR step reports as a stop — the publication then writes no line.
 *
 * The owned-process ledger (`daemon/owned-processes.ts`) covers thread backend processes, not this bounded tool call,
 * so nothing is journaled here: the call is killed by this watcher or ends on its own within the timeout.
 */
async function runForgeTool(
  deps: ThreadPrStepDeps,
  worktree: string,
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<ProcResult> {
  const path = env['PATH'] ?? '';
  const resolved = [Bun.which(argv[0] ?? '', { PATH: path }) ?? argv[0] ?? '', ...argv.slice(1)];
  return trackedRun(resolved, {
    cwd: worktree,
    env,
    deadlineMs: deps.nowMs() + THREAD_PR_TIMEOUT_MS,
    nowMs: deps.nowMs,
    isStopped: deps.isCancelled,
    onProcess: () => undefined,
  });
}
