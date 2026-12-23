import { appendFileSync, statSync } from 'node:fs';
import { THREAD_INPUT_EXPANDED_LIMITS, THREAD_MCP_CATALOG_LIMITS, THREAD_STREAM_LIMITS, type ThreadBackend, type ThreadInputExpandedLine, type ThreadMockSkipReason, type ThreadPublishedPr, type ThreadMcpCatalogPrompt, type ThreadMcpCatalogResource } from '@nathapp/fleet-protocol';
import type { SessionEvent } from '@nathapp/nax-agent';
import { redactSecrets } from '@nathapp/nax-agent/redact';
import { TUNING } from '../daemon/tuning';
import { publishedLineFits } from './thread-published-line';
import { redactMockToolInput, redactMockToolResult, withheldResultMarker } from './mock-tool-lines';
import { errorMessage } from '../errors';
import { sanitizeDiagnostic } from '../diagnostics';
import { PathError } from '../paths/safe-segment';
import type { CollectedMcpCatalog, ThreadMcpStatus } from './mcp/session-mcp';
import { systemNow, systemSleep, type Now, type Sleep } from '../time';

const LINE_MAX_BYTES = THREAD_STREAM_LIMITS.lineMaxBytes;
const DEFAULT_STREAM_MAX_BYTES = THREAD_STREAM_LIMITS.streamMaxBytes;
/** B3-R11: how much raw delta text stays unwritten, so a secret split across two deltas is redacted whole. */
const HOLD_BACK_CHARS = 256;
/** B3-R11: with no whitespace to cut on, a buffer past this many characters is cut anyway. */
const FORCED_CUT_CHARS = 4096;
/** The room left below `streamMaxBytes` for the runner's own lines (`started`, `closed`, `failed`). */
const CAP_RESERVE_BYTES = 4096;
/** thread-mcp US-015: the `mcp_status` line's own budget, below the 64 KiB line cap the API parses. */
const MCP_STATUS_MAX_BYTES = 60_000;
const MCP_CATALOG_MAX_BYTES = THREAD_MCP_CATALOG_LIMITS.lineMaxBytes;
/** thread-mcp US-015: a withheld tool's description is cut to this many characters. */
const MCP_DESCRIPTION_MAX_CHARS = 200;
/** thread-mcp US-015: a server's drop reason is cut to this many characters, as the API's ingest cuts it. */
const MCP_REASON_MAX_CHARS = 300;
/**
 * The API's own `mcp_status` caps (`apps/api/src/fleet/threads/ingest/thread-line.ts`): entries past them are
 * dropped there anyway, so the writer drops them first. Capping before measuring keeps the size loop bounded,
 * since it re-measures the whole line after each drop (pre-release review R4).
 */
const MCP_SERVERS_MAX = 50;
const MCP_WITHHELD_MAX = 200;
const MCP_NAME_MAX_CHARS = 128;
/** The most outstanding withheld calls whose results are told apart; past it, every result of the turn is cut. */
const WITHHELD_CALLS_MAX = 200;
const WHITESPACE = /\s/;
const HIGH_SURROGATE = /[\uD800-\uDBFF]/;
const LOW_SURROGATE = /[\uDC00-\uDFFF]/;

/** What the writer needs from the runner-wide log shipper. */
export interface ThreadWakeSink {
  wake(jobId: string, leaseEpoch: number): void;
}

/** The `session_started` line's payload. `stale: true` marks a start on the worktree's old HEAD (S5a C1). */
export interface ThreadSessionStart {
  readonly resumed: boolean;
  readonly mode?: 'read' | 'ask' | 'full';
  readonly backend: ThreadBackend;
  readonly skillShas: string[];
  readonly stale?: boolean;
  /** US-013: the PROJECT worktrees whose preparation reported `stale`; absent when none did. */
  readonly staleRepoIds?: readonly string[];
}

/** The `published` line's payload: the commit a Publish made, or the HEAD it found when nothing was staged. */
export interface ThreadPublishedLine {
  readonly sha: string;
  readonly paths: string[];
  readonly ignored: string[];
  readonly specPresent: boolean;
  /** US-004: the SHA-256 of the committed spec when `specPresent`; absent when there is none or it could not be read. */
  readonly specSha256?: string;
  /** US-010: the draft PR this publication opened (or found), or why it could not. */
  readonly pr?: ThreadPublishedPr;
  /** US-013: the worktree's repository for a PROJECT publish; absent for a REPO thread's single worktree. */
  readonly repoId?: string;
  /** mock-publish: the digest of the set the runner was sent, and why that set was not committed. */
  readonly mockSetSha256?: string;
  readonly mockSkip?: ThreadMockSkipReason;
}

