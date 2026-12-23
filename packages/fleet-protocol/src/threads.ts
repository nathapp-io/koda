/** Fleet S5a §1, §3: chat thread job kind, command types and wire payloads. The API mirrors the runtime values in apps/api/src/fleet/common/thread-jobs.ts. */
import type { ThreadMockSet, ThreadMockSkipReason } from './thread-mocks';

export const THREAD_JOB_KIND = 'THREAD' as const;

export function isThreadKind(command: string): command is typeof THREAD_JOB_KIND {
  return command === THREAD_JOB_KIND;
}

/** `THREAD_PUBLISH` is declared for protocol stability; nothing queues it before phase C. `THREAD_STEER` hands a text
 *  to a running turn (thread-steer); it is appended so the order of the five older commands never moves. */
export const THREAD_COMMAND_TYPES = ['THREAD_INPUT', 'THREAD_ANSWER', 'THREAD_STOP_TURN', 'THREAD_CLOSE', 'THREAD_PUBLISH', 'THREAD_STEER'] as const;
export type ThreadCommandType = (typeof THREAD_COMMAND_TYPES)[number];

/** The execution profile snapshotted by a thread turn. */
export type ThreadMode = 'read' | 'ask' | 'full';

/** The ACP backends a runner can host a thread on (thread-agents-modes). nax-agent-acp knows more; the API admits these three. */
export type ThreadAgent = 'claude' | 'codex' | 'cursor';

/** Per-agent, per-model ACP effort choices reported when a model requires a specific effort. */
export type ThreadAcpModelEfforts = Partial<Record<ThreadAgent, Record<string, string[]>>>;

/**
 * Fleet S5b §2: where a thread runs. `REPO` owns a repo checkout; `PROJECT` belongs to the project with no checkout;
 * `WORKSPACE` (fleet S5b 1d) is a personal thread with no checkout and no project repositories.
 */
export type ChatThreadKind = 'REPO' | 'PROJECT' | 'WORKSPACE';
export const CHAT_THREAD_KINDS = ['REPO', 'PROJECT', 'WORKSPACE'] as const;

export type ThreadBackend =
  | { kind: 'native'; model?: string; effort?: string }
  | { kind: 'acp'; agent: ThreadAgent; model?: string; effort?: string };

/** Runner capability report: native model ids it can serve, and an offer per ACP agent it can launch (thread-agents-modes). */
export interface ThreadBackends {
  native: string[];
  /** The agents that are launchable AND logged in: placement admits an `acp` thread only when this lists its agent. */
  acp: ThreadAgent[];
  /** Bounded discovery detail per probed agent; absent on a runner that probes none (or whose offer list is malformed). */
  acpOffers?: ThreadAcpOffer[];
}

/**
 * thread-agents-modes §1: what a runner found for one ACP agent. `loggedIn` is `null` when the agent was not probed
 * or the probe failed, which is why an offer can exist for an agent that is not in `acp`.
 */
export const ACP_PROBE_ERROR_CODES = ['timeout', 'unavailable', 'error'] as const;
export type AcpProbeErrorCode = (typeof ACP_PROBE_ERROR_CODES)[number];
/** The latest failed probe of an agent: why, and when. No agent text crosses the wire. */
export interface AcpProbeError { code: AcpProbeErrorCode; at: string }
/** A probe time: UTC ISO-8601 with at most millisecond precision, as `Date.prototype.toISOString` writes it. */
export const ACP_PROBE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export interface ThreadAcpOffer {
  agent: ThreadAgent;
  launchable: boolean;
  loggedIn: boolean | null;
  models: string[];
  efforts: string[];
  checkedAt?: string;
  lastError?: AcpProbeError;
}

/**
 * An ACP model id: a native id may also carry the `[...]` option suffix nax names models with
 * (`gpt-5.5[context=272k,reasoning=medium]`). The API mirrors this regex in thread-jobs.ts.
 */
