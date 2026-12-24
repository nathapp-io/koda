/**
 * Fleet S5a wire types for the web (hand-written: the web has no generated client).
 * Shapes mirror the API DTOs in apps/api/src/fleet/threads/dto/thread.dto.ts and the
 * ThreadLiveEvent in apps/api/src/live/thread-event-bus.ts. Money is a Decimal.toString()
 * string (`costUsd` `'0'`, `maxCostUsd` `'5'`, `'1.25'`) and is only ever shown with usd()
 * — the browser never sums or re-rounds it (web context A7).
 */

/**
 * Runtime mirror of packages/fleet-protocol/src/threads.ts (`ChatThreadKind`, fleet S5b).
 * A PROJECT thread needs no repository: its `repoId`, `baseRef`, `feature` and `specPath` are null
 * and it has no Publish, Discard, Plan or Run. A WORKSPACE thread is personal (the top-level
 * `/threads` routes): it has no repository and no project scope either, and carries its
 * `homeProject` instead.
 */
export type ChatThreadKind = 'REPO' | 'PROJECT' | 'WORKSPACE'

/** Runtime mirror of packages/fleet-protocol/src/threads.ts (`ThreadAgent`): the ACP backends a runner can host. */
export type ThreadAgent = 'claude' | 'codex' | 'cursor'

/**
 * Runtime mirror of packages/fleet-protocol/src/threads.ts (`ThreadMode`), thread-agents-modes: the execution
 * profile a thread's turns run with. A REPO or PROJECT thread may be created with any of the three
 * (thread-grow-in-place US-015); a WORKSPACE thread has no checkout and stays `read`.
 */
export type ThreadMode = 'read' | 'ask' | 'full'

/** Runtime mirror of packages/fleet-protocol/src/threads.ts (`ThreadBackend`). */
export type ThreadBackend =
  | { kind: 'native'; model?: string; effort?: string }
  | { kind: 'acp'; agent: ThreadAgent; model?: string; effort?: string }

/** The skills the thread was created with (skill-catalog.domain.ts `ThreadSkillSource`). */
export interface ThreadSkillSource {
  sourceId: string
  owner: string
  repo: string
  sha: string
  skills: Array<{ name: string; dir: string; description: string }>
}

/**
 * One reason the API refuses a send (`thread-send-rules.ts`); only GET /:id and archive carry it. thread-steer US-007
 * adds `inputQueueFull`: the DTO-only refusal a thread holding too many queued messages answers, which the composer
 * renders in place of a send. `turnRunning` stays in the enum for the server's own refusal list, even though the
 * composer no longer derives it — a message sent during a turn now steers that turn or waits for the next one.
 */
export type ThreadSendRefusal =
  | 'disabled' | 'archived' | 'costCap' | 'budgetPaused' | 'runnerOffline' | 'runnerOutdated'
  | 'closing' | 'turnRunning' | 'inputQueueFull'

export interface ThreadTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface ThreadPendingQuestion {
  requestId: string
  text: string
  expiresAt: string
}

export interface ThreadMcpServerStatus {
  id: string
  source: 'repo' | 'project'
  transport: 'stdio' | 'http' | 'sse'
  state: 'attached' | 'dropped'
  signInRequired?: true
  reason?: string
}

export interface ThreadMcpWithheldTool {
  serverId: string
  source: 'repo' | 'project'
  name: string
  reason: 'absent-from-lock' | 'schema-changed'
  schemaHash: string
  description: string
}

/** Runtime mirror of the runner's thread MCP status line folded into a session. */
export interface ThreadMcpStatus {
  servers: ThreadMcpServerStatus[]
  withheld: ThreadMcpWithheldTool[]
  withheldOmitted?: number
}

export interface ThreadMcpCatalogResource { uri: string; name: string; description?: string; mimeType?: string }
export interface ThreadMcpCatalogPromptArgument { name: string; description?: string; required: boolean }
export interface ThreadMcpCatalogPrompt { name: string; description?: string; arguments: ThreadMcpCatalogPromptArgument[] }
export interface ThreadMcpCatalogEntry { at: string; resources: ThreadMcpCatalogResource[]; prompts: ThreadMcpCatalogPrompt[]; truncated?: true }
export interface ChatMessageInputExpansion { prompt?: { serverId: string; name: string }; mentions: { ref: string; status: string; note: string }[] }

export interface ThreadTodoItem {
  text: string
  status: 'pending' | 'in_progress' | 'completed'
}

export interface ThreadTodos {
  items: ThreadTodoItem[]
  source: 'tool' | 'acp'
  updatedAt: string
}

