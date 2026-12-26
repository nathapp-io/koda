import { MODEL_ID_RE, THREAD_INPUT_EXPANDED_LIMITS, THREAD_MCP_CATALOG_LIMITS, THREAD_PR_LIMITS, THREAD_STREAM_LIMITS } from '../../common/thread-jobs';
import type { ThreadMode, ThreadPrError, ThreadPublishedPr } from '../../common/thread-jobs';
import type { ThreadMockSkipReason } from '@nathapp/fleet-protocol';
import { MCP_TOOL_PIN_RE } from '../../../projects/mcp/project-mcp.domain';
import { PENDING_APPROVAL_LIMITS } from '../domain/pending-approvals';
import { decodeWebReview } from '../domain/web-review';
import type { ThreadWebReview } from '../domain/web-review';

export interface InputConsumedThreadLine {
  type: 'input_consumed';
  messageId: string;
  at?: string;
}

/**
 * branch fix B3: the turn the person stopped while the runner was still preparing it (an MCP expansion, an image
 * read), so it was never sent. Such a turn writes no `turn_end` and no refusal, so this line is the only thing that
 * says it is over; the fold asks for the thread's waiting check on it.
 */
export interface TurnStoppedThreadLine {
  type: 'turn_stopped';
  messageId: string;
  at?: string;
}

/**
 * thread-steer: the running turn's verdict on one `THREAD_STEER`. `applied: true` means the turn took the text;
 * `false` means it never did (no turn, an unsupported backend, or the turn ended first), so the message waits.
 */
export interface SteerResultThreadLine {
  type: 'steer_result';
  messageId: string;
  applied: boolean;
  at?: string;
}

export interface TurnStartThreadLine {
  type: 'turn_start';
  turnId: string;
}

export interface TextDeltaThreadLine {
  type: 'text_delta';
  turnId: string;
  round: number;
  text: string;
}

export interface StreamResetThreadLine {
  type: 'stream_reset';
  turnId: string;
  round: number;
}

export const TURN_END_STATUSES = ['completed', 'cancelled', 'timed_out', 'interrupted', 'errored'] as const;
export type TurnEndStatus = (typeof TURN_END_STATUSES)[number];

export interface UsageThreadLine {
  type: 'usage';
  resolvedModel?: string;
  turnId: string;
  round: number;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  costSource?: 'computed' | 'reported' | 'unpriced';
  estimatedCostUsd?: number;
  at?: string;
}

export interface TurnEndThreadLine {
  type: 'turn_end';
  resolvedModel?: string;
  turnId: string;
  status: TurnEndStatus;
  output: string;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
  costUsd: number;
  costSource?: 'computed' | 'reported' | 'unpriced';
  error?: { code?: string; message?: string };
  outputTruncated?: boolean;
}

export interface ToolCallThreadLine {
  type: 'tool_call';
  turnId: string;
  callId: string;
  name: string;
  input: unknown;
}

export interface ToolResultThreadLine {
  type: 'tool_result';
  turnId: string;
  callId: string;
  isError: boolean;
  preview: string;
}

export interface ApprovalRequestedThreadLine {
  type: 'approval_requested';
  requestId: string;
  callId?: string;
  /**
   * thread-agents-modes US-007: the fields of an answerable, complete request. A line missing `tool`, `summary` or
   * `expiresAt` keeps today's minimal shape (above) and never becomes a pending approval; a malformed optional field
   * is dropped and the rest of the line is kept.
   */
  tool?: string;
  summary?: string;
  command?: string;
  reason?: string;
  expiresAt?: string;
  unsandboxed?: true;
  webExposure?: true;
  webReview?: ThreadWebReview;
  /** Absent on a minimal line; `false` marks a request the person cannot answer from the thread. */
  answerable?: boolean;
}

export interface ApprovalResolvedThreadLine {
  type: 'approval_resolved';
  requestId: string;
  decidedBy: string;
  decision?: 'allow' | 'deny';
}

export interface QuestionThreadLine {
  type: 'question';
  turnId: string;
  requestId: string;
  text: string;
  expiresAt: string;
  answerable: boolean;
}

/** Session lines take `at` from the runner; when it is absent the fold stamps its own time. */
export interface SessionStartedThreadLine {
  type: 'session_started';
  at?: string;
  resumed: boolean;
  /** The mode the session opened with (thread-agents-modes US-007); present only when the runner reports a valid one. */
  mode?: ThreadMode;
  /** Present only when the runner marks the session's worktree stale (fleet S5a §4). */
  stale?: true;
  staleRepoIds?: string[];
}

export interface SessionClosedThreadLine {
  type: 'session_closed';
  at?: string;
  reason: string;
}

export interface SessionFailedThreadLine {
  type: 'session_failed';
  at?: string;
  reason: string;
}

/**
 * thread-mcp US-008: one MCP server's state in a session, as the runner reported it. `reason` explains a `dropped`
 * server in the runner's own words and is absent on one that attached.
 */
export interface McpStatusThreadServerEntry {
  id: string;
  source: 'repo' | 'project';
  transport: 'stdio' | 'http' | 'sse';
  state: 'attached' | 'dropped';
  reason?: string;
  signInRequired?: true;
}

/**
 * thread-mcp US-008: one tool the session could not offer, and why — the pending-approval inbox's input. `reason` is
 * the runner's lock finding; `schemaHash` identifies the tool's schema so an approval can be matched to it.
 */
