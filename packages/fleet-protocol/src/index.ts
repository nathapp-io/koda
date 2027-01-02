/**
 * Koda fleet protocol (spec docs/superpowers/specs/2026-09-29-fleet-s1-dispatch-design.md).
 * Shared by apps/api (type-only) and apps/runner. Bump FLEET_PROTOCOL_VERSION on any
 * incompatible wire change. v2 (S1.5): approval relay. v3 (S2a): logs stream over
 * PUT /fleet/runner/jobs/:jobId/logs/:stream; a v3 runner sends no `log` sync events.
 * v4 (S5a): THREAD jobs, `threadBackends` and `archivedThreadIds`; the API places a THREAD
 * job only on a v4 runner.
 */
export const FLEET_PROTOCOL_VERSION = 4 as const;

export * from './nax-config-paths';
export * from './config-jobs';
export * from './threads';
export * from './agent-jobs';
export * from './phase-jobs';
export * from './thread-doc-paths';
export * from './thread-mocks';
export type {
  ThreadSpecRefusalReason,
  ThreadSpecRefusalReport,
  ThreadSpecRefusalReportResponse,
  ThreadSpecRefusedReason,
  ThreadSpecVersionRefusal,
  ThreadSpecVersionUpload,
  ThreadSpecVersionUploadResponse,
} from './threads';
import type { ConfigJobKind, ConfigJobResult } from './config-jobs';
import type { AgentAssign, AgentJobResult } from './agent-jobs';
import type { PhaseAssign, PhaseJobResult } from './phase-jobs';
import type { ThreadAcpModelEfforts, ThreadAnswerPayload, ThreadAssign, ThreadBackends, ThreadCommandType, ThreadInputPayload, ThreadSteerPayload } from './threads';

/** S1.5 §1.6: `gated` and `escalate` relay nax bash asks to the approvals inbox (protocol v2 runners only). */
export type BashMode = 'raw' | 'gated' | 'escalate';

export type RunnerOs = 'darwin' | 'linux';
export type RunnerArch = 'arm64' | 'x64';
export type NaxProtocol = 'acp' | 'native';
export type RunnerExecutor = 'host';

/**
 * #207: nax's verdict on initialising the resolved config's interaction plugin (`nax config --json` `interaction`).
 * Absent on a report: the runner's nax is too old to say, which placement treats as unknown, never as a misfit.
 */
export interface InteractionCheck {
  ok: boolean;
  /** `config.interaction.plugin`; null when the config has no interaction section. */
  plugin: string | null;
  /** Set when `ok` is false: nax's error code, e.g. TELEGRAM_NOT_CONFIGURED. */
  code?: string;
}

export interface ProfileNeeds {
  description?: string;
  protocol: NaxProtocol;
  providers: string[];
  sandbox: boolean;
  /** #207: this profile's resolved config (base config included). */
  interaction?: InteractionCheck;
}

/** nax's verdict on one provider, mirroring `nax auth list --json` without account labels (slice 3 design §1.1). */
export type RunnerCredentialExec = 'served' | 'declined' | 'error';
export interface RunnerCredentialStored { kind: 'api-key' | 'oauth'; expires?: string; expired: boolean }
export interface RunnerCredential {
  providerId: string;
  /** nax's verdict: stored, exec-served or ambient. Placement follows it (it ignores access-token expiry on purpose). */
  available: boolean;
  stored: RunnerCredentialStored | null;
  /** Present when nax `auth.source` is exec. */
  exec?: RunnerCredentialExec;
  ambient: boolean;
}

/**
 * Validated by the server (#161): `nax.protocols` non-empty and unique; at most 64 profiles
 * named /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, each with at most 16 providers; at most 64
 * credentials; `stored.expires`, when present, must parse as a date. Whole report at most 64 KiB.
 */