/** The thread's session as the thread stream last folded it (chat-thread.domain.ts `ThreadSession`). */
export interface ThreadSession {
  jobId: string
  state: 'live' | 'closed' | 'failed'
  resumed: boolean
  contextReset: boolean
  reason: string | null
  at: string
  /** Set when the session's runner lacks koda tools capability (fleet S5b US-007). */
  kodaToolsUnavailableOn?: string
  /** Set when a PROJECT session's runner lacks projectCode capability (fleet S5b 1c-b-D8). */
  projectCodeUnavailableOn?: string
  /** MCP servers attached to this session and tools withheld by the repository lock or project approvals. */
  mcp?: ThreadMcpStatus
  /** Advisory resource and prompt snapshot reported by the runner. */
  mcpCatalog?: Record<string, ThreadMcpCatalogEntry>
}

/**
 * B3 (whole-branch review): the runner's outcome for the last decision sent for one pending request. The decision route
 * answers `200` as soon as the command is queued, so this is the only thing that says whether the session took it; a
 * rejection leaves the request pending (the runner refused the decision, not the request).
 */
export interface ThreadApprovalDelivery {
  /** Which way the last decision went. */
  decision: 'allow' | 'deny'
  /** `ok` = the session accepted it; `rejected` = the runner refused it and the request is still pending. */
  result: 'ok' | 'rejected'
  /** The runner's own reason for a rejection; null when it gave none. Never trusted as markup (B4-D1). */
  detail: string | null
  /** When the runner acknowledged the decision. */
  at: string
}

/**
 * One answerable session approval the thread waits on (mirrors the API's `ThreadPendingApprovalDto`, thread-agents-modes
 * US-007): oldest first, at most 20. `command`, `reason` and `unsandboxed` are absent when the runner's request did not
 * carry them. Every field is runner/agent text, so the card renders it through `{{ }}` interpolation only (B4-D1).
 */
export interface ThreadPendingApprovalDto {
  /** The request id the decision route takes. */
  requestId: string
  tool: string
  summary: string
  /** The command the tool would run, when it runs one. */
  command?: string
  /** Why the runner is asking. */
  reason?: string
  /** When the runner stops waiting for the decision. */
  expiresAt: string
  /** Set when the request would leave the session sandbox. */
  unsandboxed?: true
  /** Set when the approval was raised by the web exposure guard. */
  webExposure?: true
  /** Absent until a decision for this request has been acknowledged (B3). */
  delivery?: ThreadApprovalDelivery
  /** The unvouched web reads a "trust until next read" grant would cover; absent for ordinary requests. */
  webReview?: ThreadWebReview
}

/** The retained reads of a web review (mirrors the protocol's `ThreadWebReview`). Every string is agent text. */
export interface ThreadWebReview {
  /** N: every read through this count is covered, including omitted ones. */
  readCount: number
  incomplete: boolean
  reads: Array<{ seq: number; title: string; url: string }>
}

/** The grant sent with an `allow` decision (mirrors the protocol's `ThreadWebTrust`). */
export interface ThreadWebTrust {
  grant: 'until-next-read'
  throughReadCount: number
  confirmOmitted?: true
}

/** A decision a person sends for one pending approval (US-008: Approve maps to `allow`, Deny to `deny`). */
export type ThreadApprovalDecision = 'allow' | 'deny'

/**
 * The thread's last Publish or Discard result (chat-thread.domain.ts `ThreadWriteResult`, also the
 * `lastWrite` wire shape). Publish writes `published` or `publish_failed`; Discard writes `discarded`
 * or `discard_failed`.
 */
export type ThreadWriteResult =
  | { kind: 'published'; jobId: string; at: string; sha: string; paths: string[]; ignored: string[]; pr?: { error: string; detail?: string } }
  | { kind: 'publish_failed'; jobId: string; at: string; reason: string }
  | { kind: 'discarded'; jobId: string; at: string; sha: string }
  | { kind: 'discard_failed'; jobId: string; at: string; reason: string }

/** The latest PLAN or RUN job of a thread, by `queuedAt` (chat-thread.domain.ts `ThreadHandoffJob`). */
export interface ThreadHandoffJob {
  jobId: string
  state: string
  stateReason: string | null
}

/** The thread's latest PLAN and RUN (chat-thread.domain.ts `ChatThreadHandoff`). */
export interface ThreadHandoff {
  plan: ThreadHandoffJob | null
  run: ThreadHandoffJob | null
}