export interface McpStatusThreadWithheldEntry {
  serverId: string;
  source: 'repo' | 'project';
  name: string;
  reason: 'absent-from-lock' | 'schema-changed';
  schemaHash: string;
  description: string;
}

export interface TodoListThreadLine {
  type: 'todo_list';
  source: 'tool' | 'acp';
  items: { text: string; status: 'pending' | 'in_progress' | 'completed' }[];
  at?: string;
}

/**
 * thread-mcp US-008: the runner's MCP status for the session it just opened (protocol `ThreadMcpStatusLine`), parsed
 * as untrusted input. Every field is re-derived here, so the fold only ever sees bounded, well-typed entries.
 */
export interface McpStatusThreadLine {
  type: 'mcp_status';
  /** The runner's own time; absent when it did not carry a parsable one (the fold stamps its own). */
  at?: string;
  /** Withheld entries the runner had to drop to stay under the line cap (US-015). */
  withheldOmitted?: number;
  servers: McpStatusThreadServerEntry[];
  withheld: McpStatusThreadWithheldEntry[];
}

export interface McpCatalogThreadLine {
  type: 'mcp_catalog';
  at: string;
  serverId: string;
  resources: { uri: string; name: string; description?: string; mimeType?: string }[];
  prompts: { name: string; description?: string; arguments: { name: string; description?: string; required: boolean }[] }[];
  truncated?: true;
}

/**
 * thread-mcp-composer US-006: one `@server:uri` mention the runner expanded for a message, in nax's own note shape.
 * `status` is nax's word for how the mention resolved and `note` the line it shows beside it.
 */
export interface ThreadInputExpandedMention {
  ref: string;
  status: string;
  note: string;
}

/**
 * thread-mcp-composer US-006: the notes the runner reported for one message's expanded input, parsed as untrusted
 * input. Only the notes are carried — never the expanded body the model read.
 */
export interface InputExpandedThreadLine {
  type: 'input_expanded';
  at: string;
  messageId: string;
  prompt?: { serverId: string; name: string };
  mentions: ThreadInputExpandedMention[];
}

export type AssistantThreadLine = TurnStartThreadLine | TextDeltaThreadLine | StreamResetThreadLine | UsageThreadLine | TurnEndThreadLine;

export type ToolThreadLine = ToolCallThreadLine | ToolResultThreadLine | ApprovalRequestedThreadLine | ApprovalResolvedThreadLine;

export type SessionThreadLine = SessionStartedThreadLine | SessionClosedThreadLine | SessionFailedThreadLine;

/** Write-path lines (fleet S5a §4): the runner's own writes to the thread's worktree and its Publish or Discard results. */
export interface WriteDocThreadLine {
  repoId?: string;
  type: 'write_doc';
  at?: string;
  path: string;
  bytes: number;
}

export interface PublishedThreadLine {
  repoId?: string;
  type: 'published';
  at?: string;
  sha: string;
  paths: string[];
  ignored: string[];
  specPresent: boolean;
  /**
   * thread-spec-panel-flow US-003: the lowercase hex SHA-256 of the committed spec file, as the runner hashed it at
   * publish time. Absent on a runner that could not hash it (and on every line written before this feature), which
   * the fold reads as "no published spec" — a publish never pushes, so the forge cannot serve one.
   */
  specSha256?: string;
  pr?: ThreadPublishedPr;
  /** mock-publish: the digest of the mock set the runner was sent for this publish, echoed. */
  mockSetSha256?: string;
  /** mock-publish: why the runner did not commit that set. Only ever beside `mockSetSha256`. */
  mockSkip?: ThreadMockSkipReason;
}

export interface PublishFailedThreadLine {
  repoId?: string;
  type: 'publish_failed';
  at?: string;
  reason: string;
}

export interface DiscardedThreadLine {
  repoId?: string;
  type: 'discarded';
  at?: string;
  tipSha: string;
}

export interface DiscardFailedThreadLine {
  repoId?: string;
  type: 'discard_failed';
  at?: string;
  reason: string;
}

export type WriteThreadLine = WriteDocThreadLine | PublishedThreadLine | PublishFailedThreadLine | DiscardedThreadLine | DiscardFailedThreadLine;

export type ThreadLine = InputConsumedThreadLine | TurnStoppedThreadLine | SteerResultThreadLine | AssistantThreadLine | ToolThreadLine | QuestionThreadLine | SessionThreadLine | TodoListThreadLine | McpStatusThreadLine | McpCatalogThreadLine | InputExpandedThreadLine | WriteThreadLine;
export type ParsedThreadLine = ThreadLine | { bad: true } | { ignored: true };

/**
 * The parser's skip-silently sentinel. Tested by shape, never by `'ignored' in`: a `published` line has its own
 * `ignored` field (the paths Publish skipped), so a key test would drop every published line (#271).
 */
export const isIgnoredLine = (parsed: ParsedThreadLine): parsed is { ignored: true } =>
  !('type' in parsed) && 'ignored' in parsed;