export interface RunnerCapabilities {
  nax: { version: string; protocols: NaxProtocol[] };
  sandbox: { available: boolean; probedAt: string; error?: string };
  profiles: Record<string, ProfileNeeds>;
  credentials: RunnerCredential[];
  tools: { git: boolean; gh: boolean; glab: boolean };
  executors: RunnerExecutor[];
  /** S1.5 §3: present only when the runner hosts the nax approval relay (protocol v2, nax >= 0.83.0). */
  approvals?: { relay: true };
  /** #207: the machine's base nax config (no profile), which a job dispatched with no profiles runs on. */
  interaction?: InteractionCheck;
  /** Fleet S3 §3: the runner executes CONFIG_EDIT / CONFIG_DRIFT jobs. Absent on older runners (permanent misfit `config_jobs`). */
  configJobs?: true;
  /** Fleet S5a §3: native models and ACP agents the runner can serve a thread with. Absent on older runners. */
  threadBackends?: ThreadBackends;
  /** Native catalog models available beyond the configured native models; additive for older APIs. */
  threadNativeCatalog?: string[];
  /** Per-model ACP effort choices reported by agents such as Cursor. */
  threadAcpModelEfforts?: ThreadAcpModelEfforts;
  /** Fleet S5a §4: the runner writes thread docs and runs PUBLISH / DISCARD jobs. Absent on older runners. */
  threadWrite?: true;
  /** Can enforce read/ask/full thread profiles. */
  threadModes?: true;
  /** Fleet S5b: the runner hosts PROJECT threads with no checkout. Absent on older runners. */
  projectThreads?: true;
  /** Fleet S5b: the runner proxies koda API tools into a session. Absent on older runners (no tools on the ASSIGN). */
  kodaTools?: true;
  /** Fleet S5b: the runner fetches a PROJECT session's repositories and hosts code tools over them. Absent on older runners. */
  projectCode?: true;
  /** thread-web-tools: the runner supports web tools on native thread sessions. */
  threadWeb?: true;
  /** thread-images: the runner accepts image inputs on thread sessions. */
  threadImages?: true;
  /** thread-mcp: the runner supports MCP servers on native thread sessions. */
  threadMcp?: true;
  /** thread-mcp-composer: the runner supports SSE MCP transport, catalog and input expansion. */
  threadMcpComposer?: true;
  /** thread-mcp-oauth: the runner supports project MCP OAuth access tokens. */
  threadMcpOAuth?: true;
  /** thread-publish-pr: the runner can push published thread work and open draft PRs. */
  threadPublishPr?: true;
  /** mock-publish: the runner writes the approved mocks on PUBLISH. Absent on older runners. */
  threadMocks?: true;
  /** thread-steer: the runner hands a text to the turn that is running. Absent on older runners, whose steers wait. */
  threadSteer?: true;
  /** Fleet S5b 1d: the runner hosts WORKSPACE threads with no checkout. Absent on older runners. */
  workspaceThreads?: true;
  /** The runner supports PROJECT thread worktrees. Absent on older runners. */
  threadWorktrees?: true;
  /** The runner lists and stops what its jobs leave behind. */
  leftovers?: true;
  /** The runner cleans up completed and idle thread worktrees. Absent on older runners. */
  worktreeCleanup?: true;
  /** A service manager starts the runner again after it exits; a runner without this field is never asked to restart. */
  restart?: true;
  /** The runner uploads thread spec versions and reports their committed hashes. Absent on older runners. */
  threadSpecVersions?: true;
  /** Fleet PR review: nax supports injected bot forge identity and `nax bot review`. */
  botReview?: true;
  /** Fleet PR fix: nax supports `nax bot fix --no-rereview` in addition to bot review. */
  botFix?: true;
  /** nax supports caller rulings for an explicit FIX assignment. */
  botRulings?: true;
  /**
   * Provider credential vault (C10 US-010): the runner's nax serves koda's provider keys through a
   * local exec helper, so a job on this machine does not need `nax auth` per provider. Absent on
   * older runners, and the credential board then reads that runner as "vault off".
   */
  providerVault?: true;
  agentsRun?: true;
  /** Missions: the runner runs PHASE jobs. Absent on older runners, which never get one. */
  missions?: true;
  /** Mission review: an older runner omits this and gets no mission review. */
  missionReview?: true;
  /** agents run resolves explore without any installed agents. */
  builtinExplore?: true;
  /** The runner sets job variables on the job process it starts. Absent on older runners. */
  jobVariables?: true;
  /** The runner gives an ask or full thread session its variables. Absent on older runners, where such a thread waits. */
  threadVariables?: true;
}