export const ACP_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@=,[\]-]{0,127}$/;
/** An ACP effort id; the API mirrors it in thread-jobs.ts. */
export const ACP_EFFORT_RE = /^[a-z0-9_-]{1,32}$/;
/** Caps for one agent's discovery offer; the API mirrors them in thread-jobs.ts. */
export const ACP_OFFER_LIMITS = { maxEfforts: 8 } as const;

/** Fleet S5b §1: one koda API tool the API attaches to a THREAD ASSIGN so the runner can proxy it into the session. */
export interface KodaToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Fleet S5b §1: what the runner's assign parser and the API's descriptor catalog both enforce. */
export const KODA_TOOL_LIMITS = { maxTools: 32, nameRe: /^koda_[a-z][a-z_]{0,58}$/ } as const;

/**
 * Fleet S5b 1c-b §1: the caps a PROJECT session's repository list respects. `maxRepos` repositories are
 * fetchable per session; `maxUnavailable` unavailable entries are kept. The API mirrors these values in
 * apps/api/src/fleet/common/thread-jobs.ts and a spec pins the two equal (the production image does not
 * ship workspace packages).
 */
export const PROJECT_CODE_LIMITS = { maxRepos: 10, maxUnavailable: 50 } as const;

/** One repository of a PROJECT session's code context: what to clone and where from. */
export interface ProjectRepoAssign {
  repoId: string;
  owner: string;
  name: string;
  defaultBranch: string;
  cloneUrl: string;
}

/** A project repository worktree assigned to a thread session. */
export interface ThreadWorktreeAssign {
  repoId: string;
  owner: string;
  name: string;
  defaultBranch: string;
  cloneUrl: string;
  feature: string;
  baseRef: string;
  /**
   * thread-grow-in-place US-007 (branch fix B4): the forge hosting the repository, so a worktree's own PR step
   * selects gh or glab from the target repository rather than the session job's anchor repository. Absent from an
   * older API, where the job's own repository's provider is used as before.
   */
  provider?: 'github' | 'gitlab';
  /** The forge host, when the repository is not on the default one; matches the host of `cloneUrl`. */
  host?: string;
}

/** Request a PROJECT thread worktree from the runner. */
export interface ThreadOpenWorktreeRequest { repo: string; feature: string; baseRef?: string }

export type ThreadOpenWorktreeRefusal =
  | 'thread_not_project'
  | 'repo_unknown'
  | 'repo_not_fetchable'
  | 'feature_invalid'
  | 'baseRef_invalid'
  | 'forbidden'
  | 'worktree_exists'
  | 'feature_taken'
  | 'worktree_limit';

export type ThreadOpenWorktreeResponse =
  | { ok: true; worktree: ThreadWorktreeAssign; created: boolean }
  | { ok: false; reason: ThreadOpenWorktreeRefusal };

/** A project repository the session cannot read, with the reason the agent is told. */
export interface ProjectRepoUnavailable {
  owner: string;
  name: string;
  reason: 'not a GitHub repository' | 'no installation' | 'limit';
}

export type ThreadWebSearchBackend = 'tavily' | 'brave' | 'exa' | 'searxng';

export interface ThreadWebAssign {
  search?: { backend: ThreadWebSearchBackend; baseUrl?: string };
}

export const THREAD_WEB_SEARCH_BACKENDS: readonly ThreadWebSearchBackend[] = ['tavily', 'brave', 'exa', 'searxng'];

export interface ThreadSkill { name: string; dir: string; description: string }
export interface ThreadSkillSource { sourceId: string; owner: string; repo: string; sha: string; skills: ThreadSkill[] }

export interface ThreadSpecVersionUpload {
  repoId?: string;
  sha256: string;
  content: string;
}

export type ThreadSpecVersionRefusal = 'too_large' | 'hash_mismatch' | 'no_worktree';

export type ThreadSpecVersionUploadResponse =
  | { ok: true; version: number; created: boolean }
  | { ok: false; reason: ThreadSpecVersionRefusal };