/**
 * thread-grow-in-place US-002/US-014: one worktree of a thread (mirrors the API's `ThreadWorktreeDto`). A REPO thread
 * carries exactly one (its creation repository); a PROJECT thread carries none until its agent opens one; a WORKSPACE
 * thread never carries one.
 *
 * Everything the thread row still says about its checkout is answered here instead: the repository (`repoId`, and
 * `repo` as `owner/name`), the branch (`feat/<feature>` from `baseRef`), the published spec (`specPath`,
 * `specPublished`), the files write_doc touched (`writtenPaths`), the last Publish or Discard (`lastWrite`), whether
 * the runner reported the checkout stale (`stale`), the PR and review state, and the worktree's own handoff jobs — a
 * PLAN or RUN on one repository says nothing about another.
 */
export type ThreadSpecRefusalReason = 'too_large' | 'not_text' | 'unreadable' | 'hash_mismatch'

export interface ThreadWorktreeDto {
  /** The ThreadWorktree row id. Actions address a worktree by `repoId`, never by this id. */
  id: string
  threadId: string
  /** The FleetRepo id of the worktree's repository: the `repoId` every thread action posts. */
  repoId: string
  /** The repository as `owner/name`; null only for a row read without its repository. */
  repo: string | null
  feature: string
  baseRef: string
  specPath: string
  writtenPaths: string[]
  publishedSha: string | null
  specPublished: boolean
  lastWrite: ThreadWriteResult | null
  /** The runner reported this checkout stale; shown as that row's stale banner. */
  stale: boolean
  /**
   * thread-spec-panel-flow US-003: the newest spec draft the runner uploaded for this checkout, and its sha256 —
   * null before the first upload. Optional here so a payload from an older API still type-checks, and a worktree
   * without one is offered by no spec panel.
   */
  latestSpecVersion?: number | null
  latestSpecSha256?: string | null
  /**
   * The sha256 of the spec the last publish committed, or null when that publish carried none. It is the panel's
   * only link to the published spec: a thread publish never pushes, so the forge cannot serve one.
   */
  publishedSpecSha256?: string | null
  /** mock-publish: the thread's approved mocks still have to reach this worktree. */
  mocksAhead: boolean
  /**
   * mock-publish: why the last publish left the mocks out; null once the approved set has changed since. A string, not
   * a union: a newer API may answer a reason this web does not know.
   */
  mockSkipReason: string | null
  /**
   * mock-flow-checks: whether a flow started now would be for a spec that changes UI (`changes`), or does not say
   * (`undeclared`), with no committed mock; null otherwise. A string, for a value this web does not know.
   */
  uiMockGap: string | null
  /**
   * #765: the committed mock paths the published spec does not name. A notice, never a gate. Absent from an older API
   * and empty on the thread list, which does not look it up.
   */
  mockRefsUnnamed?: string[]
  /** mock-flow-checks: what the newest spec draft declares about UI; null when it declares nothing. */
  latestSpecUiImpact: 'none' | 'changes' | null
  prUrl: string | null
  prNumber: number | null
  prError: string | null
  prReviewJobId: string | null
  prReviewError: string | null
  handoff: ThreadHandoff
  /**
   * worktree-cleanup US-004/US-009: the server's own verdict that this checkout holds work the owner has not published
   * (a live worktree with written paths, whose newest draft differs from the published spec, or (mock-publish) with an
   * approved mock that changed since its last publish). The web never re-derives the rule: the row's draft banner and
   * the archive dialog's warning both read this field. Optional here so a payload or fixture written before the field
   * still type-checks, and an absent flag reads as published.
   */
  unpublished?: boolean
  /**
   * worktree-cleanup US-004/US-009: when the runner reported this worktree removed, as an ISO instant; null (or
   * absent) while the checkout is live. A removed worktree offers no Publish, Discard, Plan or Run.
   */
  removedAt?: string | null
  /**
   * worktree-cleanup US-004/US-009: why the runner removed the worktree — `pr_done` after a merged PR, `idle` after
   * the idle TTL; null (or absent) while it is live.
   */
  removedReason?: WorktreeRemovalReason | null
  /** The most recent reason the worktree's spec could not be stored as a draft. */
  specRefusal?: { reason: ThreadSpecRefusalReason; bytes: number | null; at: string } | null
}

/** worktree-cleanup US-004/US-009: the two reasons a runner removes a thread worktree (mirrors `WorktreeRemovalReason`). */
export type WorktreeRemovalReason = 'pr_done' | 'idle'

export interface ThreadPreApproval {
  userId: string
  at: string
  costCapUsd: string
}