const IGNORED_TYPES = new Set(['thinking_delta', 'compaction', 'tool_progress', 'tool_input_delta']);
const TURN_ID_MAX = 128;
/** The thread modes a `session_started` line may carry (thread-agents-modes US-007); mirrors `ThreadMode`. */
const THREAD_MODES: readonly ThreadMode[] = ['read', 'ask', 'full'];
const APPROVAL_TOOL_MAX = PENDING_APPROVAL_LIMITS.tool;
const APPROVAL_SUMMARY_MAX = PENDING_APPROVAL_LIMITS.summary;
const APPROVAL_COMMAND_MAX = PENDING_APPROVAL_LIMITS.command;
const APPROVAL_REASON_MAX = PENDING_APPROVAL_LIMITS.reason;
const MAX_TOKEN_COUNT = 2_147_483_647;
// Rounds are persisted in PostgreSQL Int columns (streamRound and usage round).
const isRound = (value: unknown): value is number => isIntegerAtLeastZero(value) && value <= 2_147_483_647;
const MAX_COST_USD = 999_999.99999999;
export const MAX_ESTIMATE_USD = 10_000;

function replaceNuls(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll(String.fromCharCode(0), '\uFFFD');
  const pending: unknown[] = [value];
  while (pending.length) {
    const current = pending.pop();
    if (current === null || typeof current !== 'object') continue;
    const container = current as Record<string, unknown>;
    for (const key of Object.keys(container)) {
      const child = container[key];
      if (typeof child === 'string') container[key] = child.replaceAll(String.fromCharCode(0), '\uFFFD');
      else if (child !== null && typeof child === 'object') pending.push(child);
    }
  }
  return value;
}

const isString = (value: unknown): value is string => typeof value === 'string';
const isIntegerAtLeastZero = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isTokenCount = (value: unknown): value is number => isIntegerAtLeastZero(value) && value <= MAX_TOKEN_COUNT;
const isTurnId = (value: unknown): value is string => isString(value) && value.length >= 1 && value.length <= TURN_ID_MAX;
const isFiniteNonNegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isNonEmptyString = (value: unknown, max: number): value is string => isString(value) && value.length >= 1 && value.length <= max;
const isIsoDate = (value: unknown): value is string => isString(value) && !Number.isNaN(Date.parse(value));
const PATH_MAX = 512;
const REASON_MAX = 64;
const PATHS_MAX = 200;
/** A commit sha as git writes it: 40 (SHA-1) or 64 (SHA-256) lowercase hex characters. */
const isCommitSha = (value: unknown): value is string => isString(value) && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
/**
 * thread-spec-panel-flow US-003: a spec file digest as the runner hashes it — exactly 64 lowercase hex characters. A
 * published line that carries anything else here is a bad line, so a mangled hash never becomes the worktree's
 * published spec identity.
 */
const isSpecSha256 = (value: unknown): value is string => isString(value) && /^[0-9a-f]{64}$/.test(value);

const isPathList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= PATHS_MAX && value.every((entry) => isNonEmptyString(entry, PATH_MAX));

const THREAD_PR_ERRORS: readonly ThreadPrError[] = ['no_credentials', 'push_rejected', 'push_failed', 'pr_failed'];

/** Parse an optional untrusted PR outcome. Invalid metadata is dropped without discarding the published line. */
function parsePublishedPr(value: unknown): ThreadPublishedPr | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (typeof value.url === 'string') {
    if (keys.length !== 3 || keys.some((key) => !['url', 'number', 'created'].includes(key))) return undefined;
    if (value.url.length < 1 || value.url.length > THREAD_PR_LIMITS.maxUrlChars ||
      !Number.isSafeInteger(value.number) || (value.number as number) < 1 || (value.number as number) > THREAD_PR_LIMITS.maxNumber ||
      typeof value.created !== 'boolean') return undefined;
    try {
      const url = new URL(value.url);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    } catch {
      return undefined;
    }
    return { url: value.url, number: value.number as number, created: value.created };
  }
  if (typeof value.error !== 'string' || !THREAD_PR_ERRORS.includes(value.error as ThreadPrError) ||
    keys.some((key) => !['error', 'detail'].includes(key)) || (keys.length !== 1 && keys.length !== 2)) return undefined;
  if (value.detail !== undefined && !isNonEmptyString(value.detail, THREAD_PR_LIMITS.maxDetailChars)) return undefined;
  return { error: value.error as ThreadPrError, ...(typeof value.detail === 'string' ? { detail: value.detail } : {}) };
}

// Keyed by the protocol type, so a reason added there does not compile here until it is listed.
const MOCK_SKIP_REASONS = {
  unsupported: true, fetch_failed: true, checksum_mismatch: true, unsafe_path: true, not_committed: true,
  too_many_paths: true, write_failed: true,
} satisfies Record<ThreadMockSkipReason, true>;

const isMockSkipReason = (value: unknown): value is ThreadMockSkipReason =>
  isString(value) && Object.keys(MOCK_SKIP_REASONS).includes(value);

/**
 * mock-publish: what a `published` line says about the mocks. A skip without a digest, or a malformed value in either
 * field, says nothing; the rest of the line still stands, so a bad value never loses a publication.
 */
function parsePublishedMocks(value: Record<string, unknown>): Pick<PublishedThreadLine, 'mockSetSha256' | 'mockSkip'> {
  const { mockSetSha256, mockSkip } = value;
  if (!isSpecSha256(mockSetSha256)) return {};
  if (mockSkip === undefined) return { mockSetSha256 };
  return isMockSkipReason(mockSkip) ? { mockSetSha256, mockSkip } : {};
}