/**
 * A session line as the writer consumes it. nax-agent's `SessionEvent` carries `sessionId`,
 * `turnId`, `at` and `metadata`; a line that arrives with fewer or more fields is streamed as it
 * came, so the writer never drops a field it does not know about.
 */
export interface ThreadSessionRecord {
  readonly type: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly at?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly round?: number;
  readonly text?: string;
  readonly output?: string;
  readonly error?: { readonly code?: string; readonly message?: string };
  readonly [key: string]: unknown;
}

export type ThreadSessionEvent = SessionEvent | ThreadSessionRecord;

export interface ThreadEventWriterOptions {
  /** The stream file: created with mode 0600 when absent, appended to when present. */
  readonly path?: string;
  /** The same file under the fleet spec's name; `path` wins when both are given. */
  readonly filePath?: string;
  readonly jobId: string;
  readonly leaseEpoch: number;
  /** Woken after an append, paced by `wakeGapMs`. */
  readonly logs: ThreadWakeSink;
  /** Defaults to `TUNING.threadWakeGapMs`. */
  readonly wakeGapMs?: number;
  readonly now?: Now;
  readonly sleep?: Sleep;
  /** Defaults to `THREAD_STREAM_LIMITS.streamMaxBytes`. */
  readonly streamMaxBytes?: number;
  /** Called once, when a session line no longer fits below the stream cap. */
  readonly onCap?: () => void;
  /** A line that had to be dropped or shortened. */
  readonly onWarn?: (message: string) => void;
}

/** One round's raw delta text, with the line template its chunks are written from. */
interface HeldDelta {
  readonly line: ThreadSessionRecord;
  readonly text: string;
}

function lineBytes(line: Record<string, unknown>): number {
  const json = JSON.stringify(line);
  return json === undefined ? 0 : Buffer.byteLength(`${json}\n`, 'utf8');
}

/**
 * B3-R11: where the writable prefix of `text` ends. It ends at the last whitespace that sits at
 * least `HOLD_BACK_CHARS` characters before the buffer's end — a secret never contains whitespace,
 * so a cut there cannot split one. With no such whitespace, a buffer past `FORCED_CUT_CHARS` is cut
 * `HOLD_BACK_CHARS` characters before its end anyway, and a shorter one stays wholly unwritten.
 *
 * At a session-line boundary (`boundary`) a buffer no longer than the hold-back has no tail left to
 * protect, so all of it goes out — redacted whole — before the next line.
 */
function writablePrefixEnd(text: string, boundary: boolean): number {
  if (boundary && text.length <= HOLD_BACK_CHARS) return text.length;
  for (let index = text.length - HOLD_BACK_CHARS; index >= 0; index -= 1) {
    if (WHITESPACE.test(text[index])) return index + 1;
  }
  return text.length > FORCED_CUT_CHARS ? text.length - HOLD_BACK_CHARS : 0;
}

/** The longest prefix of `text` whose UTF-8 encoding fits in `budget` bytes, cut on a code point. */
function byteCut(text: string, budget: number): number {
  let used = 0;
  let cut = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (used + size > budget) break;
    used += size;
    cut += char.length;
  }
  return cut;
}

/** `index` moved back off a low surrogate, so a cut never halves a code point. */
function codePointCut(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  return HIGH_SURROGATE.test(text[index - 1]) && LOW_SURROGATE.test(text[index]) ? index - 1 : index;
}

function roundKey(line: ThreadSessionRecord): string {
  return `${line.turnId ?? ''}\u0000${String(line.round)}`;
}

function errorValue(value: unknown): { readonly code?: string; readonly message?: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  return value as { readonly code?: string; readonly message?: string };
}

/** Cuts a string to `max` characters by code point, so a surrogate pair is never split. */
function cutTo(value: string, max: number): string {
  const chars = [...value];
  return chars.length <= max ? value : chars.slice(0, max).join('');
}