/**
 * thread-spec-panel-flow US-003/US-009: one stored spec draft of a worktree, as the list route answers it
 * (`GET /projects/:slug/threads/:id/worktrees/:repoId/spec-versions`, newest first). The text is not in the list
 * answer — the panel names a version from here and reads its text from the single-version route.
 */
export interface ThreadSpecVersionSummary {
  /** The draft number, 1 for the first upload of the worktree and +1 per stored change. */
  version: number
  /** Lowercase hex SHA-256 of the draft text. */
  sha256: string
  /** UTF-8 length of the draft text in bytes. */
  bytes: number
  createdAt: string
}

/** One stored spec draft with its text, as the single-version route answers it. */
export interface ThreadSpecVersionDto extends ThreadSpecVersionSummary {
  /** The spec file text, exactly as the runner uploaded it. */
  content: string
}

/**
 * thread-grow-in-place US-015: the thread row no longer carries its checkout state. `writtenPaths`, `publishedSha`,
 * `specPublished` and `lastWrite` are answered per worktree (`ThreadWorktreeDto`), as the PR fields below are, so a
 * client that reads the thread row for them has nothing to read.
 */
export interface ThreadDto {
  id: string
  /** US-005: linked ticket summary; optional for older workspace payloads. */
  ticket?: { id: string; ref: string; title: string; status: string } | null
  kind: ChatThreadKind
  /**
   * thread-grow-in-place US-002: the thread's worktrees, oldest first — one for a REPO thread, none to many for a
   * PROJECT thread, never any for a WORKSPACE thread. The API always sends it; optional here so a payload written
   * before the feature still type-checks, and an absent list reads as no worktree (so nothing is offered that the API
   * would refuse).
   */
  worktrees?: ThreadWorktreeDto[]
  /**
   * The execution profile the thread's turns run with (thread-agents-modes US-004). The API always sends it; optional
   * here so a payload written before the feature still type-checks, and a thread with no mode reads as `read`.
   */
  mode?: ThreadMode
  repoId: string | null
  baseRef: string | null
  feature: string | null
  /** The host project of a WORKSPACE thread; absent on REPO and PROJECT threads. */
  homeProject?: { slug: string; name: string }
  title: string
  createdById: string
  /** Display name resolved for list rows; absent on older API responses. */
  createdByName?: string | null
  runnerId: string | null
  backend: ThreadBackend
  status: string
  archivedAt: string | null
  skills: ThreadSkillSource[]
  maxCostUsd: string
  costUsd: string
  /** API-price estimate of unpriced usage; optional for older API payloads. */
  estimatedCostUsd?: string | null
  tokens: ThreadTokens | null
  specPath: string | null
  pendingQuestion: ThreadPendingQuestion | null
  /** Current agent-authored plan; optional for payloads from an older API. */
  todos?: ThreadTodos | null
  /**
   * The answerable session approvals the thread waits on, oldest first (thread-agents-modes US-007). Optional here for
   * the same reason as `pendingActions`: a payload written before the feature renders no approval card.
   */
  pendingApprovals?: ThreadPendingApprovalDto[]
  session: ThreadSession | null
  lastActivityAt: string
  createdAt: string
  /** The thread's current THREAD job, when one is not terminal. */
  activeJob: { id: string; state: string; requesterUserId?: string | null } | null
  preApproval: ThreadPreApproval | null
  /** Set after moving a thread to a different runner; the timeline marker follows this message sequence. */
  movedAt?: string | null
  movedAfterSeq?: number | null
}

export interface ThreadSlotHolder {
  turnId?: string
  /** The holder thread's creator; the confirmed stop admits them as well as the any-row `thread.stop` (US-005). */
  createdById: string
  id: string
  title: string
  jobId: string
}

export interface ThreadQueuedTurn {
  jobId: string
  queuedAt: string
  verdict: string
  /**
   * One per runner that could host the queued turn (queued-holders.ts `withSlotHolders`). `hiddenHolders` is how many
   * running session turns hold that runner beyond the holders listed here — turns the viewer may not see, so only
   * their count is sent.
   */
  reasons: { runnerName: string; reason: string; holders?: ThreadSlotHolder[]; hiddenHolders?: number }[]
}