/** Keeps the runner's `at` only when it parses as a date; the fold stamps its own time otherwise. */
function withRunnerAt<T extends SessionThreadLine | WriteThreadLine>(line: T, at: unknown, repoId?: unknown): T {
  const addressed = typeof repoId === 'string' ? { ...line, repoId } : line;
  return isIsoDate(at) ? { ...addressed, at } : addressed;
}

/**
 * thread-agents-modes US-007: keeps the answerable, complete fields of an `approval_requested` line. `tool`,
 * `summary` and `expiresAt` all have to be valid for the line to be complete — anything less keeps today's minimal
 * shape so the request never becomes a pending approval. `command`, `reason` and `unsandboxed` are optional: a
 * malformed one is dropped and the rest of the line kept. Absent `answerable` reads as true.
 */
function withApprovalFields(line: ApprovalRequestedThreadLine, value: Record<string, unknown>): ApprovalRequestedThreadLine {
  if (!isNonEmptyString(value.tool, APPROVAL_TOOL_MAX) || !isNonEmptyString(value.summary, APPROVAL_SUMMARY_MAX) || !isIsoDate(value.expiresAt)) return line;
  const complete: ApprovalRequestedThreadLine = {
    ...line, tool: value.tool, summary: value.summary, expiresAt: value.expiresAt, answerable: value.answerable !== false,
  };
  if (isNonEmptyString(value.command, APPROVAL_COMMAND_MAX)) complete.command = value.command;
  if (isNonEmptyString(value.reason, APPROVAL_REASON_MAX)) complete.reason = value.reason;
  if (value.unsandboxed === true) complete.unsandboxed = true;
  if (value.webExposure === true) {
    complete.webExposure = true;
    const webReview = decodeWebReview(value.webReview, true);
    if (webReview) complete.webReview = webReview;
  }
  return complete;
}

function parseUsage(value: Record<string, unknown>): UsageThreadLine | null {
  if (!isTurnId(value.turnId) || !isRound(value.round) ||
    !isTokenCount(value.inputTokens) || !isTokenCount(value.outputTokens) ||
    !isFiniteNonNegative(value.costUsd) || value.costUsd > MAX_COST_USD) return null;
  if (value.cacheRead !== undefined && !isTokenCount(value.cacheRead)) return null;
  if (value.cacheWrite !== undefined && !isTokenCount(value.cacheWrite)) return null;
  if (value.costSource !== undefined && !['computed', 'reported', 'unpriced'].includes(value.costSource as string)) return null;
  const line: UsageThreadLine = {
    type: 'usage', turnId: value.turnId, round: value.round,
    inputTokens: value.inputTokens, outputTokens: value.outputTokens,
    cacheRead: (value.cacheRead as number | undefined) ?? 0,
    cacheWrite: (value.cacheWrite as number | undefined) ?? 0,
    costUsd: value.costUsd,
  };
  if (typeof value.resolvedModel === 'string' && MODEL_ID_RE.test(value.resolvedModel)) line.resolvedModel = value.resolvedModel;
  if (typeof value.costSource === 'string') line.costSource = value.costSource as UsageThreadLine['costSource'];
  if (value.costSource === 'unpriced' && isFiniteNonNegative(value.estimatedCostUsd) && value.estimatedCostUsd <= MAX_ESTIMATE_USD) {
    line.estimatedCostUsd = value.estimatedCostUsd;
  }
  if (isIsoDate(value.at)) line.at = value.at;
  return line;
}

function parseTurnEnd(value: Record<string, unknown>): TurnEndThreadLine | null {
  const usage = value.usage as Record<string, unknown> | null | undefined;
  if (typeof usage !== 'object' || usage === null) return null;
  if (!TURN_END_STATUSES.includes(value.status as TurnEndStatus)) return null;
  if (!isString(value.output) || !isTokenCount(usage.inputTokens) || !isTokenCount(usage.outputTokens)) return null;
  if (usage.cacheReadTokens !== undefined && !isTokenCount(usage.cacheReadTokens)) return null;
  if (usage.cacheWriteTokens !== undefined && !isTokenCount(usage.cacheWriteTokens)) return null;
  if (!isFiniteNonNegative(value.costUsd) || value.costUsd > MAX_COST_USD) return null;
  if (value.costSource !== undefined && !['computed', 'reported', 'unpriced'].includes(value.costSource as string)) return null;
  const line: TurnEndThreadLine = {
    type: 'turn_end',
    turnId: value.turnId as string,
    status: value.status as TurnEndStatus,
    output: value.output,
    usage: {
      inputTokens: usage.inputTokens as number,
      outputTokens: usage.outputTokens as number,
      cacheReadTokens: (usage.cacheReadTokens as number | undefined) ?? 0,
      cacheWriteTokens: (usage.cacheWriteTokens as number | undefined) ?? 0,
    },
    costUsd: value.costUsd,
  };
  if (typeof value.resolvedModel === 'string' && MODEL_ID_RE.test(value.resolvedModel)) line.resolvedModel = value.resolvedModel;
  if (typeof value.costSource === 'string') line.costSource = value.costSource as TurnEndThreadLine['costSource'];
  if (value.outputTruncated === true) line.outputTruncated = true;
  if (typeof value.error === 'object' && value.error !== null) {
    const error = value.error as Record<string, unknown>;
    line.error = {
      ...(isString(error.code) ? { code: error.code } : {}),
      ...(isString(error.message) ? { message: error.message } : {}),
    };
  }
  return line;
}