export interface EnrollRequest {
  enrollmentToken: string;
  name: string;
  os: RunnerOs;
  arch: RunnerArch;
  daemonVersion: string;
  protocolVersion: number;
  bootId: string;
  labels: string[];
  capabilities: RunnerCapabilities;
}

export interface EnrollResponse {
  runnerId: string;
  apiKey: string;
}

export interface RunnerIdentity {
  id: string;
  name: string;
  labels: string[];
  capacity: number;
  enabled: boolean;
}

// ---- Slice 2: jobs and sync (spec §3.2, §5) ----

export type FleetJobStateName =
  | 'QUEUED' | 'ASSIGNED' | 'RUNNING' | 'UPLOADING'
  | 'COMPLETED' | 'FAILED' | 'ESCALATED' | 'CRASHED' | 'CANCELLED';
export type FleetJobKindName = 'RUN' | 'PLAN' | ConfigJobKind | 'THREAD' | 'REVIEW' | 'FIX' | 'AGENT' | 'PHASE';
export type FleetCommandTypeName = 'ASSIGN' | 'CANCEL' | 'READOPT' | 'ABANDON' | 'APPROVAL_ANSWER' | ThreadCommandType;
export type RunnerEventType = 'state' | 'snapshot' | 'lifecycle' | 'log' | 'approval_request';

/** A runner-reported transition (§5.4 runner-owned rows only). */
export interface StateEventPayload { to: FleetJobStateName; reason?: string; exitCode?: number }

/** S1b §1.2: one PRD user story, as the runner read it from nax's prd.json. */
export interface SnapshotStory {
  id: string;
  /** At most 80 UTF-16 units. */
  title: string;
  /** nax's story status, passed through (`pending`, `in-progress`, `passed`, ...). */
  status: string;
  attempts: number;
  /** nax's `dependencies`, at most 10 ids. */
  dependsOn: string[];
}

/** Mirror of nax status.json (§5.2 step 5). Every field optional; absent = unchanged. */
export interface SnapshotEventPayload {
  naxRunId?: string;
  naxLogRunId?: string;
  naxCostRunId?: string;
  progress?: Record<string, unknown>;
  currentStoryId?: string | null;
  currentPhase?: string | null;
  /** Decimal string, at most 4 fraction digits, e.g. "1.2345". */
  costSpentUsd?: string;
  heartbeatAt?: string;
  finishResult?: string;
  escalationReason?: string;
  resultBranch?: string;
  resultSha?: string;
  resultPrUrl?: string;
  /** S6 K3: outcome of a FIX job. */
  fixOutcome?: 'pushed' | 'nothing';
  /** Result of a FIX job's PR-ready action. */
  fixReady?: { markedReady: boolean; readyHeld?: string; replied?: number; resolved?: number };
  /** S1b §1.1: outcome of the runner's work-in-progress push after an unfinished RUN.
   *  `pushed` | `none` | `failed:<reason>` (printable ASCII, at most 200 chars of reason). */
  wipPush?: string;
  /** S1b §1.2: the PRD's stories in PRD order, sent only when changed. At most 100 stories and 8 KiB serialized. */
  stories?: SnapshotStory[];
  /** S1b §1.2: true when the runner cut `stories` to fit; sent with `stories`. */
  storiesTruncated?: boolean;
  /** S2b (j): nax post-run stage statuses (`status.json` `postRun.<stage>.status`), passed through.
   *  Each at most 32 printable ASCII chars; only stages nax wrote a status for. Absent = unchanged.
   *  `workflowStep` is nax's workflow step (`status.json` `workflow.step`, US-003). */
  postRun?: { acceptance?: string; regression?: string; finish?: string; workflowStep?: string };
  /** Log events dropped by the runner's rate limit since the last snapshot (§3.2). */
  droppedLogs?: number;
  /** Fleet S3 §3 (D475): a config job's result; files at most 50 x 512 chars, output at most 8 KiB. */
  configResult?: ConfigJobResult;
  agentResult?: AgentJobResult;
  phaseResult?: PhaseJobResult;
}

