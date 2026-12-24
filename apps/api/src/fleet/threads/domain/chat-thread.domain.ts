import { ValidationAppException } from '@nathapp/nestjs-common';
import type { ThreadSkillSource } from '../../../skills/skill-catalog.domain';
import type { ThreadCapabilityMisfit } from '../../jobs/placement-rules';
import type { QueuedVerdict } from '../../jobs/placement.service';
import type { ChatThreadKind, ThreadMode, ThreadBackend, ThreadPrError } from '../../common/thread-jobs';
import type { ThreadPendingApproval } from './pending-approvals';
import type { McpStatusThreadServerEntry, McpStatusThreadWithheldEntry } from '../ingest/thread-line';
import type { ThreadSendRefusal } from '../thread-send-rules';
import type { PrismaClient } from '../../../generated/prisma/client';
import { ConflictAppException } from '../../../common/exceptions/conflict-app.exception';
import type { RemovedWorktreeMockFacts, ThreadWorktreeRecord } from './thread-worktree.domain';
import type { DoneWorktree, RemovedWorktree } from '../../common/protocol';

/** #428: the thread's current SESSION turn while no runner has started it: its job and the job's project. */
export interface UnstartedTurn {
  jobId: string;
  projectId: string;
}

/**
 * worktree-cleanup US-002: one thread worktree whose PR the fleet PR-state refresher reads next — `prNumber` set, not
 * removed (`removedAt` null) and `prState` not already `merged` or `closed` — with the repository whose forge reader
 * resolves the PR.
 */
export interface RefreshableWorktreePr {
  id: string;
  prNumber: number;
  prState: string | null;
  prHeadSha: string | null;
  repo: RefreshableWorktreeRepo;
}

/** The repository columns the PR-state refresher builds a forge reader from (`RefreshRepo` structurally). */
export interface RefreshableWorktreeRepo {
  id: string;
  projectId: string;
  provider: 'github' | 'gitlab';
  owner: string;
  name: string;
  githubInstallationId: bigint | null;
  host: string;
}

export const CHAT_THREAD_REPOSITORY = Symbol('CHAT_THREAD_REPOSITORY');

/** One user's advance approval for the next flow created from this thread. */
export interface ThreadPreApproval { userId: string; at: string; costCapUsd: string }

/**
 * Resolves an action's repository, never guessing between multiple checkouts. worktree-cleanup US-004: a removed
 * row (`removedAt` set) is history, not a checkout the thread acts on, so it resolves to nothing — a route that
 * addresses it answers 409 `threads.noWorktree`.
 */
export function resolveThreadWorktree(worktrees: ThreadWorktreeRecord[], repoId?: string): ThreadWorktreeRecord {
  const live = worktrees.filter((row) => row.removedAt === null);
  if (repoId !== undefined) {
    const worktree = live.find((row) => row.repoId === repoId);
    if (!worktree) throw new ConflictAppException({ repoId }, 'threads.noWorktree');
    return worktree;
  }
  if (live.length > 1) throw new ValidationAppException({ reason: 'repoId' }, 'threads.worktreeRequired');
  if (!live[0]) throw new ConflictAppException({}, 'threads.noWorktree');
  return live[0];
}

/** Counter-based sequence allocation with a fallback past existing rows; caller holds the thread row lock. */
export async function allocateThreadSeq(client: PrismaClient, threadId: string): Promise<number> {
  const rows = await client.$queryRaw<Array<{ nextSeq: number }>>`UPDATE "ChatThread" SET "nextSeq" = GREATEST("nextSeq", (SELECT COALESCE(MAX("seq"), 0) + 1 FROM "ChatMessage" WHERE "threadId" = "ChatThread"."id")) + 1 WHERE "id" = ${threadId} RETURNING "nextSeq" - 1 AS "nextSeq"`;
  const seq = rows[0]?.nextSeq;
  if (seq === undefined) throw new Error(`failed to allocate message sequence for thread ${threadId}`);
  return seq;
}