/**
 * thread-mcp US-008: the `mcp_status` bounds. The line is untrusted, so every list is capped, every string is cut to
 * its field limit, and an entry that breaks any rule is dropped rather than failing the line.
 */
const MCP_SERVERS_MAX = 50;
const MCP_WITHHELD_MAX = 200;
const MCP_NAME_MAX = 128;
const MCP_DESCRIPTION_MAX = 500;
const MCP_REASON_MAX = 300;
const MCP_SOURCES: ReadonlySet<unknown> = new Set(['repo', 'project']);
const MCP_TRANSPORTS: ReadonlySet<unknown> = new Set(['stdio', 'http', 'sse']);
const MCP_STATES: ReadonlySet<unknown> = new Set(['attached', 'dropped']);
const MCP_LOCK_REASONS: ReadonlySet<unknown> = new Set(['absent-from-lock', 'schema-changed']);
const TODO_MAX_ITEMS = 30;
const TODO_MAX_TEXT = 200;
const TODO_STATUSES: ReadonlySet<unknown> = new Set(['pending', 'in_progress', 'completed']);
/**
 * An ISO 8601 instant as the runner writes it (`2026-12-05T08:00:00.000Z`), optionally with an offset. The calendar
 * fields are captured so the day can be checked against the month (see `isIsoTimestamp`).
 */
const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
/** The days each month has, February excepted (it depends on the year). */
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
/** The Gregorian leap rule: every 4 years, except centuries, which leap only every 400. */
const isLeapYear = (year: number): boolean => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
const daysInMonth = (year: number, month: number): number =>
  month === 2 && isLeapYear(year) ? 29 : MONTH_DAYS[month - 1];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * thread-todo: an ISO instant only. A todo list's time becomes the stored `updatedAt`, so a value `Date.parse`
 * accepts but that is not an instant (`December 5, 2026`, a bare date) is dropped and the fold stamps its own time.
 *
 * The day has to exist in the month and year the timestamp names: `Date.parse` normalises `2026-02-29` to 1 March and
 * `2026-02-30` to 2 March, so it alone would publish an impossible date as the stored `updatedAt` (B2). Month and day
 * `00` are rejected the same way, before `Date.parse` can complain (`2026-00-05T...` is `NaN` there anyway).
 */
const isIsoTimestamp = (value: unknown): value is string => {
  if (!isString(value)) return false;
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return false;
  return !Number.isNaN(Date.parse(value));
};

/**
 * thread-todo: the item text is stored in the `ChatThread.todos` JSONB column, which cannot hold an unpaired
 * surrogate — `JSON.stringify` writes it as a lone `\udXXX` escape and the JSONB parser rejects the whole statement,
 * failing the entire fold transaction and every line in it. The runner's text arrives already cut to
 * `TODO_MAX_TEXT` UTF-16 code units by the agent, so a cut through an astral character leaves the high half behind;
 * replacing a lone surrogate with U+FFFD keeps the line storable (and its length, so the bounds still hold).
 */
function storableTodoText(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : Number.NaN;
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value[index] + value[index + 1];
        index += 1;
        continue;
      }
      result += '\uFFFD';
      continue;
    }
    result += code >= 0xdc00 && code <= 0xdfff ? '\uFFFD' : value[index];
  }
  return result;
}

/** Cuts a string to `max` characters by code point, so a surrogate pair is never split. */
const cutTo = (value: string, max: number): string =>
  [...value].slice(0, max).join('');

/** One `servers` entry, or null when a field is missing or wrongly typed. */
function parseMcpServerEntry(value: unknown): McpStatusThreadServerEntry | null {
  if (!isRecord(value) || !isString(value.id)) return null;
  if (!MCP_SOURCES.has(value.source) || !MCP_TRANSPORTS.has(value.transport) || !MCP_STATES.has(value.state)) return null;
  // `reason` is optional, but a value that is there and is not a string is a wrongly typed field: the whole entry
  // goes, as it does for any other field (a `null` reason included — the protocol's field is a string or absent).
  if (value.reason !== undefined && !isString(value.reason)) return null;
  if (value.signInRequired !== undefined && value.signInRequired !== true) return null;
  const entry: McpStatusThreadServerEntry = {
    id: cutTo(value.id, MCP_NAME_MAX),
    source: value.source as McpStatusThreadServerEntry['source'],
    transport: value.transport as McpStatusThreadServerEntry['transport'],
    state: value.state as McpStatusThreadServerEntry['state'],
  };
  if (isString(value.reason)) entry.reason = cutTo(value.reason, MCP_REASON_MAX);
  if (value.signInRequired === true) entry.signInRequired = true;
  return entry;
}

/** One `withheld` entry, or null when a required field is missing, wrongly typed, or the schema hash is not one. */
function parseMcpWithheldEntry(value: unknown): McpStatusThreadWithheldEntry | null {
  if (!isRecord(value) || !isString(value.serverId) || !isString(value.name) || !isString(value.description)) return null;
  if (!MCP_SOURCES.has(value.source) || !MCP_LOCK_REASONS.has(value.reason)) return null;
  if (!isString(value.schemaHash) || !MCP_TOOL_PIN_RE.test(value.schemaHash)) return null;
  return {
    serverId: cutTo(value.serverId, MCP_NAME_MAX),
    source: value.source as McpStatusThreadWithheldEntry['source'],
    name: cutTo(value.name, MCP_NAME_MAX),
    reason: value.reason as McpStatusThreadWithheldEntry['reason'],
    schemaHash: value.schemaHash,
    description: cutTo(value.description, MCP_DESCRIPTION_MAX),
  };
}