/**
 * thread-mcp US-015: one bounded `mcp_status` line. Descriptions are cut to {@link MCP_DESCRIPTION_MAX_CHARS}
 * and drop reasons to {@link MCP_REASON_MAX_CHARS}, and while the line is still over {@link MCP_STATUS_MAX_BYTES}
 * entries are dropped from the end — withheld tools first, each counted in `withheldOmitted`, then servers — so the
 * person still learns that the rest existed and the API still parses the line whole. A line over the cap is not
 * parsed at all, which would lose the servers as well as the withheld tools (review B7).
 *
 * The drops are bounded by the entries themselves: with both arrays empty the line is `type`, `at` and the count,
 * so the loop always terminates with a line that was measured and fits.
 */
function mcpStatusLine(
  status: ThreadMcpStatus,
  at: string,
  warn: (message: string) => void = () => undefined,
): Record<string, unknown> {
  const servers = status.servers.slice(0, MCP_SERVERS_MAX).map((server) => (
    typeof server.reason === 'string'
      ? { ...server, id: cutTo(server.id, MCP_NAME_MAX_CHARS), reason: cutTo(server.reason, MCP_REASON_MAX_CHARS) }
      : { ...server, id: cutTo(server.id, MCP_NAME_MAX_CHARS) }
  ));
  const withheld = status.withheld.slice(0, MCP_WITHHELD_MAX).map((entry) => ({
    ...entry,
    serverId: cutTo(entry.serverId, MCP_NAME_MAX_CHARS),
    name: cutTo(entry.name, MCP_NAME_MAX_CHARS),
    description: cutTo(entry.description, MCP_DESCRIPTION_MAX_CHARS),
  }));
  let omitted = (status.withheldOmitted ?? 0) + (status.withheld.length - withheld.length);
  const cappedServers = Math.max(0, status.servers.length - servers.length);
  let droppedServers = 0;
  let line: Record<string, unknown> = {};
  for (;;) {
    // Every candidate is measured whole, the `withheldOmitted` field the drops add included, so the line that is
    // written is a line that was measured and the bound holds at the threshold.
    line = omitted === 0
      ? { type: 'mcp_status', at, servers, withheld }
      : { type: 'mcp_status', at, withheldOmitted: omitted, servers, withheld };
    if (lineBytes(line) <= MCP_STATUS_MAX_BYTES) break;
    if (withheld.length > 0) {
      withheld.pop();
      omitted += 1;
      continue;
    }
    if (servers.length === 0) break;
    servers.pop();
    droppedServers += 1;
  }
  if (cappedServers > 0) {
    warn(`dropped ${cappedServers} server entries from the mcp_status line (${MCP_SERVERS_MAX}-server limit)`);
  }
  if (droppedServers > 0) {
    warn(`dropped ${droppedServers} server entries from the mcp_status line (${MCP_STATUS_MAX_BYTES}-byte limit)`);
  }
  return line;
}

/** Builds the fully bounded catalog line before measuring its serialized UTF-8 size. */
function mcpCatalogLine(entry: CollectedMcpCatalog, at: string): Record<string, unknown> {
  const limits = THREAD_MCP_CATALOG_LIMITS;
  let truncated = entry.truncated === true;
  const cutCatalogField = (value: string, max: number): string => {
    const cut = cutTo(value, max);
    if (cut !== value) truncated = true;
    return cut;
  };
  const resources: ThreadMcpCatalogResource[] = entry.resources.slice(0, limits.maxResources).map((resource) => ({
    uri: cutCatalogField(resource.uri, limits.uriMaxChars),
    name: cutCatalogField(resource.name, limits.nameMaxChars),
    ...(resource.description === undefined ? {} : { description: cutCatalogField(resource.description, limits.descriptionMaxChars) }),
    ...(resource.mimeType === undefined ? {} : { mimeType: cutCatalogField(resource.mimeType, limits.descriptionMaxChars) }),
  }));
  const prompts: ThreadMcpCatalogPrompt[] = entry.prompts.slice(0, limits.maxPrompts).map((prompt) => ({
    name: cutCatalogField(prompt.name, limits.nameMaxChars),
    ...(prompt.description === undefined ? {} : { description: cutCatalogField(prompt.description, limits.descriptionMaxChars) }),
    arguments: prompt.arguments.slice(0, limits.maxArguments).map((argument) => ({
      name: cutCatalogField(argument.name, limits.nameMaxChars),
      ...(argument.description === undefined ? {} : { description: cutCatalogField(argument.description, limits.descriptionMaxChars) }),
      required: argument.required,
    })),
  }));
  if (resources.length < entry.resources.length || prompts.length < entry.prompts.length
    || entry.prompts.some((prompt, index) => prompt.arguments.length > (prompts[index]?.arguments.length ?? 0))) {
    truncated = true;
  }

  const makeLine = (): Record<string, unknown> => ({
    type: 'mcp_catalog', at, serverId: cutCatalogField(entry.serverId, limits.nameMaxChars), resources, prompts,
    ...(truncated ? { truncated: true } : {}),
  });
  let line = makeLine();
  while (lineBytes(line) > limits.lineMaxBytes && (resources.length > 0 || prompts.length > 0)) {
    if (resources.length > 0) resources.pop();
    else prompts.pop();
    truncated = true;
    line = makeLine();
  }
  return line;
}