/** The thread's session as the thread stream last folded it (fleet S5a §3.3). `contextReset` is set when the runner lost the transcript on a resume. */
export interface ThreadSession {
  jobId: string;
  state: 'live' | 'closed' | 'failed';
  resumed: boolean;
  contextReset: boolean;
  reason: string | null;
  at: string;
  /** Fleet S5b 1b-D4: the runner hosting this session does not advertise `kodaTools`, so its sessions get none. */
  kodaToolsUnavailableOn?: string;
  /**
   * Fleet S5b 1c-b-D8: the runner hosting this PROJECT session does not advertise `projectCode`, so the session reads
   * no project code. Absent on a REPO thread's session and on a runner that advertised the capability.
   */
  projectCodeUnavailableOn?: string;
  /** thread-mcp US-008: the MCP status the session opened with; kept when the same job closes it. */
  mcp?: ThreadMcpStatus;
  /** thread-mcp US-005: advisory server catalogs collected when this session opened. */
  mcpCatalog?: Record<string, ThreadMcpCatalogEntry>;
}

export interface ThreadMcpCatalogResource { uri: string; name: string; description?: string; mimeType?: string }
export interface ThreadMcpCatalogPromptArgument { name: string; description?: string; required: boolean }
export interface ThreadMcpCatalogPrompt { name: string; description?: string; arguments: ThreadMcpCatalogPromptArgument[] }
export interface ThreadMcpCatalogEntry {
  at: string;
  resources: ThreadMcpCatalogResource[];
  prompts: ThreadMcpCatalogPrompt[];
  truncated?: true;
}

/**
 * thread-mcp US-008: the MCP status a session was opened with — the servers the runner attached or dropped, and the
 * tools it could not offer. `withheldOmitted` counts the entries the runner had to drop to fit the line (US-015).
 */
export interface ThreadMcpStatus {
  servers: McpStatusThreadServerEntry[];
  withheld: McpStatusThreadWithheldEntry[];
  withheldOmitted?: number;
}

/**
 * The thread's last Publish or Discard result (fleet S5a §4), also the `lastWrite` JSON shape. Publish writes
 * `published` or `publish_failed`; Discard writes `discarded` or `discard_failed`.
 */
export type ThreadWriteResult =
  | { kind: 'published'; jobId: string; at: string; sha: string; paths: string[]; ignored: string[]; pr?: { error: ThreadPrError; detail?: string } }
  | { kind: 'publish_failed'; jobId: string; at: string; reason: string }
  | { kind: 'discarded'; jobId: string; at: string; sha: string }
  | { kind: 'discard_failed'; jobId: string; at: string; reason: string };

/** One row of the agent's current todo list (thread-todo US-003). */
export interface ThreadTodoItem {
  text: string;
  status: 'pending' | 'in_progress' | 'completed';
}

/**
 * thread-todo US-003: the agent's current todo list, as `ChatThread.todos` stores it — `source` is the native todo
 * tool or an ACP plan, and `updatedAt` is the runner's own time for the list (or the fold's, when the line carried
 * none). Only the current list is kept; a thread with no list stores SQL NULL.
 */
export interface ThreadTodos {
  items: ThreadTodoItem[];
  source: 'tool' | 'acp';
  updatedAt: string;
}

/**
 * Reads a stored `todos` JSON column as the thread's list. A value that is not an object carrying an `items` array
 * — a row written before the column, a hand-edited row, a torn write — reads as no list at all, so a page never
 * renders something it cannot trust.
 */
export function readThreadTodos(json: unknown): ThreadTodos | null {
  const stored = json as Partial<ThreadTodos> | null | undefined;
  if (typeof stored !== 'object' || stored === null || !Array.isArray(stored.items)) return null;
  return stored as ThreadTodos;
}

/**
 * ticket-spec-step US-001: a thread's create-time ticket, summarized. `ref` is the project key and the ticket number
 * (`WEB-3`) — the form every other surface names a ticket by — and no field here is anything a thread reader may not
 * see: a project member who can read the thread can read the project's tickets.
 */
export interface ChatThreadTicket {
  id: string;
  ref: string;
  title: string;
  status: string;
}