/** Parses the entries of one list, dropping the malformed ones and then the cap's overflow. */
function parseMcpEntries<T>(value: unknown, parse: (entry: unknown) => T | null, max: number): T[] {
  if (!Array.isArray(value)) return [];
  const kept: T[] = [];
  for (const entry of value) {
    const parsed = parse(entry);
    if (parsed !== null) kept.push(parsed);
    if (kept.length === max) break;
  }
  return kept;
}

function parseMcpCatalog(value: Record<string, unknown>): McpCatalogThreadLine | { bad: true } {
  if (!isNonEmptyString(value.serverId, Number.MAX_SAFE_INTEGER)) return { bad: true };
  const limits = THREAD_MCP_CATALOG_LIMITS;
  let truncated = value.truncated === true;
  const bounded = (text: string, max: number): string => {
    if ([...text].length > max) truncated = true;
    return cutTo(text, max);
  };
  const resources: McpCatalogThreadLine['resources'] = [];
  if (Array.isArray(value.resources)) {
    for (const row of value.resources) {
      if (!isRecord(row) || !isNonEmptyString(row.uri, Number.MAX_SAFE_INTEGER) || !isNonEmptyString(row.name, Number.MAX_SAFE_INTEGER)) continue;
      if (row.description !== undefined && !isString(row.description)) continue;
      if (row.mimeType !== undefined && !isString(row.mimeType)) continue;
      resources.push({ uri: bounded(row.uri, limits.uriMaxChars), name: bounded(row.name, limits.nameMaxChars),
        ...(isString(row.description) ? { description: bounded(row.description, limits.descriptionMaxChars) } : {}),
        ...(isString(row.mimeType) ? { mimeType: bounded(row.mimeType, limits.descriptionMaxChars) } : {}) });
    }
  }
  const prompts: McpCatalogThreadLine['prompts'] = [];
  if (Array.isArray(value.prompts)) {
    for (const row of value.prompts) {
      if (!isRecord(row) || !isNonEmptyString(row.name, Number.MAX_SAFE_INTEGER) || !Array.isArray(row.arguments)) continue;
      if (row.description !== undefined && !isString(row.description)) continue;
      const args: McpCatalogThreadLine['prompts'][number]['arguments'] = [];
      for (const arg of row.arguments) {
        if (!isRecord(arg) || !isNonEmptyString(arg.name, Number.MAX_SAFE_INTEGER) || typeof arg.required !== 'boolean') continue;
        if (arg.description !== undefined && !isString(arg.description)) continue;
        args.push({ name: bounded(arg.name, limits.nameMaxChars), ...(isString(arg.description) ? { description: bounded(arg.description, limits.descriptionMaxChars) } : {}), required: arg.required });
      }
      if (args.length > limits.maxArguments) { args.length = limits.maxArguments; truncated = true; }
      prompts.push({ name: bounded(row.name, limits.nameMaxChars), ...(isString(row.description) ? { description: bounded(row.description, limits.descriptionMaxChars) } : {}), arguments: args });
    }
  }
  if (resources.length > limits.maxResources) { resources.length = limits.maxResources; truncated = true; }
  if (prompts.length > limits.maxPrompts) { prompts.length = limits.maxPrompts; truncated = true; }
  if (resources.length !== (Array.isArray(value.resources) ? value.resources.filter((row) => isRecord(row) && isNonEmptyString(row.uri, Number.MAX_SAFE_INTEGER) && isNonEmptyString(row.name, Number.MAX_SAFE_INTEGER)).length : 0)) truncated = true;
  if (prompts.length !== (Array.isArray(value.prompts) ? value.prompts.filter((row) => isRecord(row) && isNonEmptyString(row.name, Number.MAX_SAFE_INTEGER)).length : 0)) truncated = true;
  const line: McpCatalogThreadLine = { type: 'mcp_catalog', at: isIsoDate(value.at) ? value.at : new Date().toISOString(), serverId: bounded(value.serverId, limits.nameMaxChars), resources, prompts };
  if (truncated) line.truncated = true;
  while (Buffer.byteLength(JSON.stringify(line), 'utf8') > limits.lineMaxBytes) {
    if (line.resources.length > 0) line.resources.pop();
    else if (line.prompts.length > 0) line.prompts.pop();
    else return { bad: true };
    line.truncated = true;
  }
  return line;
}

/**
 * thread-mcp-composer US-006: the `input_expanded` line, parsed as untrusted input. `messageId` is its one required
 * field (a line without a usable one is bad); every mention is capped and cut, and a mention missing any of its three
 * strings is dropped. An ill-typed `prompt` is dropped while the line and its mentions are kept.
 */
const INPUT_EXPANDED_MESSAGE_ID_MAX = 64;
/** A mention's `status` is one of nax's words (`ok`, `error`, ...), never a paragraph. */
const INPUT_EXPANDED_STATUS_MAX = 32;

function parseInputExpandedMention(value: unknown): ThreadInputExpandedMention | null {
  if (!isRecord(value) || !isString(value.ref) || !isString(value.status) || !isString(value.note)) return null;
  const limits = THREAD_INPUT_EXPANDED_LIMITS;
  return {
    ref: cutTo(value.ref, limits.refMaxChars),
    status: cutTo(value.status, INPUT_EXPANDED_STATUS_MAX),
    note: cutTo(value.note, limits.noteMaxChars),
  };
}