/** #697: why the runner did not upload a worktree's spec file. */
export type ThreadSpecRefusedReason = 'too_large' | 'not_text' | 'unreadable';
/** #697: a refusal as the API stores and answers it: the runner's reasons plus the route's own digest refusal. */
export type ThreadSpecRefusalReason = ThreadSpecRefusedReason | 'hash_mismatch';
/** #697: the runner's refusal report, sent to the spec-version upload route instead of a draft. */
export interface ThreadSpecRefusalReport {
  repoId?: string;
  refused: { reason: ThreadSpecRefusedReason; bytes?: number };
}
export type ThreadSpecRefusalReportResponse = { ok: true } | { ok: false; reason: 'no_worktree' };

export type ThreadAction = 'SESSION' | 'PUBLISH' | 'DISCARD';
export type ThreadPublishFailReason = 'branch_moved' | 'repo_busy' | 'no_worktree' | 'git_error';
export type ThreadDiscardFailReason = 'no_worktree' | 'git_error';

/** ASSIGN's `thread` block, present only for THREAD jobs. */
export interface ThreadImageRef {
  id: string;
  mime: string;
  sha256: string;
  sizeBytes: number;
}

export type ThreadMcpTokenScheme = 'bearer' | 'raw';

export interface ThreadMcpServerAssign {
  id: string;
  url: string;
  headers: Record<string, string>;
  tokenHeader: string | null;
  /** Present only when this server uses the project's OAuth session. */
  auth?: 'oauth';
  tokenScheme: ThreadMcpTokenScheme;
  /** Absent means the existing streamable HTTP transport. */
  transport?: 'sse';
  allowedTools: string[] | null;
  timeoutMs: number;
  instructions: string | null;
  approvedTools: Record<string, string>;
  readOnlyTools: string[];
}

export interface ThreadMcpAssign {
  servers: ThreadMcpServerAssign[];
  privateHosts: string[];
}

export type ThreadPrError = 'no_credentials' | 'push_rejected' | 'push_failed' | 'pr_failed';

export type ThreadPublishedPr =
  | { url: string; number: number; created: boolean }
  | { error: ThreadPrError; detail?: string };

export type ThreadPublishPayload =
  | { repoId?: string; mocks?: ThreadMockSet }
  | { repoId?: string; openPr: true; prBody: string; mocks?: ThreadMockSet };

export const THREAD_PR_LIMITS = { maxBodyChars: 4000, maxUrlChars: 512, maxDetailChars: 500, maxNumber: 2_147_483_647 } as const;

export interface ThreadAssign {
  threadId: string;
  /** Absent on older APIs means read. */
  mode?: ThreadMode;
  action: ThreadAction;
  /** Present only for PUBLISH assignments that requested a draft PR. */
  openPr?: true;
  /** PR description, present with openPr. */
  prBody?: string;
  /** mock-publish: the approved mocks a PUBLISH writes; only for a runner advertising `threadMocks`. */
  mocks?: ThreadMockSet;
  /** Fleet S5b 1a-R1: `REPO`, `PROJECT` or `WORKSPACE`; absent means `REPO` (older API). `WORKSPACE`: a personal
   *  thread, no checkout, no project repositories. */
  kind?: ChatThreadKind;
  /** The thread's feature (branch feat/<feature>), not the job's `thread-<id>` feature. */
  feature: string;
  resume: boolean;
  instructions: string;
  backend: ThreadBackend;
  skills: ThreadSkillSource[];
  initialMessage: { messageId: string; text: string; images?: ThreadImageRef[] } | null;
  /** At most 200 characters; absent when the thread has no title. */
  title?: string;
  /** Optional web tools configuration for native thread sessions. */
  web?: ThreadWebAssign;
  /** Optional MCP server configuration for native thread sessions. */
  mcp?: ThreadMcpAssign;
  /** Fleet S5b §1: the koda tools the session exposes; present only for a SESSION on a runner advertising `kodaTools`. */
  kodaTools?: KodaToolDescriptor[];
  /**
   * Fleet S5b 1c-b: the project's repositories a PROJECT SESSION reads, when the runner advertises
   * `projectCode`. At most PROJECT_CODE_LIMITS.maxRepos entries; absent when the runner lacks the capability.
   */
  projectRepos?: ProjectRepoAssign[];
  /** Fleet S5b 1c-b: project repositories this session cannot read; at most PROJECT_CODE_LIMITS.maxUnavailable. */
  projectReposUnavailable?: ProjectRepoUnavailable[];
  /**
   * Worktrees the PROJECT session can write; absent on older runners or without the capability. US-013 (F1): a
   * PROJECT PUBLISH or DISCARD carries the one worktree it addresses (its own `feature` is the branch published and
   * discarded to) — `targetRepoId` names that worktree among them.
   */
  worktrees?: ThreadWorktreeAssign[];
  /** Repository addressed by a PUBLISH or DISCARD assignment on a worktree-capable runner. */
  targetRepoId?: string;
}