export interface ChatThreadRecord {
  id: string; kind: ChatThreadKind; projectId: string; repoId: string | null; baseRef: string | null; feature: string | null;
  mode: ThreadMode;
  title: string;
  /**
   * ticket-spec-step US-001: the ticket the thread was created for, summarized for whoever may read the thread. Null
   * for a thread created without one, a non-REPO thread, and a thread whose ticket was soft-deleted.
   */
  ticket: ChatThreadTicket | null;
  createdById: string;
  /**
   * The creator's principal type (permissions P1 US-001). Absent means a user: every row written before an agent could
   * create a thread was a user's, and fixtures written before this field existed stay valid.
   */
  createdByType?: 'USER' | 'AGENT';
  /** Display name resolved for list rows only; absent on detail and write-path records. */
  createdByName?: string | null;
  runnerId: string | null; backend: ThreadBackend; status: string; archivedAt: Date | null;
  movedAt?: Date | null;
  movedAfterSeq?: number | null;
  skills: ThreadSkillSource[]; maxCostUsd: string; costUsd: string; estimatedCostUsd?: string | null; tokens: unknown; specPath: string | null;
  pendingQuestion: unknown;
  /**
   * thread-agents-modes US-007: the answerable session approvals the thread waits on, oldest first (at most 20).
   * Always an array — a thread with nothing pending and a row written before the column carry an empty list.
   */
  pendingApprovals: ThreadPendingApproval[];
  session: ThreadSession | null; lastActivityAt: Date; createdAt: Date;
  /**
   * thread-todo US-003: the agent's current todo list, or null when the thread has none. Optional like
   * `homeProject?`, so a typed fixture written before this story keeps compiling.
   */
  todos?: ThreadTodos | null;
  activeJob: { id: string; state: string; requesterUserId: string | null } | null;
  preApproval: ThreadPreApproval | null;
  /**
   * thread-grow-in-place US-002: the thread's worktrees, oldest first. A REPO thread has exactly one (its creation
   * repository); a PROJECT thread starts with none; a WORKSPACE thread never has one. Always an array — a row read
   * without `THREAD_WITH_WORKTREES` maps to an empty list.
   */
  worktrees: ThreadWorktreeRecord[];
  /** Fleet S5b 1d: set on workspace reads. History maps this join to the project name and slug for shared threads. */
  homeProject?: { slug: string; name: string };
}

/** Flow-facing thread read: published SHA is projected from the flow's repository worktree. */
export type FlowThreadRecord = ChatThreadRecord & { publishedSha: string | null };

export interface ThreadHandoffJob { jobId: string; state: string; stateReason: string | null }
export type ChatThreadHandoff = { plan: ThreadHandoffJob | null; run: ThreadHandoffJob | null };

/**
 * thread-publish-pr US-005: everything a thread's first-PR review dispatch is built from — the project the job
 * belongs to, the thread's repository with the auto-review settings a review runs with, and the principal that
 * asked for the PR (the dispatch's requester). `repoId` is null when the thread has no repo or the repo row is
 * gone; the review is then refused (US-006), never dispatched against another repo.
 */
export interface ThreadPrContext {
  projectId: string;
  repoId: string | null;
  autoReviewProfiles: string[];
  /** The repo's cap, as its 4-decimal decimal string (`FleetRepoRecord.autoReviewMaxCostUsd`); '0.0000' with no repo. */
  autoReviewMaxCostUsd: string;
  /** `ThreadWorktree.prRequestedById`/`prRequestedByType`; null on a worktree whose PR request was never recorded. */
  requestedBy: { id: string; type: 'USER' | 'AGENT' } | null;
}

/** What the review dispatch recorded on the thread: the job it created, or the reason there is none (US-006). */
export type ThreadPrReviewUpdate = { jobId: string } | { error: string };

/**
 * US-001 (#424): what a thread needs from the fleet to be hosted — its kind, its mode and its backend. The judge is
 * the same rule placement applies to a thread job, so a create or a mode change refuses exactly what placement
 * would skip.
 */
export interface ThreadServeNeed {
  backend: ThreadBackend;
  kind: ChatThreadKind;
  mode: ThreadMode;
  /** Judge this runner alone (a thread's own runner, which every later turn is pinned to); absent judges the fleet. */
  runnerId?: string | null;
  /** Judge the mode rule only, so a backend change on the runner never refuses a mode change. */
  modesOnly?: true;
  /** #436: a disabled `runnerId` runner is unserved whatever it offers (a send's turn is never placed on one). */
  enabledOnly?: true;
  /**
   * thread-images US-007: the turn carries images, so the runner must advertise `threadImages`. Absent means a
   * text-only need, which every runner hosting the session satisfies.
   */
  images?: true;
  /**
   * thread-grow-in-place US-008: the thread's open worktree count, so a `modesOnly` PROJECT judgement (a mode change)
   * refuses a runner without `threadWorktrees` exactly as placement would. Absent means none.
   */
  worktreeCount?: number;
}