function parseInputExpanded(value: Record<string, unknown>): InputExpandedThreadLine | { bad: true } {
  if (!isNonEmptyString(value.messageId, INPUT_EXPANDED_MESSAGE_ID_MAX)) return { bad: true };
  const line: InputExpandedThreadLine = {
    type: 'input_expanded',
    at: isIsoDate(value.at) ? value.at : new Date().toISOString(),
    messageId: value.messageId,
    mentions: parseMcpEntries(value.mentions, parseInputExpandedMention, THREAD_INPUT_EXPANDED_LIMITS.maxMentions),
  };
  if (isRecord(value.prompt) && isNonEmptyString(value.prompt.serverId, Number.MAX_SAFE_INTEGER) && isNonEmptyString(value.prompt.name, Number.MAX_SAFE_INTEGER)) {
    line.prompt = { serverId: cutTo(value.prompt.serverId, MCP_NAME_MAX), name: cutTo(value.prompt.name, MCP_NAME_MAX) };
  }
  return line;
}

/** thread-mcp US-008: an `mcp_status` line, bounded and typed as the fold expects it. Never fatal. */
function parseMcpStatus(value: Record<string, unknown>): McpStatusThreadLine {
  const line: McpStatusThreadLine = {
    type: 'mcp_status',
    servers: parseMcpEntries(value.servers, parseMcpServerEntry, MCP_SERVERS_MAX),
    withheld: parseMcpEntries(value.withheld, parseMcpWithheldEntry, MCP_WITHHELD_MAX),
  };
  if (isIntegerAtLeastZero(value.withheldOmitted)) line.withheldOmitted = value.withheldOmitted;
  if (isIsoDate(value.at)) line.at = value.at;
  return line;
}

/** Strictly validates the bounded whole-list todo event; unlike MCP entries, malformed elements reject the line. */
function parseTodoList(value: Record<string, unknown>): TodoListThreadLine | null {
  if (value.source !== 'tool' && value.source !== 'acp') return null;
  if (!Array.isArray(value.items) || value.items.length > TODO_MAX_ITEMS) return null;
  const items: TodoListThreadLine['items'] = [];
  for (const item of value.items) {
    if (!isRecord(item) || !isString(item.text) || !TODO_STATUSES.has(item.status)) return null;
    const text = storableTodoText(item.text.trim());
    if (text.length < 1 || text.length > TODO_MAX_TEXT) return null;
    items.push({ text, status: item.status as TodoListThreadLine['items'][number]['status'] });
  }
  const line: TodoListThreadLine = { type: 'todo_list', source: value.source, items };
  if (isIsoTimestamp(value.at)) line.at = value.at;
  return line;
}