/**
 * S5a slice B3: the thread stream writer. It serializes one JSON object per line — nax-agent's
 * session events interleaved with the runner's own lifecycle lines — into an append-only file,
 * redacting every free-text field and never exceeding the line or stream cap.
 */
export class ThreadEventWriter {
  private readonly path: string;
  private readonly jobId: string;
  private readonly leaseEpoch: number;
  private readonly logs: ThreadWakeSink;
  private readonly wakeGapMs: number;
  private readonly now: Now;
  private readonly sleep: Sleep;
  private readonly streamMaxBytes: number;
  private readonly onCap: () => void;
  private readonly onWarn: (message: string) => void;

  /** Raw delta text not yet written, keyed by (turnId, round). */
  private readonly held = new Map<string, HeldDelta>();
  /**
   * Review-1125 finding 9: the terminal line (`session_closed` / `session_failed`) has been written, so nothing may
   * follow it. The seal lives on the writer, not on the run's reference to it: a turn that is still finalizing holds
   * its own reference, and a cleared field on the run would not stop it.
   */
  private sealed = false;
  /** The result marker of each outstanding call whose result is withheld, oldest first, by call id. */
  private readonly withheldCalls = new Map<string, readonly string[]>();
  /** A withheld call did not fit in `withheldCalls`: its marker then replaces every other result of this turn. */
  private overflowMarker: string | null = null;
  private written: number;
  private capped = false;
  private lastWakeAt: number | null = null;
  private trailingWake = false;

  constructor(options: ThreadEventWriterOptions) {
    const path = options.path ?? options.filePath;
    if (path === undefined) throw new PathError('invalid thread stream path');
    this.path = path;
    this.jobId = options.jobId;
    this.leaseEpoch = options.leaseEpoch;
    this.logs = options.logs;
    this.wakeGapMs = options.wakeGapMs ?? TUNING.threadWakeGapMs;
    this.now = options.now ?? systemNow;
    this.sleep = options.sleep ?? systemSleep;
    this.streamMaxBytes = options.streamMaxBytes ?? DEFAULT_STREAM_MAX_BYTES;
    this.onCap = options.onCap ?? (() => undefined);
    this.onWarn = options.onWarn ?? (() => undefined);
    this.written = fileSizeOf(path, this.onWarn);
  }

  /** The stream file's size, including whatever a previous writer left in it. */
  bytes(): number {
    return this.written;
  }

  event(e: ThreadSessionEvent): void {
    if (this.sealed) return;
    if (typeof e !== 'object' || e === null) {
      // A session iterator that yields junk must not take the job down with it.
      this.onWarn('dropped a malformed session event');
      return;
    }
    const line = e as ThreadSessionRecord;
    // nax-agent 0.92.0 emits one tool_input_delta per streamed tool-call fragment (a char count, no
    // content). Nothing reads it, and one line per fragment would eat into the stream cap: drop it
    // before it can flush held text or schedule a wake.
    if (line.type === 'tool_input_delta') return;
    if (line.type === 'text_delta') this.onTextDelta(line);
    else if (line.type === 'stream_reset') this.onStreamReset(line);
    else if (line.type === 'turn_end') this.onTurnEnd(line);
    else this.onSessionLine(line);
    this.paceWake();
  }

  started(start: ThreadSessionStart): void {
    if (this.sealed) return;
    this.releaseAll();
    // `stale` is written only when true: a fresh start keeps the B3b line exactly as it was.
    const stale = start.stale === true ? { stale: true } : {};
    // US-013: a PROJECT session names the worktrees it could not refresh; none stale writes no key at all.
    const staleRepoIds = start.staleRepoIds !== undefined && start.staleRepoIds.length > 0
      ? { staleRepoIds: [...start.staleRepoIds] }
      : {};
    this.appendRunner({ type: 'session_started', mode: start.mode ?? 'read', at: this.now().toISOString(), resumed: start.resumed, backend: start.backend, skillShas: start.skillShas, ...stale, ...staleRepoIds });
  }