/**
 * S5b 2a-D12: one `PENDING` action of a thread, as the thread detail shows it. `projectSlug` is the slug of the
 * project the action acts in — for a WORKSPACE call the resolved project — never the thread's home project.
 */
export interface ChatThreadPendingAction {
  id: string;
  approvalId: string | null;
  tool: string;
  preview: string;
  projectSlug: string;
  expiresAt: Date;
  createdAt: Date;
}

export type ChatThreadDetail = ChatThreadRecord & {
  movable: boolean;
  sendRefusal: ThreadSendRefusal | null;
  handoff: ChatThreadHandoff;
  /** Oldest first, at most `MAX_PENDING_ACTIONS`; empty for a thread whose actions are all decided (2a-D12). */
  pendingActions: ChatThreadPendingAction[];
  queuedTurn: QueuedVerdict | null;
  /**
   * pr-commands US-011 (PUBLISH-ENH-3): whether the thread's pinned runner advertises `threadPublishPr`, so a client
   * offers the draft-PR option from what the runner can do instead of guessing. `null` when no runner is pinned.
   */
  publishPrSupported: boolean | null;
  /**
   * ticket-spec-step US-002: whether the thread's ticket already has an open VCS pull request — the #231 rule the
   * ticket page's Run handoff mirrors so it can refuse before submitting. False for a thread without a ticket (every
   * WORKSPACE thread) and when the ticket's open `vcs` PR links are none; a fleet-sourced link never counts.
   */
  ticketOpenPr: boolean;
};

/**
 * thread-images US-005: one image of a message, as every message read answers it. No bytes and no storage
 * key cross this shape — the browser fetches the bytes from the read route (US-008) by `id`.
 */
export interface ChatMessageImage {
  id: string;
  mime: string;
  width: number | null;
  height: number | null;
  /** The image's bytes were removed after the read window closed; the message still lists it (US-010). */
  expired: boolean;
}

/**
 * thread-mcp-composer US-006: the notes the runner reported for one user message's expanded input — the prompt it
 * rendered (when the input was one) and the `@server:uri` mentions it expanded, in the runner's own order. Only the
 * notes cross this shape: the expanded body the model read is never stored in the API.
 */
export interface ChatMessageInputExpansion {
  prompt?: { serverId: string; name: string };
  mentions: { ref: string; status: string; note: string }[];
}

export interface ChatMessageRecord {
  id: string; seq: number; jobId: string | null; turnId: string | null; role: string; authorUserId: string | null;
  clientMessageId: string | null; content: string; toolSummary: unknown; status: string; errorReason: string | null;
  usage: unknown; costUsd: string | null; costSource: string | null; createdAt: Date;
  firstTextAt?: Date | null;
  turnEndedAt?: Date | null;
  /** thread-pipeline-awareness US-005: what wrote a user message the person did not type — `wake`, or null. */
  origin?: string | null;
  /** The message's images in `position` order; `[]` when it carries none. */
  images: ChatMessageImage[];
  /** The notes the runner reported for this message's expanded input; null when no `input_expanded` line named it. */
  inputExpansion?: ChatMessageInputExpansion | null;
}

/** Which threads a lookup may see: a project's REPO and PROJECT threads, or one user's WORKSPACE threads. */
export type ThreadScope = { kind: 'project'; projectId: string } | { kind: 'workspace'; userId: string };
/** Read-only aggregate. The personal and project grants must be resolved before querying or paginating. */
export type ThreadHistoryScope = { kind: 'history'; userId: string; actorType: 'USER' | 'AGENT'; personal: boolean; projectIds: 'all' | string[] };
export type ThreadListStatus = 'ACTIVE' | 'CLOSED' | 'ARCHIVED';
/**
 * ticket-spec-step US-002: the thread list's filters. `ticketRef` is a normalized (`KEY-N`) ticket ref — the list then
 * answers only the threads whose linked ticket is that one; a thread with no ticket, or one whose ticket was
 * soft-deleted, never matches.
 */