export interface ThreadInputPayload { messageId: string; text: string; images?: ThreadImageRef[] }

/**
 * thread-steer: the `THREAD_STEER` payload. The text is handed to the turn that is running, which answers with a
 * `steer_result` line naming the same message; a steer the turn never took leaves the message waiting.
 */
export interface ThreadSteerPayload { messageId: string; text: string }

export const THREAD_IMAGE_LIMITS = {
  maxImages: 10,
  maxImageBytes: 3_932_160,
  maxMessageBytes: 15_728_640,
  maxUnattachedPerUser: 20,
  mimeTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
} as const;
/** thread-web-trust: the retained reads an approval review shows (ordered by read). */
export interface ThreadWebReview {
  readCount: number;
  incomplete: boolean;
  /** Ordered by read; one read event's results share one seq. */
  reads: Array<{ seq: number; title: string; url: string }>;
}

/** thread-web-trust: the grant a reviewer sends with an allow answer. */
export interface ThreadWebTrust {
  grant: 'until-next-read';
  throughReadCount: number;
  /** Present and literally `true` only when the reviewer confirmed omitted history. */
  confirmOmitted?: true;
}

/** `webTrust` exists only on the allow variant: deny and text answers cannot carry a grant. */
export type ThreadAnswerPayload =
  | { requestId: string; text: string; decision?: never; webTrust?: never }
  | { requestId: string; decision: 'deny'; text?: never; webTrust?: never }
  | { requestId: string; decision: 'allow'; text?: never; webTrust?: ThreadWebTrust };

export const THREAD_LIMITS = { messageMaxBytes: 32_768, maxNativeModels: 32, maxNativeCatalogModels: 256, maxAcpAgents: 8, maxArchivedThreadIds: 100, maxWorktrees: 100 } as const;

/** The log stream a THREAD job writes (PUT /fleet/runner/jobs/:jobId/logs/thread). */
export const THREAD_STREAM = 'thread' as const;
export const THREAD_STREAM_LIMITS = { lineMaxBytes: 65_536, streamMaxBytes: 209_715_200 } as const;
/** Field-level limits enforced by the API parser for a `published` thread line. */
export const THREAD_PUBLICATION_LIMITS = { maxPaths: 200, maxPathChars: 512 } as const;
/** Same rule as the API's MODEL_ID_RE (apps/api/src/fleet/common/thread-jobs.ts). */
export const THREAD_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/@-]{0,127}$/;

export type ThreadCloseReason = 'idle' | 'closed' | 'cost_cap' | 'stream_cap' | 'cancelled';
export type ThreadFailReason = 'backend_unavailable' | 'agent_not_logged_in' | 'model_unknown' | 'skill_fetch_failed' | 'worktree_conflict' | 'session_error';

