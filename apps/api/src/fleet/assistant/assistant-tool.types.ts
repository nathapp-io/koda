import type { KodaToolDescriptor } from '@nathapp/fleet-protocol';
import type { AgentPrincipal, UserPrincipal } from '../../auth/principal/koda-principal.types';
import type { ChatThreadKind } from '../common/thread-jobs';

export type ToolOrigin =
  | { kind: 'thread'; threadId: string; jobId: string; threadKind: ChatThreadKind; homeProject: { id: string; slug: string } }
  | { kind: 'mcp' };

export interface ToolCaller {
  principal: UserPrincipal | AgentPrincipal;
  origin: ToolOrigin;
  /** Disabled thread creators are refused; agent callers are never disabled here. */
  disabled: boolean;
}

export interface ToolContext {
  projectId: string;
  projectSlug: string;
  actor: UserPrincipal | AgentPrincipal;
  threadId: string | null;
  jobId: string | null;
  /** The provider's id of this call, the replay key beside `jobId`; null for a caller that has none (MCP). */
  toolCallId: string | null;
  now: Date;
  /** Masks secrets, then wraps the text in this call's fence. Every user-written field goes through it. */
  data(text: string): string;
  /** The kind of the calling thread; null for a caller outside a thread, and for an approved action's run. */
  threadKind: ChatThreadKind | null;
  /**
   * Permissions P1 US-004: whether the context's actor holds a permission key in the context's project, read from
   * `PermissionService.can` — the one decision point a tool needs before it acts. An implicit key answers true.
   */
  can(key: string): Promise<boolean>;
}

/**
 * thread-spec-panel-flow US-008 / branch fix B2: a write tool's preview, when what the user approves includes data the
 * tool resolved from the world (never from the caller's word). `text` is the card the user reads; `proposal` is the
 * immutable snapshot stored frozen with the approval request and handed back to `execute`, so execution runs the
 * values the card showed rather than recomputing them after the fact.
 */
export interface ToolPreview {
  text: string;
  proposal?: unknown;
}

export interface AssistantTool<I = unknown> {
  /** One of KODA_TOOL_DESCRIPTORS. */
  descriptor: KodaToolDescriptor;
  /**
   * Permissions P1 US-004: the catalog key (`src/permissions/catalog.ts`) the executor checks in the project the
   * call acts in, before the tool runs and again when a stored action is approved. A workspace-scope tool takes no
   * check.
   */
  key: string;
  /**
   * thread-spec-panel-flow US-008: the command-registry variant this tool's approval command registers under, for
   * a key whose primary command another writer already owns — `fleet.flow.start` is the flow start ask's, which
   * runs the flow the ask was opened for, so `koda_start_flow` registers beside it. The gate stores the variant on
   * the request and the execution looks the command up by the same pair; absent, the tool owns the key's primary
   * command as every other write tool does.
   */
  commandVariant?: string;
  /**
   * 1d2-D3: `workspace` tools run only in WORKSPACE threads and take no `project`. mock-workspace-threads: `thread`
   * tools act in the calling thread, so every thread kind has them, none takes a `project`, and a caller outside a
   * thread has none. Absent means `project`.
   */
  scope?: 'project' | 'workspace' | 'thread';
  /** For a `thread` tool whose key depends on the thread: the key a thread of this kind checks in place of `key`. */
  keyFor?(threadKind: ChatThreadKind): string;
  /** 2a-D2: a `write` tool is previewed and proposed, never executed; absent means `read`. */
  kind?: 'read' | 'write';
  /** 2a-D2: what the user approves, so a `write` tool must have one. The executor calls it instead of `execute`. */
  preview?(ctx: ToolContext, input: I): Promise<string | ToolPreview>;
  /**
   * US-014 F1: the write's external reads (a forge call), which the approval engine runs *outside* its
   * transaction; the returned callback is the mutation it runs inside it. Absent means `execute` does both,
   * as every other write tool does.
   */
  prepare?(ctx: ToolContext, input: I): Promise<() => Promise<string>>;
  /**
   * Read-only enrichment of the tool's pending approval request, shown on its inbox card. `input` is the request's
   * stored input (`projectId`, `threadId`, `args`, and the frozen `proposal` of a write tool's preview). Answers
   * null when there is nothing to add; a failure never hides the request.
   */
  details?(input: unknown): Promise<Record<string, unknown> | null>;
  /** Throws ToolInputError(reason) for input the tool cannot use. */
  parse(input: unknown): I;
  /** `proposal` is what the approved request stored from `preview`'s ToolPreview, if it returned one. */
  execute(ctx: ToolContext, input: I, proposal?: unknown): Promise<string>;
  /**
   * What to keep in the audit row instead of the full result of a successful call. The caller of that execution still
   * receives the full content; a replay of the same call answers the stored text.
   */
  stored?(content: string): string;
}

export interface ToolResult {
  content: string;
  isError: boolean;
}

/** Longest `detail` an `invalid_input` refusal carries. */
const MAX_INPUT_DETAIL_CHARS = 200;

/**
 * A tool's parser or preview refuses the input; the executor answers `invalid_input: <reason>`, or
 * `invalid_input: <reason>: <detail>` when the field alone does not say why (#299). A detail is built from
 * server-side values only (enum states, a validated ref), never from untrusted text such as a ticket title.
 */
export class ToolInputError extends Error {
  constructor(readonly reason: string, readonly detail?: string) {
    super(reason);
    this.name = 'ToolInputError';
  }

  /** The refusal text the agent reads. */
  get refusalText(): string {
    return this.detail ? `invalid_input: ${this.reason}: ${this.detail.slice(0, MAX_INPUT_DETAIL_CHARS)}` : `invalid_input: ${this.reason}`;
  }
}

/** 2b1-D1: a write tool's preview refuses because the requester lacks the tool's permission key; `need` is that key. */
export class ToolForbiddenError extends Error {
  constructor(readonly need: string) {
    super(need);
    this.name = 'ToolForbiddenError';
  }
}

/**
 * 2b1-D2: an approved tool failed partway; `text` is the outcome and quotes what it already wrote. A tool that runs
 * without approval throws it too, for a refusal the agent can act on.
 */
export class ToolActionError extends Error {
  constructor(readonly text: string) {
    super(text);
    this.name = 'ToolActionError';
  }
}