  /**
   * thread-mcp US-015: the session's MCP status, as the line the API folds into the thread's servers and their
   * pending tools. Written once, right after `session_started`: the status is fixed by the prewarm (US-013), so
   * nothing can change it later.
   *
   * The line is bounded twice (spec §"Runner: job run"): descriptions are cut to
   * {@link MCP_DESCRIPTION_MAX_CHARS}, and entries are dropped from the end while the line is still over
   * {@link MCP_STATUS_MAX_BYTES} — withheld tools first, each counted in `withheldOmitted`, then servers, each
   * reported through `onWarn` (review B7: the servers alone can exceed the budget, and a line over it is parsed as
   * nothing at all). A sealed stream carries no line at all, as it carries none after `closed` or `failed`.
   */
  mcpStatus(status: ThreadMcpStatus): void {
    if (this.sealed) return;
    this.releaseAll();
    this.appendRunner(mcpStatusLine(status, this.now().toISOString(), this.onWarn));
  }

  /** Writes one bounded catalog snapshot; its payload and newline are measured as UTF-8 bytes. */
  mcpCatalog(entry: CollectedMcpCatalog): void {
    if (this.sealed) return;
    this.releaseAll();
    const line = mcpCatalogLine(entry, this.now().toISOString());
    // The fixed metadata alone is small, but retain the guard if limits ever change.
    if (lineBytes(line) > MCP_CATALOG_MAX_BYTES) {
      this.onWarn(`dropped an oversized mcp_catalog line (${MCP_CATALOG_MAX_BYTES}-byte line limit)`);
      return;
    }
    this.appendRunner(line);
  }

  /** Writes bounded, sanitized expansion metadata for the user message that triggered a turn. */
  inputExpanded(line: Omit<ThreadInputExpandedLine, 'type' | 'at'>): void {
    if (this.sealed) return;
    this.releaseAll();
    const limits = THREAD_INPUT_EXPANDED_LIMITS;
    const mentions = line.mentions.slice(0, limits.maxMentions).map((mention) => ({
      ref: cutTo(mention.ref, limits.refMaxChars),
      status: mention.status,
      note: cutTo(sanitizeDiagnostic(mention.note), limits.noteMaxChars),
    }));
    const cappedMentionCount = mentions.length;
    const at = this.now().toISOString();
    const makeLine = (): Record<string, unknown> => ({
      type: 'input_expanded', at, messageId: line.messageId,
      ...(line.prompt === undefined ? {} : { prompt: line.prompt }), mentions,
    });
    let output = makeLine();
    while (lineBytes(output) > LINE_MAX_BYTES && mentions.length > 0) {
      mentions.pop();
      output = makeLine();
    }
    if (lineBytes(output) > LINE_MAX_BYTES) {
      this.onWarn(`dropped an oversized input_expanded line (${LINE_MAX_BYTES}-byte line limit)`);
      return;
    }
    if (mentions.length < cappedMentionCount) {
      this.onWarn(`dropped ${cappedMentionCount - mentions.length} mention entries from the input_expanded line (${LINE_MAX_BYTES}-byte line limit)`);
    }
    this.appendRunner(output);
  }

  inputConsumed(messageId: string): void {
    if (this.sealed) return;
    this.releaseAll();
    this.appendRunner({ type: 'input_consumed', at: this.now().toISOString(), messageId });
  }

  /**
   * Branch fix B3: the turn the person stopped before it was sent. It writes no `turn_end` and no refusal, so this
   * line is what tells the API the turn is over — the follow-up queued behind it starts at once instead of waiting
   * for the stranded-waiting sweep.
   */
  turnStopped(messageId: string): void {
    if (this.sealed) return;
    this.releaseAll();
    this.appendRunner({ type: 'turn_stopped', at: this.now().toISOString(), messageId });
  }

  steerResult(messageId: string, applied: boolean): void {
    if (this.sealed) return;
    this.releaseAll();
    this.appendRunner({ type: 'steer_result', at: this.now().toISOString(), messageId, applied });
  }

  closed(reason: string): void {
    if (this.sealed) return;
    this.releaseAll();
    this.appendRunner({ type: 'session_closed', at: this.now().toISOString(), reason });
    this.sealed = true;
  }