/** STYLE-3: `details` is a free-form array of structured items the runner wants attached to a lifecycle event
 *  (e.g. the unsafe names left out of a bundle). The server ignores it; it is opaque telemetry. */
export interface LifecycleEventPayload { level: 'info' | 'warn' | 'error'; message: string; details?: readonly unknown[] }
/** At most 8 KiB of text (§3.2). */
export interface LogEventPayload { stream: 'stdout' | 'stderr' | 'run'; text: string }

// ---- S1.5 slice 2a: approval relay (spec §3, §4) ----

/** The choices nax offers on a bash ask; `allow-remember` only when nax can remember it. */
export type ApprovalOption = 'allow' | 'allow-remember' | 'deny';

/** Cap for `command` and `rawDetail` (UTF-8 bytes); keeps the event under the 16 KiB sync payload limit. */
export const APPROVAL_TEXT_MAX_BYTES = 12_288;

/**
 * One nax bash ask, relayed by the runner (spec §1.2, plan D256/D283). `command` is nax's masked command; on a
 * detail the runner could not parse, `command` is '' and `rawDetail` holds nax's text. `commandTruncated` is true
 * when either text was cut to the cap; such an ask can only be denied.
 */
export interface ApprovalRequestEventPayload {
  /** nax's request id, `ask-<hex>`. */
  naxAskId: string;
  /** ISO time: nax's `createdAt + timeout` (plan D257). */
  deadlineAt: string;
  command: string;
  commandTruncated: boolean;
  maskedCount: number;
  root: string;
  stage: string;
  storyId: string | null;
  featureName: string;
  reason: string;
  options: ApprovalOption[];
  rawDetail?: string;
}

/** Server -> runner: the human's answer to one ask. */
export interface ApprovalAnswerPayload { approvalId: string; naxAskId: string; choice: ApprovalOption }

export interface RunnerEvent {
  /** Per job and lease epoch, starting at 1, contiguous. */
  seq: number;
  type: RunnerEventType;
  payload: StateEventPayload | SnapshotEventPayload | LifecycleEventPayload | LogEventPayload | ApprovalRequestEventPayload;
}

export interface JobReport { jobId: string; leaseEpoch: number; events: RunnerEvent[] }
/** A rejected CANCEL with this detail leaves the running job's verdict to its state reports. */
export const CANCEL_CUTOFF_DETAIL = 'cancel cutoff passed';
export type CommandAckResult = 'ok' | 'rejected';
export interface CommandAck { commandId: string; leaseEpoch: number; result: CommandAckResult; detail?: string }
/** Fleet S5b 1c-b: `repoId` asks for one project repository's read-only token (a PROJECT session). */
export interface TokenRequest {
  jobId: string;
  leaseEpoch: number;
  repoId?: string;
  fresh?: true;
  /** PHASE jobs only: asks for the token that can push. Without it a PHASE job's token is read-only. */
  push?: true;
}

/**
 * Provider vault: one scoped provider key the runner asks for on behalf of a job it holds
 * (spec §"US-006"). `providerId` is the nax provider id, `^[a-z0-9][a-z0-9._-]{0,47}$`.
 */
export interface ProviderKeyRequest { jobId: string; leaseEpoch: number; providerId: string; refusedFingerprint?: string }

/** Job variables: the runner asks for the variables of a job it holds, again for every start. */
export interface JobVariableRequest {
  jobId: string;
  leaseEpoch: number;
  /** Asks for the names and hosts of the job's masked variables too. */
  masked?: true;
}

/**
 * One masked value, asked for by name while the job runs. The API answers a RUN, AGENT, FIX or PHASE job; that it is the
 * fix step of a FIX job, never its review step, is for the runner to decide.
 */