export function parseThreadLine(raw: Buffer | string): ParsedThreadLine {
  const source = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
  if (source.length > THREAD_STREAM_LIMITS.lineMaxBytes) return { bad: true };
  let parsed: unknown;
  try {
    parsed = replaceNuls(JSON.parse(source.toString('utf8').replace(/\n$/, '').replace(/\r$/, '')) as unknown);
  } catch {
    return { bad: true };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { bad: true };
  const value = parsed as Record<string, unknown>;
  if (typeof value.type !== 'string') return { bad: true };
  if (IGNORED_TYPES.has(value.type)) return { ignored: true };
  if (['write_doc', 'published', 'publish_failed', 'discarded', 'discard_failed'].includes(value.type) && value.repoId !== undefined && !isNonEmptyString(value.repoId, 64)) return { bad: true };
  switch (value.type) {
    case 'input_consumed': {
      if (typeof value.messageId !== 'string' || value.messageId.length < 1 || value.messageId.length > 64) return { bad: true };
      const line: InputConsumedThreadLine = { type: 'input_consumed', messageId: value.messageId };
      if (typeof value.at === 'string') line.at = value.at;
      return line;
    }
    case 'turn_stopped': {
      // branch fix B3: the ending of a turn the person stopped before it was sent. It names the message it ended, like
      // `input_consumed`, and a line without a usable id can end no message.
      if (!isNonEmptyString(value.messageId, 64)) return { bad: true };
      const line: TurnStoppedThreadLine = { type: 'turn_stopped', messageId: value.messageId };
      if (isIsoDate(value.at)) line.at = value.at;
      return line;
    }
    case 'steer_result': {
      // thread-steer: the verdict on one steer. Both fields are required, and a wrong type is a bad line: the fold
      // decides a message's status from `applied`, so a coerced `"yes"` must never read as either answer.
      if (!isNonEmptyString(value.messageId, 64) || typeof value.applied !== 'boolean') return { bad: true };
      const line: SteerResultThreadLine = { type: 'steer_result', messageId: value.messageId, applied: value.applied };
      if (isIsoDate(value.at)) line.at = value.at;
      return line;
    }
    case 'turn_start':
      return isTurnId(value.turnId) ? { type: 'turn_start', turnId: value.turnId } : { bad: true };
    case 'text_delta':
      return isTurnId(value.turnId) && isRound(value.round) && isString(value.text)
        ? { type: 'text_delta', turnId: value.turnId, round: value.round, text: value.text }
        : { bad: true };
    case 'stream_reset':
      return isTurnId(value.turnId) && isRound(value.round)
        ? { type: 'stream_reset', turnId: value.turnId, round: value.round }
        : { bad: true };
    case 'usage':
      return parseUsage(value) ?? { bad: true };
    case 'turn_end': {
      if (!isTurnId(value.turnId)) return { bad: true };
      return parseTurnEnd(value) ?? { bad: true };
    }
    case 'tool_call':
      return isTurnId(value.turnId) && isNonEmptyString(value.callId, TURN_ID_MAX) && isNonEmptyString(value.name, TURN_ID_MAX) && value.input !== undefined
        ? { type: 'tool_call', turnId: value.turnId, callId: value.callId, name: value.name, input: value.input }
        : { bad: true };
    case 'tool_result':
      return isTurnId(value.turnId) && isNonEmptyString(value.callId, TURN_ID_MAX) && typeof value.isError === 'boolean' && isString(value.preview)
        ? { type: 'tool_result', turnId: value.turnId, callId: value.callId, isError: value.isError, preview: value.preview }
        : { bad: true };
    case 'approval_requested': {
      if (!isNonEmptyString(value.requestId, TURN_ID_MAX)) return { bad: true };
      if (value.callId !== undefined && !isNonEmptyString(value.callId, TURN_ID_MAX)) return { bad: true };
      const line: ApprovalRequestedThreadLine = { type: 'approval_requested', requestId: value.requestId };
      if (value.callId !== undefined) line.callId = value.callId as string;
      return withApprovalFields(line, value);
    }
    case 'approval_resolved':
      return isNonEmptyString(value.requestId, TURN_ID_MAX) && isNonEmptyString(value.decidedBy, 32)
        ? {
            type: 'approval_resolved', requestId: value.requestId, decidedBy: value.decidedBy,
            ...(value.decision === 'allow' || value.decision === 'deny' ? { decision: value.decision } : {}),
          }
        : { bad: true };
    case 'question': {
      if (!isTurnId(value.turnId) || !isNonEmptyString(value.requestId, TURN_ID_MAX) || !isString(value.text) || !isIsoDate(value.expiresAt)) return { bad: true };
      if (value.answerable !== undefined && typeof value.answerable !== 'boolean') return { bad: true };
      return { type: 'question', turnId: value.turnId, requestId: value.requestId, text: value.text, expiresAt: value.expiresAt, answerable: value.answerable !== false };
    }
    case 'session_started': {
      if (typeof value.resumed !== 'boolean' || (value.stale !== undefined && value.stale !== true)) return { bad: true };
      const line: SessionStartedThreadLine = { type: 'session_started', resumed: value.resumed };
      if (value.staleRepoIds !== undefined) {
        if (!Array.isArray(value.staleRepoIds) || !value.staleRepoIds.every((id) => isNonEmptyString(id, 64))) return { bad: true };
        line.staleRepoIds = value.staleRepoIds;
      }
      if (value.stale === true) line.stale = true;
      if (THREAD_MODES.includes(value.mode as ThreadMode)) line.mode = value.mode as ThreadMode;
      return withRunnerAt(line, value.at);
    }
    case 'session_closed':
      return isNonEmptyString(value.reason, 64) ? withRunnerAt({ type: 'session_closed', reason: value.reason }, value.at) : { bad: true };
    case 'session_failed':
      return isNonEmptyString(value.reason, 64) ? withRunnerAt({ type: 'session_failed', reason: value.reason }, value.at) : { bad: true };
    case 'write_doc':
      return isNonEmptyString(value.path, PATH_MAX) && isIntegerAtLeastZero(value.bytes)
        ? withRunnerAt({ type: 'write_doc', path: value.path, bytes: value.bytes }, value.at, value.repoId)
        : { bad: true };
    case 'published': {
      if (!isCommitSha(value.sha) || !isPathList(value.paths) || !isPathList(value.ignored) || typeof value.specPresent !== 'boolean') return { bad: true };
      // US-003: the spec hash is optional (a legacy runner sends none), but a value that is there has to be one.
      if (value.specSha256 !== undefined && !isSpecSha256(value.specSha256)) return { bad: true };
      const line: PublishedThreadLine = {
        type: 'published', sha: value.sha, paths: value.paths, ignored: value.ignored, specPresent: value.specPresent,
        ...(isSpecSha256(value.specSha256) ? { specSha256: value.specSha256 } : {}),
        ...parsePublishedMocks(value),
      };
      if (value.pr !== undefined) {
        const pr = parsePublishedPr(value.pr);
        if (pr) line.pr = pr;
      }
      return withRunnerAt(line, value.at, value.repoId);
    }
    case 'publish_failed':
      return isNonEmptyString(value.reason, REASON_MAX) ? withRunnerAt({ type: 'publish_failed', reason: value.reason }, value.at, value.repoId) : { bad: true };
    case 'discarded':
      return isCommitSha(value.tipSha) ? withRunnerAt({ type: 'discarded', tipSha: value.tipSha }, value.at, value.repoId) : { bad: true };
    case 'discard_failed':
      return isNonEmptyString(value.reason, REASON_MAX) ? withRunnerAt({ type: 'discard_failed', reason: value.reason }, value.at, value.repoId) : { bad: true };
    case 'todo_list':
      return parseTodoList(value) ?? { bad: true };
    case 'mcp_status':
      return parseMcpStatus(value);
    case 'mcp_catalog':
      return parseMcpCatalog(value);
    case 'input_expanded':
      return parseInputExpanded(value);
    default:
      return { bad: true };
  }
}