  failed(reason: string): void {
    if (this.sealed) return;
    this.releaseAll();
    this.appendRunner({ type: 'session_failed', at: this.now().toISOString(), reason });
    this.sealed = true;
  }

  /** A `write_doc` call wrote `bytes` to `path`; the file stays uncommitted until Publish. US-012: a PROJECT write names the worktree's repository. */
  docWritten(path: string, bytes: number, repoId?: string): void {
    if (this.sealed) return;
    this.releaseAll();
    this.appendRunner({ type: 'write_doc', at: this.now().toISOString(), path, bytes, ...(repoId === undefined ? {} : { repoId }) });
  }

  /**
   * A Publish committed (or found nothing to commit): the commit's sha, the paths it took and the ones it skipped,
   * and — US-010 — the draft PR it opened or why it could not. Returns the line type actually written, since an
   * oversized result is persisted as `publish_failed`. A sealed stream cannot carry the line at all, so a result that
   * arrives after the terminal marker is `publish_failed`.
   */
  published(result: ThreadPublishedLine): 'published' | 'publish_failed' {
    if (this.sealed) return 'publish_failed';
    this.releaseAll();
    // US-013: a PROJECT worktree's line names its repository; a REPO thread's line keeps no `repoId` key.
    const repo = result.repoId === undefined ? {} : { repoId: result.repoId };
    const line = {
      type: 'published',
      at: this.now().toISOString(),
      sha: result.sha,
      paths: [...result.paths],
      ignored: [...result.ignored],
      specPresent: result.specPresent,
      ...(result.specSha256 === undefined ? {} : { specSha256: result.specSha256 }),
      ...(result.pr === undefined ? {} : { pr: result.pr }),
      ...(result.mockSetSha256 === undefined ? {} : { mockSetSha256: result.mockSetSha256 }),
      ...(result.mockSkip === undefined ? {} : { mockSkip: result.mockSkip }),
      ...repo,
    };
    if (!publishedLineFits(line.paths, line.ignored, result.pr, result.repoId, result.mockSetSha256 !== undefined) || lineBytes(line) > LINE_MAX_BYTES) {
      // Never persist a runner line the API cannot parse. The publisher checks this before
      // committing; this is a final guard for alternate host implementations.
      this.onWarn(`oversized publication result (${LINE_MAX_BYTES}-byte line limit)`);
      this.appendRunner({ type: 'publish_failed', at: line.at, reason: 'git_error', ...repo });
      return 'publish_failed';
    }
    this.appendRunner(line);
    return 'published';
  }

  /** A Publish failed; `reason` is one of the `ThreadPublishFailReason` values the runner produces. */
  publishFailed(reason: string, repoId?: string): void {
    if (this.sealed) return;
    this.releaseAll();
    this.appendRunner({ type: 'publish_failed', at: this.now().toISOString(), reason, ...(repoId === undefined ? {} : { repoId }) });
  }

  /** A Discard re-detached the worktree at `tipSha`, the branch tip. */
  discarded(tipSha: string, repoId?: string): void {
    if (this.sealed) return;
    this.releaseAll();
    this.appendRunner({ type: 'discarded', at: this.now().toISOString(), tipSha, ...(repoId === undefined ? {} : { repoId }) });
  }

  /** A Discard failed; `reason` is one of the `ThreadDiscardFailReason` values the runner produces. */
  discardFailed(reason: string, repoId?: string): void {
    if (this.sealed) return;
    this.releaseAll();
    this.appendRunner({ type: 'discard_failed', at: this.now().toISOString(), reason, ...(repoId === undefined ? {} : { repoId }) });
  }

  /** Writes every held delta, so nothing raw is lost when the session ends. */
  flush(): void {
    if (this.sealed) return;
    const held = this.held.size > 0;
    this.releaseAll();
    if (held) this.paceWake();
  }

  private onTextDelta(line: ThreadSessionRecord): void {
    const text: unknown = line.text;
    if (typeof text !== 'string') {
      // A delta without text is not a delta: held text goes out first, then the line as it came.
      this.releasePrefixes();
      this.writeSessionObject(line);
      return;
    }
    if (text === '') return;
    const key = roundKey(line);
    this.releasePrefixes(key);   // B3-R11: another round's held text goes out before this round's line
    const held = this.held.get(key);
    this.held.set(key, { line, text: `${held?.text ?? ''}${text}` });
    this.releasePrefix(key, false);
  }