export interface ThreadDetailDto extends ThreadDto {
  /** US-005: whether this ticket has an open VCS pull request. */
  ticketOpenPr?: boolean
  /** Present only when the active queued turn has an actionable placement explanation. */
  queuedTurn?: ThreadQueuedTurn | null
  sendRefusal: ThreadSendRefusal | null
  handoff: ThreadHandoff
  /**
   * pr-commands US-012/US-017: the pinned runner is unavailable and no turn is active (except an unstarted SESSION),
   * so a person may move the thread to a runner that is available now. The API always sends it; optional here so a
   * payload written before the feature still type-checks, and an absent flag reads as "not movable".
   */
  movable?: boolean
  /**
   * pr-commands US-011/US-017: whether the thread's pinned runner can open a draft PR (`threadPublishPr`), and `null`
   * when no runner is pinned. Optional for the same reason as `movable`; only `true` turns the publish dialog's PR
   * switch on, so an unknown capability never opens a PR the runner cannot publish.
   */
  publishPrSupported?: boolean | null
  /**
   * Fleet S5b 2aw-D5: the thread's PENDING assistant actions, oldest first. The API always sends it; optional here so
   * a payload written before the feature still type-checks, and a thread with no pending action renders nothing.
   */
  pendingActions?: PendingActionDto[]
}

/**
 * One PENDING assistant action of a thread (2aw-D5, mirroring the API's `PendingActionDto`). The preview is the text
 * the creator decides on; `projectSlug` is the project the action acts IN, which a WORKSPACE action may differ from
 * the thread's home project, so a decision must use it rather than the page's slug.
 */
export interface PendingActionDto {
  id: string
  /** The summary approval the action opened; null while `propose` has not linked one yet. */
  approvalId: string | null
  tool: string
  preview: string
  projectSlug: string
  expiresAt: string
  createdAt: string
}

/** One tool/approval entry of a message's folded `toolSummary` (tool-summary.ts `ToolSummaryEntry`). */
export interface ToolSummaryEntry {
  callId: string
  name: string
  input: string
  isError: boolean | null
  preview: string
  decidedBy: string | null
  decision?: ThreadApprovalDecision
}

export interface ChatMessageImage {
  id: string
  mime: string
  width: number | null
  height: number | null
  expired: boolean
}

export interface ChatMessageDto {
  id: string
  seq: number
  jobId: string | null
  turnId: string | null
  role: string
  /** Origin marker for automatic thread wake prompts; absent on historical payloads. */
  origin?: string | null
  authorUserId: string | null
  clientMessageId: string | null
  content: string
  images?: ChatMessageImage[]
  toolSummary: ToolSummaryEntry[] | null
  status: string
  errorReason: string | null
  usage: unknown
  inputExpansion?: ChatMessageInputExpansion | null
  costUsd: string | null
  costSource: string | null
  createdAt: string
  /** API fold time of the turn's first non-empty text delta; absent on older payloads. */
  firstTextAt?: string | null
  /** API fold time of the turn_end line; absent on older payloads. */
  turnEndedAt?: string | null
}

/** Content-free live event of one thread (thread-event-bus.ts `ThreadLiveEvent`). */
export type ThreadLiveEvent = { id: string; threadId: string; at: string } & (
  | { type: 'delta'; messageId: string; text: string }
  | { type: 'message'; messageId: string }
  | { type: 'question'; requestId: string; text: string }
  | { type: 'thread' }
)

/**
 * One ACP agent's discovery offer (runner-summary.dto.ts `ThreadAcpOffer`, thread-agents-modes). `loggedIn` is null
 * when the agent was not probed or its probe failed; a not-logged-in agent is still launchable but absent from `acp`.
 */
export type AcpProbeErrorCode = 'timeout' | 'unavailable' | 'error'

export interface AcpProbeError {
  code: AcpProbeErrorCode
  at: string
}

export interface ThreadAcpOffer {
  agent: ThreadAgent
  launchable: boolean
  loggedIn: boolean | null
  models: string[]
  efforts: string[]
  checkedAt?: string
  lastError?: AcpProbeError
}

/** Runner capability report as the web sees it (runner-summary.dto.ts). */
export interface RunnerThreadBackends {
  native: string[]
  /** Full native catalog reported by newer runners; absent on older API responses. */
  nativeCatalog?: string[]
  acp: ThreadAgent[]
  /** Absent when the runner reports no offers (or its offer list was malformed). */
  acpOffers?: ThreadAcpOffer[]
  /** Per-agent model reasoning levels; absent on older runner summaries. */
  acpModelEfforts?: Partial<Record<ThreadAgent, Record<string, string[]>>>
}

export type SessionLabel = 'starting' | 'closing' | 'live' | 'failed' | 'closed' | 'none'

/** Why the composer cannot send: the API refusal, or the viewer-only read-only case. */
export type ComposerReason = ThreadSendRefusal | 'readOnly'