export interface MaskedValueRequest { jobId: string; leaseEpoch: number; name: string }

export type WorktreeRemovalReason = 'pr_done' | 'idle';
export interface RemovedWorktree { threadId: string; repoId: string; reason: WorktreeRemovalReason }
export interface RunnerDiskUsage { threadsBytes: number; workspaceBytes: number; measuredAt: string }
export interface RunnerHousekeepingReport { removedWorktrees: RemovedWorktree[]; diskUsage?: RunnerDiskUsage }
export interface DoneWorktree { threadId: string; repoId: string; feature: string; headSha?: string }

/** What a finished job left running on this runner. */
export interface JobLeftovers { jobId: string; processes: number; programs: string[] }

export interface SyncRequest {
  protocolVersion: number;
  bootId: string;
  daemonVersion: string;
  /** Sent on the first sync after boot and whenever it changes. */
  capabilities?: RunnerCapabilities;
  freeSlots: number;
  /** Number of idle, non-closing thread sessions; absent on older runners. */
  idleThreadSessions?: number;
  jobs: JobReport[];
  commandAcks: CommandAck[];
  tokenRequests: TokenRequest[];
  /** Optional: absent on peers that do not use the provider vault. At most 64 entries. */
  providerRequests?: ProviderKeyRequest[];
  /** Optional: absent on peers that do not use job variables. At most 16 entries. */
  variableRequests?: JobVariableRequest[];
  /** Optional: absent on peers that do not use masked variables. At most 64 entries. */
  maskedValueRequests?: MaskedValueRequest[];
  housekeeping?: RunnerHousekeepingReport;
  /** Complete list from the newest look; empty means nothing was found, absent means no new look to report. */
  leftovers?: JobLeftovers[];
}

export interface GitIdentity { name: string; email: string }

/** ASSIGN carries everything the runner needs; never a secret (git tokens come via gitTokens). */
export interface ReviewDecision { id: string; statement: string; source?: string }

export interface CallerRuling { item: string; ruling: string; by: string; at: string }

/**
 * Fleet #370 (C11): the repo's rule override, read at assignment time and sent with the ASSIGN.
 * `rules` are the rule files the job runs with instead of the ones in its checkout, `rulesMode` says
 * whether they merge with the repo's own rules (`merge`) or replace them (`replace`), and `context` is
 * the project context the job runs with (`append` merges it with the project's own, `replace` takes
 * its place). `sha256` is the hash of the stored override, so the runner and the job record name the
 * same override.
 */
export interface RuleOverrideAssign {
  sha256: string;
  rulesMode: 'merge' | 'replace';
  rules: { path: string; content: string }[];
  context?: { content: string; mode: 'append' | 'replace' };
}

// ---- Flow handoff (#477): the record a chat run hands to a flow ----

/** At most this many distinct run ids in one handoff record. */
export const HANDOFF_MAX_RUNS = 20;
/** The sum of the UTF-8 byte lengths of every record file's content is at most this many bytes. */
export const HANDOFF_RECORD_MAX_BYTES = 524288;
/** A run id is one path segment: nax run ids are UUIDs. */
export const HANDOFF_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The files of a run's record a handoff carries. */
export const HANDOFF_RECORD_FILES = ['result.json', 'ledger.md'] as const;

/** One file of one run's record: the file's name, its modification time and its content. */
export interface HandoffRecordFile {
  runId: string;
  file: (typeof HANDOFF_RECORD_FILES)[number];
  mtimeMs: number;
  content: string;
}

/**
 * Whether the text of a record file can be stored and written as it is.
 *
 * The record travels through JSON (the API stores it in JSONB columns, the runner writes it to the
 * checkout), and neither can hold a NUL or an unpaired surrogate: PostgreSQL's JSONB refuses them
 * outright, and UTF-8 has no encoding for an unpaired surrogate. A record file that carries one is
 * refused whole; its bytes are never rewritten to make them storable, because a rewritten file is not
 * the file the chat run produced.
 */