  private onStreamReset(line: ThreadSessionRecord): void {
    this.held.delete(roundKey(line));
    this.releasePrefixes();
    this.writeSessionObject(line);
  }

  private onTurnEnd(line: ThreadSessionRecord): void {
    this.withheldCalls.clear();
    this.overflowMarker = null;
    this.releaseAll();
    this.writeTurnEnd(line);
  }

  private onSessionLine(line: ThreadSessionRecord): void {
    this.releasePrefixes();
    if (line.type !== 'thinking_delta' || typeof line.text !== 'string') {
      this.writeSessionObject(this.withoutMockContent(line));
      return;
    }
    this.writeChunks(line, 'text', redactSecrets(line.text));
  }

  /** A call or result line without what the stream may not carry; every other line as it came. */
  private withoutMockContent(line: ThreadSessionRecord): ThreadSessionRecord {
    const { callId } = line;
    if (line.type === 'tool_call') {
      const name = typeof line.name === 'string' ? line.name : '';
      const marker = withheldResultMarker(name, line.input);
      if (marker !== null && typeof callId === 'string') this.rememberWithheld(callId, marker);
      const input = redactMockToolInput(name, line.input);
      return input === line.input ? line : { ...line, input };
    }
    if (line.type !== 'tool_result') return line;
    const answered = typeof callId === 'string' ? this.answerWithheld(callId) : undefined;
    const marker = answered ?? this.overflowMarker;
    if (marker === null || typeof line.preview !== 'string') return line;
    return { ...line, preview: redactMockToolResult(line.preview, marker) };
  }

  private rememberWithheld(callId: string, marker: string): void {
    const outstanding = this.withheldCalls.get(callId);
    if (outstanding === undefined && this.withheldCalls.size >= WITHHELD_CALLS_MAX) this.overflowMarker ??= marker;
    else this.withheldCalls.set(callId, [...(outstanding ?? []), marker]);
  }

  /** The marker of the oldest outstanding withheld call under `callId`, which is then no longer counted. */
  private answerWithheld(callId: string): string | undefined {
    const [marker, ...rest] = this.withheldCalls.get(callId) ?? [];
    if (rest.length === 0) this.withheldCalls.delete(callId);
    else this.withheldCalls.set(callId, rest);
    return marker;
  }

  /** Writes the part of one round's held text that may leave the buffer now; the rest stays raw. */
  private releasePrefix(key: string, boundary: boolean): void {
    const held = this.held.get(key);
    if (held === undefined || held.text === '') return;
    const end = writablePrefixEnd(held.text, boundary);
    if (end <= 0) return;
    const rest = held.text.slice(end);
    if (rest === '') this.held.delete(key);
    else this.held.set(key, { line: held.line, text: rest });
    this.writeChunks(held.line, 'text', redactSecrets(held.text.slice(0, end)));
  }

  /**
   * B3-R11: before any other line, each round's held text goes out ahead of it. `keep` skips one
   * round — the one whose own `text_delta` is arriving, which releases its prefix right after.
   */
  private releasePrefixes(keep?: string): void {
    for (const key of [...this.held.keys()]) {
      if (key !== keep) this.releasePrefix(key, true);
    }
  }

  /**
   * Writes every held delta whole — the point at which a secret split across deltas is redacted at once.
   * A line the stream cap refuses, or a write that fails, is dropped and reported through `onWarn`: the
   * cap is permanent and the bundle carries the full text, so the writer keeps no retry buffer.
   */
  private releaseAll(): void {
    const held = [...this.held.values()];
    this.held.clear();
    for (const delta of held) {
      if (delta.text !== '') this.writeChunks(delta.line, 'text', redactSecrets(delta.text));
    }
  }

  private writeTurnEnd(line: ThreadSessionRecord): void {
    const full: Record<string, unknown> = { ...line };
    if (typeof line.output === 'string') full.output = redactSecrets(line.output);
    const error = errorValue(line.error);
    if (error !== undefined && typeof error.message === 'string') {
      // B3-R11: the message is redacted whole; the rest of the error line is kept as produced.
      full.error = { ...error, message: redactSecrets(error.message) };
    }
    if (lineBytes(full) <= LINE_MAX_BYTES) {
      this.writeSessionObject(full);
      return;
    }
    const truncated: Record<string, unknown> = { ...full, output: '', outputTruncated: true };
    if (lineBytes(truncated) <= LINE_MAX_BYTES) {
      this.writeSessionObject(truncated);
      return;
    }
    this.onWarn(`dropped an oversized turn_end line (${LINE_MAX_BYTES}-byte line limit)`);
  }