export interface ThreadMcpStatusLine {
  type: 'mcp_status';
  at: string;
  withheldOmitted?: number;
  servers: Array<{
    id: string;
    source: 'repo' | 'project';
    transport: 'stdio' | 'http' | 'sse';
    state: 'attached' | 'dropped';
    reason?: string;
    signInRequired?: true;
  }>;
  withheld: Array<{
    serverId: string;
    source: 'repo' | 'project';
    name: string;
    reason: 'absent-from-lock' | 'schema-changed';
    schemaHash: string;
    description: string;
  }>;
}

export interface ThreadMcpCatalogResource { uri: string; name: string; description?: string; mimeType?: string }
export interface ThreadMcpCatalogPromptArgument { name: string; description?: string; required: boolean }
export interface ThreadMcpCatalogPrompt { name: string; description?: string; arguments: ThreadMcpCatalogPromptArgument[] }
export interface ThreadMcpCatalogLine {
  type: 'mcp_catalog'; at: string; serverId: string;
  resources: ThreadMcpCatalogResource[]; prompts: ThreadMcpCatalogPrompt[]; truncated?: true;
}
export interface ThreadInputExpandedMention { ref: string; status: string; note: string }
export interface ThreadInputExpandedLine {
  type: 'input_expanded'; at: string; messageId: string;
  prompt?: { serverId: string; name: string }; mentions: ThreadInputExpandedMention[];
}

export const THREAD_MCP_CATALOG_LIMITS = {
  lineMaxBytes: 60_000,
  maxServers: 50,
  maxResources: 200,
  maxPrompts: 100,
  maxArguments: 16,
  nameMaxChars: 128,
  uriMaxChars: 1024,
  descriptionMaxChars: 300,
} as const;
export const THREAD_INPUT_EXPANDED_LIMITS = { maxMentions: 50, refMaxChars: 1200, noteMaxChars: 300 } as const;

/**
 * What a publish did with the mocks. `mockSetSha256` echoes the digest of the set the runner was sent; `mockSkip` is
 * beside it only when the runner did not commit that set. Both absent: no set was sent.
 */
export type ThreadPublishedMocks =
  | { mockSetSha256: string; mockSkip?: ThreadMockSkipReason }
  | { mockSetSha256?: never; mockSkip?: never };

/** Lines the runner writes itself; other stream lines are nax-agent SessionEvents. */
export type ThreadRunnerLine =
  | { type: 'session_started'; mode?: ThreadMode; at: string; resumed: boolean; backend: ThreadBackend; skillShas: string[]; stale?: true; staleRepoIds?: string[] }
  | { type: 'session_closed'; at: string; reason: ThreadCloseReason }
  | { type: 'input_consumed'; at: string; messageId: string }
  /**
   * The turn the person stopped while the runner was still preparing it (an MCP expansion, an image read), so it was
   * never sent. Such a turn writes no `turn_end` and no refusal, so this line is the only thing that says it is over.
   * The API asks for the thread's waiting-turn check on it, exactly as it does on a `turn_end`, instead of leaving a
   * follow-up queued behind the turn to wait for the sweep (branch fix B3).
   */
  | { type: 'turn_stopped'; at: string; messageId: string }
  | { type: 'steer_result'; at: string; messageId: string; applied: boolean }
  | { type: 'session_failed'; at: string; reason: ThreadFailReason }
  | { type: 'write_doc'; at: string; path: string; bytes: number; repoId?: string }
  | ({ type: 'published'; at: string; sha: string; paths: string[]; ignored: string[]; specPresent: boolean; specSha256?: string; pr?: ThreadPublishedPr; repoId?: string } & ThreadPublishedMocks)
  | { type: 'publish_failed'; at: string; reason: ThreadPublishFailReason; repoId?: string }
  | ThreadMcpStatusLine
  | ThreadMcpCatalogLine
  | ThreadInputExpandedLine
  | { type: 'discarded'; at: string; tipSha: string; repoId?: string }
  | { type: 'discard_failed'; at: string; reason: ThreadDiscardFailReason; repoId?: string };