export function isStorableRecordText(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0) return false;                          // a NUL
    if (code >= 0xd800 && code <= 0xdbff) {                // a high surrogate
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;    // without its low half
      index += 1;                                          // the pair is one character
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;                                        // a low surrogate without its high half
    }
  }
  return true;
}

/** The record an ASSIGN carries for a handoff RUN: the runner restores it before nax starts. */
export interface HandoffAssign {
  record: HandoffRecordFile[];
}

export interface AssignPayload {
  jobId: string;
  command: FleetJobKindName;
  repo: { provider: 'github' | 'gitlab'; owner: string; name: string; defaultBranch: string; cloneUrl: string };
  ref: string;
  feature: string;
  planFrom: string | null;
  profiles: string[];
  /** Decimal string. */
  maxCostUsd: string;
  bashMode: BashMode;
  /** S1.5 §1.6: seconds nax waits on a bash ask; 30..3600. Used only when bashMode is not raw. */
  approvalTimeoutSec: number;
  gitIdentity: GitIdentity;
  /** Fleet S5a: present only for THREAD jobs. */
  thread?: ThreadAssign;
  agent?: AgentAssign;
  /** Missions: present only for PHASE jobs. */
  phase?: PhaseAssign;
  /** Fleet PR review and fix: present only for REVIEW and FIX jobs. */
  review?: {
    prNumber: number;
    botLogin: string;
    decisions?: ReviewDecision[];
    /** FIX-only snapshot; internal ruling ids never leave the API. */
    rulings?: { headSha: string; rulings: CallerRuling[] };
    /** FIX-only: allow nax to trust detected checks for this assignment. */
    trustDetectedChecks?: true;
  };
  /** PLAN only: the branch the PRD must name (a thread PLAN). */
  expectBranch?: string;
  /**
   * Fleet #370: the repo's rule override, read when the job was assigned. Present only on the nax
   * commands (RUN, PLAN, REVIEW, FIX, AGENT, PHASE); a THREAD turn and a config job never carry one.
   */
  ruleOverride?: RuleOverrideAssign;
  /**
   * Fleet #477: the record of the chat run a handoff flow took over. Present only on a handoff RUN:
   * the runner restores the record into its checkout before nax starts.
   */
  handoff?: HandoffAssign;
}
export interface ReadoptPayload { naxRunId: string | null }
export interface AbandonPayload { reason: 'stale_lease' | 'job_terminal' }

export interface FleetCommandOut {
  commandId: string;
  type: FleetCommandTypeName;
  jobId: string;
  leaseEpoch: number;
  payload: AssignPayload | ReadoptPayload | AbandonPayload | ApprovalAnswerPayload | ThreadInputPayload | ThreadSteerPayload | ThreadAnswerPayload | Record<string, never>;
}

/** Fleet S5b 1c-b: `repoId`, present only on a read-only per-repository mint, says which repository the token is for. */
export interface GitToken { jobId: string; token: string; expiresAt: string; username: 'x-access-token' | 'oauth2'; repoId?: string }
export interface GitTokenError { jobId: string; reason: string; repoId?: string }
export interface JobAck { jobId: string; ackedSeq: number }

/**
 * One provider key handed to a job (spec §"US-006"). `account` is the nax account label the key is
 * stored under (`koda:<scope lowercase>:<name>`), so a rotation reads as a new key rather than a
 * silent overwrite; `expiresAt` is the ISO end of the ten-minute lease and `fingerprint` the
 * non-reversible id of the key it carries.
 */
export interface ProviderKeyGrant {
  jobId: string;
  providerId: string;
  key: string;
  /** ISO time: the end of the hand-out lease. */
  expiresAt: string;
  account: string;
  fingerprint: string;
}

/** Why a requested provider key was not granted (fixed reason codes). */
export type ProviderKeyErrorReason = 'none' | 'job_not_active' | 'vault_off' | 'sign_in_required';
export interface ProviderKeyError { jobId: string; providerId: string; reason: ProviderKeyErrorReason }