  /** Writes `text` as one or more lines of `field`, none longer than the line limit. */
  private writeChunks(base: ThreadSessionRecord, field: string, text: string): void {
    let rest = text;
    while (rest !== '') {
      const chunk = this.takeChunk(base, field, rest);
      if (chunk === '') {
        this.onWarn(`dropped a ${base.type} line that cannot fit the ${LINE_MAX_BYTES}-byte line limit`);
        return;
      }
      rest = rest.slice(chunk.length);
      if (!this.writeSessionObject({ ...base, [field]: chunk })) return;
    }
  }

  /** The longest prefix of `text` that keeps the serialized line within the line limit. */
  private takeChunk(base: ThreadSessionRecord, field: string, text: string): string {
    if (lineBytes({ ...base, [field]: text }) <= LINE_MAX_BYTES) return text;
    const budget = LINE_MAX_BYTES - lineBytes({ ...base, [field]: '' });
    let low = 1;
    let high = Math.min(text.length, byteCut(text, Math.max(0, budget)));
    let best = 0;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const end = codePointCut(text, middle);
      if (end > 0 && lineBytes({ ...base, [field]: text.slice(0, end) }) <= LINE_MAX_BYTES) {
        best = end;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return text.slice(0, best);
  }

  /** One session line, unless the line or stream cap refuses it. False stops the rest of its event. */
  private writeSessionObject(line: Record<string, unknown>): boolean {
    const bytes = lineBytes(line);
    if (bytes > LINE_MAX_BYTES) {
      this.onWarn(`dropped an oversized ${String(line.type)} line (${LINE_MAX_BYTES}-byte line limit)`);
      return false;
    }
    if (this.bytes() + bytes > this.streamMaxBytes - CAP_RESERVE_BYTES) {
      this.reachCap();
      return false;
    }
    this.append(line);
    return true;
  }

  private reachCap(): void {
    if (this.capped) return;
    this.capped = true;
    this.onCap();
  }

  /** A runner line is always written: it is what tells the server the session started or ended. */
  private appendRunner(line: Record<string, unknown>): void {
    this.append(line);
    this.paceWake();
  }

  private append(line: Record<string, unknown>): void {
    const json = JSON.stringify(line);
    if (json === undefined) return;
    const body = `${json}\n`;
    try {
      // mode applies when the file is created; an existing stream keeps its own mode.
      appendFileSync(this.path, body, { mode: 0o600 });
      this.written += Buffer.byteLength(body, 'utf8');
    } catch (error) {
      this.onWarn(`thread stream write failed: ${errorMessage(error)}`);
    }
  }

  /** Wakes the shipper at most once per `wakeGapMs`, plus one trailing wake after the gap. */
  private paceWake(): void {
    const at = this.now().getTime();
    if (!this.trailingWake && (this.lastWakeAt === null || at - this.lastWakeAt >= this.wakeGapMs)) {
      this.lastWakeAt = at;
      this.logs.wake(this.jobId, this.leaseEpoch);
      return;
    }
    if (this.trailingWake) return;
    this.trailingWake = true;
    void this.sleep(this.wakeGapMs).then(
      () => this.trailingWakeFired(),
      (error: unknown) => {
        // A sleep that rejects must not strand the flag: every later wake would be suppressed.
        this.onWarn(`thread wake sleep failed: ${errorMessage(error)}`);
        this.trailingWakeFired();
      },
    );
  }

  /** The gap elapsed: the appends that arrived inside it are reported now. */
  private trailingWakeFired(): void {
    this.trailingWake = false;
    this.lastWakeAt = this.now().getTime();
    this.logs.wake(this.jobId, this.leaseEpoch);
  }
}

function fileSizeOf(path: string, onWarn: (message: string) => void): number {
  try {
    return statSync(path).size;
  } catch (error) {
    // A file that is absent is empty; any other failure (EACCES, ENOTDIR) is reported and read the
    // same way, because a stream the runner cannot size must not take the job down — the appends that
    // follow report their own failure through the same warning.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      onWarn(`cannot read the thread stream size: ${errorMessage(error)}`);
    }
    return 0;
  }
}