export type ThreadListFilter = { q?: string; createdBy?: { id: string; type: 'USER' | 'AGENT' }; ticketRef?: string };

/**
 * ticket-spec-step US-002: the shape a `?ticket=` filter accepts once the route has trimmed and upper-cased it — a
 * project key of 2..6 capitals and a ticket number with no leading zero. A ref that fails this is a 400, never a
 * quiet empty list, so a page learns its filter was wrong.
 */
export const THREAD_TICKET_REF_PATTERN = /^[A-Z]{2,6}-[1-9]\d{0,8}$/;

/** The project key and number of a normalized `?ticket=` value, or null when it is not `KEY-N`. */
export function parseThreadTicketRef(ref: string): { key: string; number: number } | null {
  if (!THREAD_TICKET_REF_PATTERN.test(ref)) return null;
  const [key, number] = ref.split('-');
  return { key, number: Number(number) };
}

export interface ChatThreadRepository {
  slotHolders(scope: ThreadScope, runnerIds: string[]): Promise<Array<{ runnerId: string; id: string; title: string; jobId: string; turnId?: string; createdById: string }>>;
  slotSessionCounts(runnerIds: string[]): Promise<Map<string, number>>;
  lockForFlow(projectId: string, threadId: string): Promise<ChatThreadRecord | null>;
  setPreApproval(projectId: string, threadId: string, preApproval: ThreadPreApproval): Promise<ChatThreadRecord>;
  clearPreApproval(projectId: string, threadId: string): Promise<boolean>;
  consumePreApproval(threadId: string): Promise<void>;
  /**
   * #399, US-001 (#424): could the fleet ever host this thread? The misfit of the runner that got furthest, by
   * placement's own thread rules, or null when some runner fits — and also null when no thread-capable runner is
   * enrolled at all (the fleet is not set up yet, so there is nothing to judge).
   */
  threadServeMisfit(need: ThreadServeNeed): Promise<ThreadCapabilityMisfit | null>;
  create(input: { mode?: ThreadMode; kind: ChatThreadKind; projectId: string; repoId: string | null; baseRef: string | null; feature: string | null; title: string; createdById: string; backend: ThreadBackend; skills: ThreadSkillSource[]; maxCostUsd: string; ticketId: string | null }): Promise<ChatThreadRecord>;
  list(scope: ThreadScope | ThreadHistoryScope, status: ThreadListStatus | undefined, skip: number, take: number, filter?: ThreadListFilter): Promise<ChatThreadRecord[]>;
  /** `mockRefs` (#765) also answers each worktree's `mockRefsUnnamed`; without it that list is empty. */
  get(scope: ThreadScope, id: string, options?: { mockRefs?: boolean }): Promise<ChatThreadRecord | null>;
  /**
   * pr-commands US-011 (PUBLISH-ENH-3): can the thread's pinned runner open a draft PR? `true` when its stored
   * capabilities carry `threadPublishPr`, `false` when the pinned runner lacks it (or its row is gone), and `null`
   * when the thread has no runner at all — a thread that never ran has nothing to judge.
   */
  publishPrSupported(thread: Pick<ChatThreadRecord, 'runnerId'>): Promise<boolean | null>;
  movable(thread: Pick<ChatThreadRecord, 'id' | 'runnerId' | 'status'>): Promise<boolean>;
  /** Read-only preflight: a refused move must not cancel a queued turn. Workspace ownership is never bypassed. */
  moveEligibility(scope: ThreadScope, threadId: string, userId: string, canOperate?: boolean): Promise<ChatThreadRecord>;
  /** Job-before-thread locks, eligibility, cancellation, metadata and audit share one transaction.
   * The callback must join that transaction; a refused move rolls back its cancellation too.
   */
  moveThread(scope: ThreadScope, threadId: string, userId: string, canOperate?: boolean, cancelUnstarted?: (turn: UnstartedTurn) => Promise<boolean>): Promise<void>;
  handoff(threadId: string, repoId: string): Promise<ChatThreadHandoff>;
  /**
   * branch fix M1: every addressed worktree's latest PLAN and RUN in one bounded read — thread detail draws one
   * handoff per worktree, and the allowed worktree count is unbounded, so per-row reads would be N+1. A repository
   * with no job of a command answers that side null; every repoId asked for has an entry.
   */
  handoffs(threadId: string, repoIds: readonly string[]): Promise<Map<string, ChatThreadHandoff>>;
  /**
   * 2a-D12: the reader's own preview of the thread's open actions, fenced by `scope` in the query itself — the same
   * visibility `get` applies, so a thread outside the caller's scope answers an empty list rather than another
   * project's or user's previews, with no prior read required.
   */
  pendingActions(scope: ThreadScope, threadId: string): Promise<ChatThreadPendingAction[]>;
  sendRefusalOf(projectId: string, thread: ChatThreadRecord): Promise<ThreadSendRefusal | null>;
  messages(threadId: string, afterSeq: number, limit: number): Promise<ChatMessageRecord[]>;
  /** Whether a message of the thread is in a turn (pending, streaming) or queued for one (steering, waiting). */
  hasOpenMessage(threadId: string): Promise<boolean>;
  /** The status of one message, or null when there is no such message. */
  messageStatus(messageId: string): Promise<string | null>;
  /** The message a client's own id names in the thread, or null when it was never stored. */
  messageIdOf(threadId: string, clientMessageId: string): Promise<string | null>;
  /**
   * #436: `assertServed`, when given, judges the stored thread (backend, kind, mode) before a send that would queue a
   * new turn writes anything, and only after the duplicate check, so a retry of an accepted message still answers the
   * original. A send that feeds a live session is never judged: that session is already hosted.
   *
   * thread-images US-005: `imageIds` are attached to the new message inside the same transaction, in array order.
   * A deduplicated resend answers the original message with its own images and attaches nothing.
   */
  sendMessage(input: { scope: ThreadScope; threadId: string; userId: string; text: string; clientMessageId: string; imageIds?: readonly string[]; repoContext?: string; canOperate?: boolean; assertServed?: (need: ThreadServeNeed) => Promise<void> }): Promise<{ message: ChatMessageRecord; jobId: string | null; deduplicated: boolean }>;
  /**
   * thread-steer US-004: the kind and repository of a thread, read before a waiting start takes its locks so the
   * turn's repository context resolves outside them (1c-D1). Null when the thread row is gone.
   */
  waitingTurnRef(threadId: string): Promise<{ kind: ChatThreadKind; projectId: string; repoId: string | null } | null>;
  /**
   * pre-release-fixes US-002: the threads (project and workspace) that hold at least one `waiting` message created at
   * or before `olderThan` — the work list `ThreadWaitingSweeper` drains. Ordered by that oldest waiting message's
   * `createdAt` ascending, at most `limit` ids, so the threads that have been stranded longest start first.
   */
  staleWaitingThreadIds(olderThan: Date, limit: number): Promise<string[]>;
  /**
   * thread-steer US-004: starts the turn a thread's `waiting` messages asked for, under the send's own locks and
   * checks. Nothing happens while a turn is in flight; a refusal that is not a turn in flight errors the batch with
   * the refusal's key and dispatches nothing; otherwise the batch's lead is dispatched exactly as its send would have
   * been (a `THREAD_INPUT` to the live session, or a new SESSION job) with the joined text and images, and the
   * messages the start changed publish a live event each after the commit.
   *
   * `repoContext` is resolved by the caller before this runs (a forge read must not run inside the transaction), and
   * `assertServed` judges the turn's runner need exactly as a send would.
   */
  startWaitingTurn(input: { threadId: string; repoContext?: string; assertServed?: (need: ThreadServeNeed) => Promise<void> }): Promise<void>;
  publish(projectId: string, threadId: string, userId: string, canOperate?: boolean, openPr?: boolean, repoId?: string): Promise<{ jobId: string | null }>;
  /**
   * thread-publish-pr US-005: the project, repo settings and PR requester a thread's first-PR review dispatch
   * needs, or null when the thread row is gone. A repo row that no longer exists answers `repoId: null`.
   */
  prContext(threadId: string, repoId?: string): Promise<ThreadPrContext | null>;
  /**
   * thread-publish-pr US-005: stores the review dispatch outcome on the thread — the job it created, or the
   * reason there is none. A stored job id clears the error, so a retried dispatch never leaves a stale reason.
   */
  recordPrReview(threadId: string, update: ThreadPrReviewUpdate, repoId?: string): Promise<void>;
  discard(projectId: string, threadId: string, userId: string, canOperate?: boolean, repoId?: string): Promise<{ jobId: string }>;
  /**
   * thread-steer US-005: the person removes a message they queued instead of waiting for its turn. Only a message
   * whose stored author is the caller (or, in a project thread, an any-row `thread.message.send` holder) may be
   * discarded, and only while it is still `waiting`: under the send's own job-then-thread locks any other status
   * answers 409 `threads.notWaiting`, so a discard never races a turn that took the message. An id belonging to
   * another thread is 404, and the message it changed publishes its live event after the commit.
   */
  discardMessage(input: { scope: ThreadScope; threadId: string; messageId: string; userId: string; canOperate?: boolean }): Promise<ChatMessageRecord>;
  archivedThreadIds(runnerId: string): Promise<string[]>;
  /**
   * worktree-cleanup US-003: the PROJECT thread worktrees a sync lists as done for the syncing runner: on an ACTIVE
   * thread pinned to it (`ChatThread.runnerId`), PR `merged` or `closed`, not already removed (`removedAt` null),
   * and with no live `FleetFlow` on its `(threadId, repoId)`. `headSha` travels only when `prHeadSha` is stored.
   *
   * Branch fix B4: the list is a rotating window of at most 100 — least recently listed first — and a full window is
   * stamped as listed, so worktrees the runner cannot clean up never hold every place in it.
   * With `candidate`, revalidate that exact feature/head identity without rotating the offer window.
   */
  doneWorktreesFor(runnerId: string, candidate?: DoneWorktree): Promise<DoneWorktree[]>;
  /**
   * worktree-cleanup US-003: records the removals a runner's housekeeping report names. An entry is applied only to
   * a worktree on a thread pinned to this runner that is not already removed — and, for `pr_done`, only when its PR
   * is `merged` or `closed`. Every other entry is ignored. Sets `removedAt`, `removedReason` and empties
   * `writtenPaths`.
   */
  markWorktreesRemoved(runnerId: string, entries: readonly RemovedWorktree[]): Promise<void>;
  changeMode(projectId: string, threadId: string, actor: { id: string; type: 'USER' | 'AGENT' }, mode: ThreadMode, canOperate: boolean): Promise<ChatThreadRecord>;
  updateCap(scope: ThreadScope, threadId: string, userId: string, maxCostUsd: string, canOperate?: boolean): Promise<ChatThreadRecord>;
  command(scope: ThreadScope, threadId: string, userId: string, type: string, payload: object, canOperate?: boolean, expectedJobId?: string): Promise<void>;
  /**
   * #428: the thread's current job when it is a SESSION turn in QUEUED or ASSIGNED, else null (a PUBLISH or DISCARD
   * job is never Stop's to cancel). Same scope (404) and creator (403) checks as `command`. Read-only: the cancel
   * re-checks the state, and whether the ASSIGN was acked, under the job lock.
   */
  unstartedTurnJob(scope: ThreadScope, threadId: string, userId: string, canOperate?: boolean): Promise<UnstartedTurn | null>;
  /**
   * thread-grow-in-place US-002: the thread's worktrees, oldest first, each with its repository. The same rows
   * `create`, `get` and `list` already carry; this reads them on their own for a caller that has only the id.
   */
  listWorktrees(threadId: string): Promise<ThreadWorktreeRecord[]>;
  /**
   * mock-flow-checks: the slugs of the mocks committed into the live worktree of `repoId`, when its current set is
   * still the published one; empty otherwise.
   */
  committedMockSlugs(threadId: string, repoId: string): Promise<string[]>;
  /**
   * mock-flow-checks: the text of the stored draft the worktree last published; null when the publish carried no
   * spec or that draft is not stored.
   */
  publishedSpecContent(threadId: string, repoId: string): Promise<string | null>;
  /**
   * thread-grow-in-place US-009: the two fields the runner's open-worktree route judges the thread by — its kind
   * (only a PROJECT thread opens worktrees) and whether it is still ACTIVE (an archived thread opens none). Null
   * when the thread row is gone. A kind the column does not know reads as REPO, as every other read maps it.
   *
   * branch fix B1: with `lock`, the row is taken `FOR UPDATE` first, so the gate judges the thread as it is once a
   * concurrent archive is accounted for — call inside the claim's transaction, after the job row lock.
   */
  threadGate(threadId: string, options?: { lock?: boolean }): Promise<{ kind: ChatThreadKind; status: string } | null>;
  /**
   * thread-grow-in-place US-002: `SELECT … FOR UPDATE` on the repository row, inside the caller's transaction. Every
   * path that claims a feature for a repository (a REPO thread's create, US-009's open route) takes it before
   * `findActiveWorktreeHolder`, so two claims of the same feature serialize on the repository and the second sees the
   * first's row.
   */
  lockRepo(repoId: string): Promise<void>;
  /**
   * thread-grow-in-place US-002: the id of another ACTIVE thread holding a worktree of this repository and feature, or
   * null when none does. `exceptThreadId` excludes one thread (the opener's own, so a retried open is idempotent);
   * pass null to check every thread (a create has no id yet). Run inside the transaction that took `lockRepo`.
   * worktree-cleanup US-004: a removed row (`removedAt` set) holds nothing.
   */
  findActiveWorktreeHolder(repoId: string, feature: string, exceptThreadId: string | null): Promise<string | null>;
  /**
   * thread-grow-in-place US-002: inserts one worktree row — US-009's open route adds a PROJECT thread's second and
   * later worktrees this way. The caller holds `lockRepo` and has already refused a feature another active thread
   * holds; the (threadId, repoId) unique index answers a second row for the same repository.
   */
  insertWorktree(input: { threadId: string; repoId: string; feature: string; baseRef: string; specPath: string } & Partial<RemovedWorktreeMockFacts>): Promise<ThreadWorktreeRecord>;
  /**
   * worktree-cleanup US-004: deletes a removed worktree row so the repository can be opened fresh. Only a removed
   * row is ever deleted (its spec versions cascade with it); a live row is left alone. The caller holds the job,
   * thread and repository locks of its transaction, as the open path does. Answers what the row said about the
   * thread's mocks, for the row that replaces it; null when no removed row had the id.
   */
  deleteWorktree(id: string): Promise<RemovedWorktreeMockFacts | null>;
  /**
   * worktree-cleanup US-002: the worktrees whose PR the fleet PR-state refresher reads next — `prNumber` set,
   * `removedAt` null and `prState` not already `merged` or `closed` — each with its repository, least recently
   * attempted first (`prRefreshedAt`, branch fix B3), at most `limit` rows.
   */
  findRefreshableWorktreePrs(limit: number): Promise<RefreshableWorktreePr[]>;
  /**
   * worktree-cleanup US-002: stores the PR state (`open` | `draft` | `merged` | `closed`) and head commit the refresher
   * read for one worktree, together with the attempt (`prRefreshedAt`). `prHeadSha` is null when the forge reported
   * none. Branch fix B1: the write applies only while the row still names the `prNumber` the read was for and is not
   * removed, and answers whether it did — a delayed read never overwrites a newer PR the row now holds.
   */
  setWorktreePrState(id: string, prNumber: number, prState: string, prHeadSha: string | null): Promise<boolean>;
  /**
   * Branch fix B3: records the attempt alone for worktrees whose PR the refresher could not read (a failing read, or a
   * repository whose reader could not be built), so an unreadable row rotates behind the rest instead of holding the
   * head of every batch. Never touches `prState` or `prHeadSha`.
   */
  touchWorktreePrRefresh(ids: readonly string[]): Promise<void>;
  /**
   * Archives the thread and answers the id of the job still active on it (to be cancelled), or null when there is
   * none. worktree-cleanup US-005: `force` is the caller's acknowledgement of the archive warning — without it, a
   * worktree of the thread holding unpublished work (`worktreeHasUnpublishedWork`) refuses the archive with 409
   * `threads.archiveUnpublished` inside the same transaction, before the status changes. A WORKSPACE thread has no
   * worktrees, so its route passes `false` and behaves as before.
   */
  archive(scope: ThreadScope, threadId: string, userId: string, canArchive: boolean, force: boolean): Promise<string | null>;
}