/** One environment variable for a job process. `value` is secret: held in memory only, never logged or stored. */
export interface JobVariable { name: string; value: string }
/** A variable whose value is masked: its name and the hosts the value may be sent to, never the value. */
export interface MaskedVariable { name: string; hosts: string[] }
/**
 * Every variable in the job's scope, never a part of them; `variables` is empty when the scope has none.
 * `masked` is present only when the request asked for it, and never for a thread.
 */
export interface JobVariableGrant { jobId: string; variables: JobVariable[]; masked?: MaskedVariable[] }
/** Why a job's variables were not handed out (fixed reason codes). */
export type JobVariableErrorReason = 'job_not_active' | 'not_eligible' | 'store_unavailable' | 'limit_exceeded';
export interface JobVariableError { jobId: string; reason: JobVariableErrorReason }

/** The value of one masked variable. `value` is secret: held in memory only, never logged or stored. */
export interface MaskedValue { jobId: string; name: string; value: string }
/** Why a masked value was not handed out (fixed reason codes). */
export type MaskedValueErrorReason = 'job_not_active' | 'not_eligible' | 'store_unavailable' | 'not_usable';
export interface MaskedValueError { jobId: string; name: string; reason: MaskedValueErrorReason }

export interface SyncResponse {
  jobAcks: JobAck[];
  commands: FleetCommandOut[];
  gitTokens: GitToken[];
  /** Plan D7: why a requested token was not minted (fixed reason codes). */
  gitTokenErrors: GitTokenError[];
  /** Plan D7: reported jobs the server does not know; the runner abandons them. */
  unknownJobIds: string[];
  /** Provider vault: the keys this sync granted. Optional, so a peer that does not use the vault is unaffected. */
  providerKeys?: ProviderKeyGrant[];
  /** Provider vault: why a requested key was not granted. Optional, like `providerKeys`. */
  providerKeyErrors?: ProviderKeyError[];
  /** Job variables: the variables this sync handed out. Optional, like `providerKeys`. */
  jobVariables?: JobVariableGrant[];
  /** Job variables: why a requested job got none. Optional, like `providerKeys`. */
  jobVariableErrors?: JobVariableError[];
  /** Masked values handed out. Present, like `maskedValueErrors`, only when the request carried `maskedValueRequests`. */
  maskedValues?: MaskedValue[];
  /** Why a requested masked value was not handed out. */
  maskedValueErrors?: MaskedValueError[];
  /** Fleet S5a: archived thread ids the runner should close; at most THREAD_LIMITS.maxArchivedThreadIds. */
  archivedThreadIds?: string[];
  /** Completed PROJECT thread worktrees the runner may safely clean up. */
  doneWorktrees?: DoneWorktree[];
  /** Current slot limit when a compatible queued turn needs one idle session to yield. */
  threadCapacityPressure?: number;
  /**
   * The runner should re-probe its capabilities now; absent otherwise. Additive and optional, so
   * the protocol version does not move: a peer that does not know it ignores it.
   */
  reprobe?: true;
  /** The runner should exit so that it is started again; a runner that does not know this field ignores it. */
  restart?: true;
  /** Ids of finished jobs whose leftovers the runner should stop. */
  stopLeftovers?: string[];
  nextPollAfterMs?: number;
}

// ---- Slice 2b: bundle upload (spec §3.3) ----

/**
 * `PUT /fleet/runner/jobs/:jobId/bundle?leaseEpoch=<epoch>` with header
 * `X-Content-SHA256` (lowercase hex of the body) and content-type `application/gzip`.
 * Fenced: the runner must hold the job's (runnerId, leaseEpoch); a stale epoch answers
 * 409 and queues an ABANDON command. Known limit (S1, documented, not fixed): a body
 * sent without `Content-Length` that crosses `FLEET_BUNDLE_MAX_BYTES` mid-stream is
 * destroyed by the server's streaming pipeline, so the client sees a connection reset
 * instead of 413. The slice 3 runner always sends `Content-Length` (it uploads a
 * finished file), so the server answers 413 before reading the body.
 */
