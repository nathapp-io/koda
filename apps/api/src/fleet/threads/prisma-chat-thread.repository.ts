import { randomUUID } from 'node:crypto';
import { committedEffect, withCommittedEffects } from '../../common/committed-effects';
import { ThreadUndeliveredHooks } from './thread-undelivered-hooks';
import { ThreadMessageCreatedHooks } from './thread-message-created-hooks';
import { ThreadEventBus } from '../../live/thread-event-bus';
import { threadModeKey } from './thread-mode';
import threadMessages from '../../i18n/en/threads.json';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { THREAD_WAITING_CHECK, type ThreadWaitingCheckEvent } from './thread-waiting-check.event';
import { ConfigType } from '@nestjs/config';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import { FLEET_CFG, fleetConfig } from '../../config/fleet.config';
import { EMAIL_CFG, type IEmailConfig } from '../../config/email.config';
import { buildThreadPrBody } from './thread-pr-body';
import { buildMoveHandoff, moveHandoffFilled, THREAD_MOVE_HANDOFF_PAGE_SIZE, type MoveHandoffMessage } from './thread-move-handoff';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { ForbiddenAppException, AppException, NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { FleetCommandType, FleetJobState } from '../../common/enums';
import { bookkeeping } from '../../action-context/audit-coverage';
import { actorTypeFor, type ActorType } from '../../action-context/action-context';
import { DEFAULT_APPROVAL_TIMEOUT_SEC, type DoneWorktree, type RemovedWorktree, type RunnerCapabilities } from '../common/protocol';
import { LIVE_FLOW_STATES } from '../flows/flow-states';
import { threadCapabilityMisfit, threadModeMisfit, threadWorktreesMisfit, THREAD_MISFIT_ORDER, type ThreadCapabilityMisfit } from '../jobs/placement-rules';
import { isRunnerOnline } from '../common/runner-online';
import { DuplicateActiveJobError, FLEET_JOB_REPOSITORY, type IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import { ACTIVE_STATES } from '../jobs/job-state';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { PlacementService } from '../jobs/placement.service';
import { RunnerNotifier } from '../jobs/runner-notifier';
import { BudgetGate } from '../budgets/budget-gate';
import { jobGateKeys } from '../budgets/budget-rules';
import { BudgetPausedException } from '../budgets/budget.exceptions';
import type { BudgetPolicyRecord } from '../budgets/domain/budget.domain';
import { buildWorkspaceThreadInstructions, buildProjectThreadInstructions, buildThreadInstructions, renderBriefBlock } from './thread-instructions';
import { cappedSpendUsd, sendRefusal, steersRunningTurn, THREAD_MIN_PROTOCOL_VERSION, THREAD_OPEN_MESSAGE_STATUSES, THREAD_QUEUED_INPUT_LIMIT, THREAD_QUEUED_INPUT_STATUSES, type ThreadSendRefusal } from './thread-send-rules';
import { allocateThreadSeq, parseThreadTicketRef, readThreadTodos, resolveThreadWorktree, type ChatMessageInputExpansion, type ChatMessageRecord, type ChatThreadHandoff, type ChatThreadPendingAction, type ChatThreadRecord, type ChatThreadRepository, type RefreshableWorktreePr, type ThreadHandoffJob, type ThreadPreApproval, type UnstartedTurn, type ThreadScope, type ThreadServeNeed, type ThreadSession, type ThreadListStatus, type ThreadListFilter, type ThreadHistoryScope, type ThreadPrContext, type ThreadPrReviewUpdate } from './domain/chat-thread.domain';
import { readPrincipalNames } from '../../common/utils/event-labels';
import { attachImages, MESSAGE_IMAGES_INCLUDE, toMessageImage, toThreadImageRef, type MessageImageRow } from './images/attach-images';
import { readPendingApprovals } from './domain/pending-approvals';
import type { ThreadSkillSource } from '../../skills/skill-catalog.domain';
import { MAX_PENDING_ACTIONS } from '../assistant/requests/assistant-action-request.domain';
import { DELIVERABLE_STATUSES, MAX_DELIVERED_NOTES, deliveryText } from '../assistant/actions/outcome-delivery';
import { requestOutcomeNote } from '../assistant/requests/request-outcome-note';
import type { ChatThreadKind, ThreadAction, ThreadMode, ThreadBackend, ThreadImageRef, ThreadSteerPayload } from '../common/thread-jobs';
import { THREAD_LIMITS } from '../common/thread-jobs';
import { waitingBatch } from './thread-waiting-batch';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { PermissionService } from '../../permissions/permission.service';
import type { PrincipalRef } from '../../permissions/permissions.types';
import { threadAuditKey } from './thread-audit';
import { readApprovalDecision, type ThreadWebTrustInput } from './thread-decision';
import { readApprovedMocks } from '../mocks/approved-mocks.queries';
import { mockSetOf } from '../mocks/mock-set';
import { mocksForWorktree } from '../mocks/mock-targets';
import { mockCommitted, unnamedMockPaths } from '../flows/flow-mock-gap';
import { toSpecUiImpact, type SpecUiImpact } from './domain/spec-ui-impact';
import { isRetryableMockSkip } from '../mocks/mock-skip';
import { planPublishMocks, type PublishMockPlan } from '../mocks/publish-mocks';
import { mapThreadWorktree, THREAD_WITH_WORKTREES, worktreeHasUnpublishedWork, type RemovedWorktreeMockFacts, type ThreadWorktreeRecord, type ThreadWorktreeRow, needsPublishedSpecLookup } from './domain/thread-worktree.domain';

/** The states a thread's current job is no longer live in (job-state.ts owns these). Prisma's `notIn` wants a mutable list. */
const TERMINAL_JOB_STATES: string[] = ['COMPLETED', 'FAILED', 'CANCELLED', 'CRASHED', 'ESCALATED'];

/** branch fix M1: how many pages of `THREAD_MOVE_HANDOFF_PAGE_SIZE` one handoff read may walk (1000 messages). */
const THREAD_MOVE_HANDOFF_MAX_PAGES = 20;

/**
 * worktree-cleanup US-003: the PR states a done worktree is in once the refresher has read them (US-002's
 * `mapPrState` values). Anything else — `open`, `draft`, null — is still live work.
 */
const DONE_PR_STATES: string[] = ['merged', 'closed'];

/**
 * worktree-cleanup US-003: the most done worktrees one sync lists. The limit counts the worktrees the runner may
 * actually clean up (the query already excludes the live-flow ones), and a runner reports back what it removed,
 * which takes those rows out of the query — so a longer backlog drains over consecutive syncs.
 */
const MAX_DONE_WORKTREES = 100;

/** A stored `PROJECT` or `WORKSPACE` reads as itself; anything else (missing on old rows, or unknown) is a REPO thread. */
const mapThreadKind = (kind: string | null | undefined): ChatThreadKind =>
  (kind === 'PROJECT' || kind === 'WORKSPACE' ? kind : 'REPO');

/**
 * thread-steer (branch fix B2): how many batches one waiting check may handle. A refusal errors at least one message
 * and a thread holds at most `THREAD_QUEUED_INPUT_LIMIT` queued messages, so this bound never cuts a batch that would
 * have started; the two extra rounds cover a lock retry and one whole batch starting.
 */
const WAITING_START_ROUNDS = THREAD_QUEUED_INPUT_LIMIT + 2;

/** thread-steer US-002: the stored backend's kind (`native` or `acp`); a row with no readable backend steers nothing. */
const backendKindOf = (backend: unknown): string => {
  const kind = (backend as { kind?: unknown } | null)?.kind;
  return typeof kind === 'string' ? kind : '';
};

/**
 * thread-steer US-002: the send refusal plus the facts the steer rule reads, so the rule reuses what the refusal
 * already queried instead of asking again. `openTurn` is a `pending` or `streaming` message (a turn really running);
 * `closeRequested` is a `THREAD_CLOSE` queued at the job's lease epoch. A budget refusal carries the paused policy so
 * the 409 names its scope.
 */
type SendRefusalResult =
  | { refusal: 'budgetPaused'; pausedPolicy: BudgetPolicyRecord; openTurn: boolean; closeRequested: boolean }
  | {
    refusal: Exclude<ThreadSendRefusal, 'budgetPaused'> | null;
    pausedPolicy: null;
    openTurn: boolean;
    closeRequested: boolean;
  };

/**
 * thread-publish-pr US-005: the cap a thread with no repository reports. No dispatch is allowed on it (US-006
 * refuses), so the value only has to be a valid decimal string in the same 4-decimal shape as a repo's.
 */
const NO_REPO_CAP = '0.0000';

/** A runner row that stored no capabilities hosts nothing: every thread rule misfits on it. */
const NO_CAPABILITIES = { threadBackends: undefined } as unknown as RunnerCapabilities;

/**
 * thread-steer US-004: the image columns a waiting batch reads. The batch rule needs each message's count in
 * `position` order, and the `THREAD_INPUT` (or the new job's ASSIGN) needs the runner's ref — identity, type, digest
 * and size — so both come from the same read, and no bytes or storage key are touched.
 */
const WAITING_IMAGES_INCLUDE = {
  orderBy: { position: 'asc' },
  select: { id: true, mime: true, width: true, height: true, expiredAt: true, sha256: true, sizeBytes: true },
} as const;

/**
 * A waiting message as the batch reads it: the stored row, which already carries every field the batch rule reads,
 * plus its images as the runner's ref needs them.
 */
type WaitingMessageRow = Prisma.ChatMessageGetPayload<object> & {
  images: Array<{ id: string; mime: string; width: number | null; height: number | null; expiredAt: Date | null; sha256: string; sizeBytes: number }>;
};

/**
 * thread-steer US-004: the principal type a stored message's author names. `AGENT` only when the row says so: a row
 * written before agents could send names a user, and no action context may relabel it.
 */
const authorTypeOf = (message: { authorType?: string | null }): ActorType => (message.authorType === 'AGENT' ? 'AGENT' : 'USER');

/**
 * thread-steer US-004: the i18n key an `AppException` refusal names — the message a refused batch stores as its
 * `errorReason`. Anything else is not a refusal and must not be turned into one.
 */
const refusalKeyOf = (error: unknown): string | null =>
  error instanceof AppException && typeof error.prefix === 'string' && error.prefix.length > 0 ? error.prefix : null;

/** #436: what hosting this stored thread needs: its backend, kind and mode, on its pinned runner when it has one. */
const serveNeedOf = (thread: { kind: string | null; mode: string | null; backend: unknown; runnerId: string | null }): ThreadServeNeed => ({
  backend: thread.backend as ThreadBackend,
  kind: mapThreadKind(thread.kind),
  mode: (thread.mode ?? 'read') as ThreadMode,
  runnerId: thread.runnerId,
  enabledOnly: true,
});

/** Shared visibility fence, applied before and after acquiring mutation locks. */
const scopeWhere = (scope: ThreadScope): Prisma.ChatThreadWhereInput => scope.kind === 'project'
  ? { projectId: scope.projectId, kind: { not: 'WORKSPACE' } }
  : { createdById: scope.userId, kind: 'WORKSPACE' };
const homeProjectInclude = (scope: ThreadScope) => scope.kind === 'workspace'
  ? { project: { select: { slug: true, name: true } } } as const : undefined;

/**
 * ticket-spec-step US-001: the ticket columns a thread read needs. The project key is joined because the ticket's
 * human ref is `KEY-NUMBER` and the number is only unique inside its project.
 */
const ticketInclude = { ticket: { select: {
  id: true, number: true, title: true, status: true, deletedAt: true, project: { select: { key: true } },
} } } as const;

/** One thread's ticket row, exactly as `ticketInclude` reads it. */
type ThreadTicketRow = { id: string; number: number; title: string; status: string; deletedAt: Date | null; project: { key: string } };

/**
 * The include a query whose row reaches `mapThread` passes: the ticket columns and the worktrees always, plus whatever
 * else the read needs. Merging here is what keeps a write response from dropping the thread's ticket or its
 * worktrees, and it is why no read reaching `mapThread` may pass `ticketInclude` alone.
 */
const threadInclude = <T extends object>(extra?: T) => ({ ...THREAD_WITH_WORKTREES, ...extra, ...ticketInclude });

/** A close remains effective until acknowledged; rejected closes can be retried on that exact lease. */
const effectiveCloseWhere = (jobId: string, leaseEpoch: number) => ({
  jobId,
  type: FleetCommandType.THREAD_CLOSE,
  leaseEpoch,
  OR: [{ ackResult: null }, { ackedAt: null }, { ackResult: { not: 'rejected' } }],
});

/** The worktree columns the mock set digests read. */
type DigestedWorktree = { repoId: string; latestSpecUiImpact: string | null; removedAt?: Date | null };

@Injectable()
export class PrismaChatThreadRepository implements ChatThreadRepository {
  constructor(
    private readonly prisma: PrismaService<PrismaClient>,
    @Inject(FLEET_JOB_REPOSITORY) private readonly jobs: IFleetJobRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly activity: FleetActivityService,
    private readonly placement: PlacementService,
    private readonly notifier: RunnerNotifier,
    private readonly budgets: BudgetGate,
    @Inject(FLEET_CFG) private readonly config: ConfigType<typeof fleetConfig>,
    private readonly audit: AuditRecorder,
    private readonly threadEvents: ThreadEventBus,
    private readonly permissions: PermissionService,
    private readonly emitter?: EventEmitter2,
    private readonly undelivered?: ThreadUndeliveredHooks,
    private readonly created?: ThreadMessageCreatedHooks,
  ) {}

  private readonly logger = new Logger(PrismaChatThreadRepository.name);

  /**
   * A send stored `waiting` asks for the check that starts its turn. Never inside a transaction: deferred to the
   * outer commit when one is still open, else emitted directly. A listener failure is logged, never thrown.
   */
  private async requestWaitingCheck(threadId: string): Promise<void> {
    if (!this.emitter) return;
    const emit = async (): Promise<void> => {
      try {
        await this.emitter?.emitAsync(THREAD_WAITING_CHECK, { threadId } satisfies ThreadWaitingCheckEvent);
      } catch (error) {
        this.logger.error(`thread ${threadId} waiting check listener failed: ${error instanceof Error ? error.constructor.name : 'unknown'}`);
      }
    };
    if (this.txManager.afterCommit && this.txManager.isInTransaction()) {
      this.txManager.afterCommit(emit);
      return;
    }
    await emit();
  }

  /**
   * US-011: the app's one email/public-URL config, read through the global bridge like every other consumer of the
   * namespace (fleet repos, review settings, the MCP OAuth callback). A module-local `ConfigModule.forFeature`
   * registration would build a second copy of the namespace, so the PR body could read a different public URL from
   * the rest of the app.
   */
  @Inject(EMAIL_CFG)
  private readonly emailConfig!: Pick<IEmailConfig, 'webPublicUrl'>;

  /**
   * US-001 (#424): the misfit of the runner that got furthest, by placement's own thread rules. Every enabled
   * thread-capable runner is judged (online or not); a runner that fits answers null, so a thread is refused only
   * when no runner can host it.
   *
   * A `runnerId` narrows the judgement to that runner alone (any `enabled` value — a thread's own runner is judged
   * even when it is disabled, because every later turn is pinned to it), and `modesOnly` judges the mode rule alone
   * (thread-grow-in-place US-008: plus the `thread_worktrees` rule for a PROJECT thread, asked with the thread's own
   * kind, mode and worktree count), so a backend the runner no longer offers never refuses a mode change. #436: a
   * send also sets `enabledOnly`, so a disabled pinned runner is unserved; a `runnerId` naming no runner row is judged
   * against the fleet.
   *
   * #399: with no thread-capable runner enrolled, the fleet is not set up yet and there is nothing to judge against;
   * the thread is accepted and queues as before. Stored capabilities were validated by parseCapabilities at enroll/sync.
   *
   * thread-images US-007: `images` adds the image rule to the same judgement, so a turn whose images no candidate
   * runner can receive is refused before it writes anything.
   */
  async threadServeMisfit(need: ThreadServeNeed): Promise<ThreadCapabilityMisfit | null> {
    const select = { capabilities: true, enabled: true } as const;
    // #436: a pinned thread's turn is placed on its own runner alone; a runner that no longer exists pins nothing.
    const pinned = need.runnerId ? await this.prisma.client.runner.findMany({ where: { id: need.runnerId }, select }) : [];
    const runners = pinned.length > 0 ? pinned : await this.prisma.client.runner.findMany({
      where: { enabled: true, protocolVersion: { gte: THREAD_MIN_PROTOCOL_VERSION } }, select,
    });
    if (runners.length === 0) return null;
    let furthest: ThreadCapabilityMisfit | null = null;
    for (const runner of runners) {
      const capabilities = (runner.capabilities as unknown as RunnerCapabilities | null) ?? NO_CAPABILITIES;
      // A disabled pinned runner is the same cause as one that dropped the backend: nothing enabled offers it.
      if (need.enabledOnly && !runner.enabled && pinned.length > 0) return 'thread_backend';
      const misfit = need.modesOnly
        ? threadModeMisfit(need.mode, capabilities) ?? threadWorktreesMisfit(need.kind, need.mode, need.worktreeCount, capabilities)
        : threadCapabilityMisfit({
          backend: need.backend, kind: need.kind, mode: need.mode, enabled: true, action: 'SESSION',
          ...(need.images ? { images: true as const } : {}),
        }, capabilities);
      // One runner that can host the thread is enough.
      if (misfit === null) return null;
      if (furthest === null || THREAD_MISFIT_ORDER[misfit] > THREAD_MISFIT_ORDER[furthest]) furthest = misfit;
    }
    return furthest;
  }

  /**
   * pr-commands US-011 (PUBLISH-ENH-3): the detail's `publishPrSupported`. The stored capabilities are the ones
   * enrollment validated with `parseCapabilities`, so the flag is read as the runner declared it. A pinned runner
   * whose row is gone supports nothing; a thread with no runner answers `null`, because nothing is pinned to judge.
   */
  async publishPrSupported(thread: Pick<ChatThreadRecord, 'runnerId'>): Promise<boolean | null> {
    if (!thread.runnerId) return null;
    const runner = await this.prisma.client.runner.findUnique({ where: { id: thread.runnerId }, select: { capabilities: true } });
    return (runner?.capabilities as unknown as RunnerCapabilities | null)?.threadPublishPr === true;
  }

  /**
   * thread-grow-in-place US-002: a REPO thread's create claims its feature branch in the same transaction as the row.
   * The repository row is locked first, so two creates of the same feature serialize; the holder lookup then refuses
   * `threads.featureTaken` when another ACTIVE thread's worktree already holds that repository and feature. The
   * worktree is a nested create, so the create response already carries it. A PROJECT thread has no worktree, and a
   * WORKSPACE thread never has one.
   */
  async create(input: { mode?: ThreadMode; kind: ChatThreadKind; projectId: string; repoId: string | null; baseRef: string | null; feature: string | null; title: string; createdById: string; backend: ThreadBackend; skills: ThreadSkillSource[]; maxCostUsd: string; ticketId: string | null }): Promise<ChatThreadRecord> {
    const specPath = input.kind === 'PROJECT' || input.feature === null ? null : `.nax/features/${input.feature}/spec.md`;
    const row = await this.audit.audited(
      async () => {
        const worktree = input.kind === 'REPO' && input.repoId !== null && input.feature !== null && input.baseRef !== null && specPath !== null
          ? { repoId: input.repoId, feature: input.feature, baseRef: input.baseRef, specPath }
          : null;
        if (worktree) {
          await this.lockRepo(worktree.repoId);
          if (await this.findActiveWorktreeHolder(worktree.repoId, worktree.feature, null) !== null) {
            throw new ConflictAppException({ feature: worktree.feature }, 'threads.featureTaken');
          }
        }
        return this.prisma.client.chatThread.create({ data: {
        kind: input.kind,
        mode: input.mode ?? 'read',
        projectId: input.projectId,
        repoId: input.repoId,
        baseRef: input.baseRef,
        feature: input.feature,
        title: input.title,
        createdById: input.createdById,
        // Permissions P1 US-001: the creator's type comes from the action context, so an agent's request (whose context
        // the global interceptor set) creates an AGENT thread; anything else is a user's.
        createdByType: actorTypeFor(input.createdById),
        // ticket-spec-step US-001: the ticket resolved before this write, or null for a thread created without one.
        ticketId: input.ticketId,
        backend: input.backend as Prisma.InputJsonValue,
        skills: input.skills as unknown as Prisma.InputJsonValue,
        // 1a-R4: a REPO thread's spec lives at .nax/features/<feature>/spec.md; a PROJECT thread has no repo, no
        // feature and no spec.
        specPath,
        maxCostUsd: input.maxCostUsd,
        // thread-grow-in-place US-002: the REPO thread's one worktree, created with the thread so the response carries
        // it and a refused create writes neither row.
        ...(worktree ? { worktrees: { create: worktree } } : {}),
        }, include: threadInclude() });
      },
      (created) => ({
        key: threadAuditKey('create', input.kind === 'WORKSPACE'),
        resourceType: 'thread',
        resourceId: created.id,
        projectId: created.projectId,
        summary: `created ${input.kind}`,
      }),
    );
    // A new thread's worktree has no published spec, so there is no draft to look up.
    return this.mapThread(row, null, { mockSets: null, uiImpacts: new Map() });
  }

  /**
   * thread-grow-in-place US-002: the thread's worktrees on their own, oldest first with their repositories — the same
   * rows `THREAD_WITH_WORKTREES` loads for every thread read.
   */
  async listWorktrees(threadId: string): Promise<ThreadWorktreeRecord[]> {
    const rows = await this.prisma.client.threadWorktree.findMany({
      where: { threadId }, ...THREAD_WITH_WORKTREES.worktrees,
    });
    return rows.map((row) => mapThreadWorktree(row, null));
  }

  /**
   * thread-grow-in-place US-009: the thread's kind and status for the runner's open-worktree route — the two fields
   * `thread_not_project` reads. A kind the column does not know reads as REPO, as `findThreadTokenScope` maps it, so
   * a legacy row can never open a worktree.
   *
   * branch fix B1: with `lock`, the row is taken `FOR UPDATE` first (inside the transaction that locked the job
   * row first), so an archive that committed while the caller waited is read, and one that arrives later waits for
   * the caller's commit.
   */
  async threadGate(threadId: string, options: { lock?: boolean } = {}): Promise<{ kind: ChatThreadKind; status: string } | null> {
    if (options.lock === true) {
      await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
    }
    const row = await this.prisma.client.chatThread.findUnique({
      where: { id: threadId }, select: { kind: true, status: true },
    });
    if (!row) return null;
    return { kind: mapThreadKind(row.kind), status: row.status };
  }

  /**
   * thread-grow-in-place US-002: the repository row lock every feature claim takes before it looks for a holder. It
   * must run inside a transaction to mean anything, and every caller (`create`, US-009's open route) is one.
   */
  async lockRepo(repoId: string): Promise<void> {
    await this.prisma.client.$queryRaw`SELECT "id" FROM "FleetRepo" WHERE "id" = ${repoId} FOR UPDATE`;
  }

  /**
   * thread-grow-in-place US-002: the ACTIVE thread whose worktree already holds this repository and feature. The
   * `(repoId, feature)` index serves the lookup, and `exceptThreadId` leaves the opener's own row out so a retried
   * open is idempotent. A PROJECT thread's row counts: it is the one an open or a REPO create may collide with.
   * worktree-cleanup US-004: a removed row (`removedAt` set) no longer holds the feature.
   */
  async findActiveWorktreeHolder(repoId: string, feature: string, exceptThreadId: string | null): Promise<string | null> {
    const row = await this.prisma.client.threadWorktree.findFirst({
      where: {
        repoId, feature, removedAt: null, thread: { status: 'ACTIVE' },
        ...(exceptThreadId === null ? {} : { threadId: { not: exceptThreadId } }),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { threadId: true },
    });
    return row?.threadId ?? null;
  }

  /** thread-grow-in-place US-002: one new worktree row — US-009's open route adds a PROJECT thread's later ones. */
  async insertWorktree(input: { threadId: string; repoId: string; feature: string; baseRef: string; specPath: string } & Partial<RemovedWorktreeMockFacts>): Promise<ThreadWorktreeRecord> {
    const row = await this.prisma.client.threadWorktree.create({
      data: input, include: THREAD_WITH_WORKTREES.worktrees.include,
    });
    return mapThreadWorktree(row, null);
  }

  /**
   * mock-publish: the digest of each live worktree's mock set, by thread and then repository, from one query for all
   * the threads. Only a thread with a live worktree has somewhere to publish to, so the others are not asked and are
   * absent from the answer.
   */
  private async mockSetDigests(
    rows: ReadonlyArray<{ id: string; worktrees?: ReadonlyArray<DigestedWorktree> }>,
  ): Promise<ReadonlyMap<string, ReadonlyMap<string, string>>> {
    const threads = rows
      .map(({ id, worktrees }) => ({
        id,
        // Every worktree, removed ones included: the target rule reads what a removed one declared.
        all: (worktrees ?? []).map(({ repoId, latestSpecUiImpact, removedAt }) => ({ repoId, latestSpecUiImpact, removedAt: removedAt ?? null })),
        live: (worktrees ?? []).filter((worktree) => !worktree.removedAt),
      }))
      .filter((thread) => thread.live.length > 0);
    if (threads.length === 0) return new Map();
    const approved = await readApprovedMocks(this.prisma.client, threads.map((thread) => thread.id));
    return new Map(threads.map(({ id, all, live }) => {
      const mocks = approved.filter((mock) => mock.threadId === id);
      return [id, new Map(live.map((worktree) => [worktree.repoId, mockSetOf(mocksForWorktree(mocks, worktree, all)).sha256]))];
    }));
  }

  /**
   * mock-flow-checks: the UI impact of the published draft of each worktree whose newest draft is another one, by
   * worktree id, from one query for all of them; no query when no worktree needs it.
   */
  private async publishedUiImpacts(
    rows: ReadonlyArray<{ worktrees?: ThreadWorktreeRow[] }>,
  ): Promise<ReadonlyMap<string, SpecUiImpact | null>> {
    const wanted = rows
      .flatMap((row) => row.worktrees ?? [])
      .filter(needsPublishedSpecLookup)
      .flatMap(({ id, publishedSpecSha256 }) => publishedSpecSha256 === null ? [] : [{ worktreeId: id, sha256: publishedSpecSha256 }]);
    if (wanted.length === 0) return new Map();
    const versions = await this.prisma.client.threadSpecVersion.findMany({
      where: { OR: wanted }, select: { worktreeId: true, uiImpact: true }, orderBy: { version: 'asc' },
    });
    // Ascending, so the newest draft with the published text is the one that stays.
    return new Map(versions.map((version) => [version.worktreeId, toSpecUiImpact(version.uiImpact)]));
  }

  async publishedSpecContent(threadId: string, repoId: string): Promise<string | null> {
    // A join, because the hash to match is a column of the worktree. The newest draft with the published text wins.
    const rows = await this.prisma.client.$queryRaw<Array<{ content: string }>>`
      SELECT v."content" FROM "ThreadWorktree" w
      JOIN "ThreadSpecVersion" v ON v."worktreeId" = w."id" AND v."sha256" = w."publishedSpecSha256"
      WHERE w."threadId" = ${threadId} AND w."repoId" = ${repoId}
      ORDER BY v."version" DESC LIMIT 1`;
    return rows[0]?.content ?? null;
  }

  async committedMockSlugs(threadId: string, repoId: string): Promise<string[]> {
    // Every worktree, removed ones included: the target rule reads what a removed one declared.
    const worktrees = await this.prisma.client.threadWorktree.findMany({
      where: { threadId },
      select: { repoId: true, latestSpecUiImpact: true, publishedMockSetSha256: true, removedAt: true },
    });
    const worktree = worktrees.find((row) => row.repoId === repoId && row.removedAt === null);
    if (!worktree || !mockCommitted(worktree)) return [];
    const set = mockSetOf(mocksForWorktree(await readApprovedMocks(this.prisma.client, [threadId]), worktree, worktrees));
    // The committed files are those of the published set; once it has changed, their names are not known here.
    return set.sha256 === worktree.publishedMockSetSha256 ? set.mocks.map((mock) => mock.slug) : [];
  }

  /**
   * mock-publish: whether a publish of the live worktree of `repoId` has mocks to carry: its set is ahead of it, or the
   * current set was skipped for a reason another publish can clear.
   */
  private async worktreeHasMocksToPublish(thread: { id: string; worktrees?: ThreadWorktreeRow[] }, repoId: string): Promise<boolean> {
    const current = (await this.mockSetDigests([thread])).get(thread.id)?.get(repoId) ?? null;
    return (thread.worktrees ?? []).filter((row) => row.repoId === repoId).some((row) => {
      // `mockSkipReason` is answered only while the skipped set is still the current one and not already published.
      const { mocksAhead, mockSkipReason } = mapThreadWorktree(row, current);
      return mocksAhead || isRetryableMockSkip(mockSkipReason);
    });
  }

  /** mock-publish: what a publish into a live session does about the mocks of its worktree of `repoId`. */
  private async publishMockPlan(thread: { id: string; worktrees?: ThreadWorktreeRow[] }, repoId: string, supported: boolean): Promise<PublishMockPlan | null> {
    const worktrees = (thread.worktrees ?? []).map((worktree) => ({ ...worktree, removedAt: worktree.removedAt ?? null }));
    const row = worktrees.find((worktree) => worktree.repoId === repoId && worktree.removedAt === null);
    const approved = mocksForWorktree(await readApprovedMocks(this.prisma.client, [thread.id]), { repoId }, worktrees);
    return planPublishMocks({ approved, publishedMockSetSha256: row?.publishedMockSetSha256 ?? null, supported });
  }

  /** `mapThread` for a read a person sees: its worktrees also say how they stand against the thread's mocks. */
  private async mapThreadWithMocks(
    row: Parameters<PrismaChatThreadRepository['mapThread']>[0],
    activeJob: Parameters<PrismaChatThreadRepository['mapThread']>[1],
    mockRefs = false,
  ): Promise<ChatThreadRecord> {
    const digests = await this.mockSetDigests([row]);
    const uiImpacts = await this.publishedUiImpacts([row]);
    const unnamedMocks = mockRefs ? await this.unnamedMocks(row) : undefined;
    return this.mapThread(row, activeJob, { mockSets: digests.get(row.id) ?? null, uiImpacts, unnamedMocks });
  }

  /**
   * #765: by worktree id, the committed mock paths its published spec does not name. Only a `get` that asks with
   * `mockRefs` runs this (the thread detail read), and only for a live worktree with a published spec and a committed
   * mock; every other read of a thread adds no query.
   */
  private async unnamedMocks(
    row: { id: string; worktrees?: ThreadWorktreeRow[] },
  ): Promise<ReadonlyMap<string, string[]>> {
    const wanted = (row.worktrees ?? []).filter((worktree) => !worktree.removedAt && worktree.specPublished && mockCommitted(worktree));
    const unnamed = new Map<string, string[]>();
    for (const worktree of wanted) {
      const slugs = await this.committedMockSlugs(row.id, worktree.repoId);
      const spec = slugs.length === 0 ? null : await this.publishedSpecContent(row.id, worktree.repoId);
      unnamed.set(worktree.id, unnamedMockPaths(spec, worktree.feature, slugs));
    }
    return unnamed;
  }

  /**
   * worktree-cleanup US-004: deletes a removed worktree row so the repository can be opened fresh; its spec versions
   * cascade with it. The `removedAt` guard keeps the statement from touching a live row, and a row already deleted
   * by another path matches nothing.
   */
  async deleteWorktree(id: string): Promise<RemovedWorktreeMockFacts | null> {
    const where = { id, removedAt: { not: null } };
    const kept = await this.prisma.client.threadWorktree.findFirst({ where, select: { latestSpecUiImpact: true, publishedMockSetSha256: true } });
    await this.prisma.client.threadWorktree.deleteMany({ where });
    return kept;
  }

  /**
   * worktree-cleanup US-002: the worktrees whose PR the fleet PR-state refresher reads next. `prState` is `notIn` only
   * alongside an explicit `OR prState IS NULL`, because a first read starts from a null state; the removal check keeps
   * a checkout the runner reported gone out of every pass.
   *
   * Branch fix B3: least recently *attempted* first, not least recently updated. The refresher records every attempt
   * (`setWorktreePrState` / `touchWorktreePrRefresh`), changed or not, so a prefix of stable open PRs rotates behind
   * the rest instead of filling every batch of `limit` rows forever and starving a merged PR after them. Rows never
   * attempted sort before rows attempted long ago; `updatedAt` then `id` keep the order deterministic.
   */
  async findRefreshableWorktreePrs(limit: number): Promise<RefreshableWorktreePr[]> {
    const rows = await this.prisma.client.threadWorktree.findMany({
      where: {
        prNumber: { not: null },
        removedAt: null,
        OR: [{ prState: null }, { prState: { notIn: ['merged', 'closed'] } }],
      },
      select: {
        id: true, prNumber: true, prState: true, prHeadSha: true,
        repo: { select: {
          id: true, projectId: true, provider: true, owner: true, name: true, githubInstallationId: true, host: true,
        } },
      },
      orderBy: [{ prRefreshedAt: { sort: 'asc', nulls: 'first' } }, { updatedAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
    return rows.flatMap(({ repo, prNumber, ...rest }) => prNumber === null
      ? []
      : [{ ...rest, prNumber, repo: { ...repo, provider: repo.provider as 'github' | 'gitlab' } }]);
  }

  /**
   * worktree-cleanup US-002: stores the PR state and head the refresher read, and the attempt that read made (branch
   * fix B3), in one write. The write is derived refresh state, so it is bookkeeping (`fleet.worktree-pr-refresh`), like
   * the VCS extractor's link refresh.
   *
   * Branch fix B1: the statement names the `prNumber` the read was for and requires the row to be still held
   * (`removedAt` null), so a delayed read never overwrites the state of a PR a concurrent publish already put on the
   * row — the publish resets `prState`/`prHeadSha` and changes `prNumber`, and this write then matches nothing.
   * Answers whether the row was written (false means a concurrent publish or a removal got there first).
   */
  async setWorktreePrState(id: string, prNumber: number, prState: string, prHeadSha: string | null): Promise<boolean> {
    const { count } = await bookkeeping('fleet.worktree-pr-refresh', () => this.prisma.client.threadWorktree.updateMany({
      where: { id, prNumber, removedAt: null },
      data: { prState, prHeadSha, prRefreshedAt: new Date() },
    }));
    return count > 0;
  }

  /**
   * Branch fix B3: records that the refresher attempted a worktree's PR without learning its state — the forge read
   * that threw, or a repository whose reader could not be built. Without this a row whose read always fails would sit
   * at the head of every batch forever; it is bookkeeping of the same kind as the state write.
   */
  async touchWorktreePrRefresh(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await bookkeeping('fleet.worktree-pr-refresh', () => this.prisma.client.threadWorktree.updateMany({
      where: { id: { in: [...ids] }, removedAt: null }, data: { prRefreshedAt: new Date() },
    }));
  }

  async slotHolders(scope: ThreadScope, runnerIds: string[]) {
    const rows = await this.prisma.client.fleetThreadTurn.findMany({
      where: {
        action: 'SESSION', thread: scopeWhere(scope),
        job: { state: 'RUNNING', runnerId: { in: runnerIds } },
      },
      select: { jobId: true, thread: { select: {
        id: true, title: true, createdById: true,
        messages: { where: { role: 'assistant', status: 'streaming' }, orderBy: { seq: 'desc' },
          take: 1, select: { turnId: true, jobId: true } },
      } }, job: { select: { runnerId: true } } },
      orderBy: { thread: { lastActivityAt: 'asc' } },
      take: 16 * runnerIds.length,
    });
    return rows.flatMap(({ jobId, thread, job }) => {
      const [active] = thread.messages;
      const turnId = active?.jobId === jobId ? active.turnId ?? undefined : undefined;
      return job.runnerId ? [{ id: thread.id, title: thread.title, createdById: thread.createdById, jobId, runnerId: job.runnerId, turnId }] : [];
    });
  }

  async slotSessionCounts(runnerIds: string[]): Promise<Map<string, number>> {
    if (runnerIds.length === 0) return new Map();
    const rows = await this.prisma.client.fleetJob.groupBy({
      by: ['runnerId'],
      where: { state: 'RUNNING', runnerId: { in: runnerIds }, threadTurn: { is: { action: 'SESSION' } } },
      _count: { _all: true },
    });
    return new Map(rows.flatMap((row) => row.runnerId ? [[row.runnerId, row._count._all] as const] : []));
  }

  async list(scope: ThreadScope | ThreadHistoryScope, status: ThreadListStatus | undefined, skip: number, take: number, filter?: ThreadListFilter): Promise<ChatThreadRecord[]> {
    const statusWhere = status === 'ACTIVE'
      ? { status: 'ACTIVE', OR: [{ session: { equals: Prisma.DbNull } }, { session: { path: ['state'], equals: 'live' } }] }
      : status === 'CLOSED'
        ? { status: 'ACTIVE', OR: [{ session: { path: ['state'], equals: 'closed' } }, { session: { path: ['state'], equals: 'failed' } }] }
        : status === 'ARCHIVED' ? { status: 'ARCHIVED' } : {};
    // Prisma's contains uses SQL LIKE semantics; escape LIKE metacharacters so user input stays literal.
    const queryText = filter?.q?.replace(/[\\%_]/g, '\\$&');
    // ticket-spec-step US-002: `?ticket=KEY-N` matches the ticket the thread is linked to — never a soft-deleted one,
    // and its own project's key, so a ref of another project's key matches nothing here.
    const ticketRef = filter?.ticketRef === undefined ? null : parseThreadTicketRef(filter.ticketRef);
    if (filter?.ticketRef !== undefined && ticketRef === null) throw new ValidationAppException({ reason: 'ticket' }, 'threads.input');
    const where: Prisma.ChatThreadWhereInput = {
      ...(scope.kind === 'history' ? {} : scopeWhere(scope)), ...statusWhere,
      ...(filter?.createdBy ? { createdById: filter.createdBy.id, createdByType: filter.createdBy.type } : {}),
      ...(ticketRef ? { ticket: { number: ticketRef.number, deletedAt: null, project: { key: ticketRef.key } } } : {}),
      ...(queryText && scope.kind !== 'history' ? { AND: [{ OR: [
        { title: { contains: queryText, mode: 'insensitive' } },
        { feature: { contains: queryText, mode: 'insensitive' } },
      ] }] } : {}),
    };
    const history = scope.kind === 'history';
    if (history) {
      // Keep status, text and audience disjunctions independent. Identity is required on both sides.
      where.createdById = scope.userId;
      where.createdByType = scope.actorType;
      where.AND = [{ OR: [
        ...(scope.personal ? [{ kind: 'WORKSPACE' }] : []),
        { kind: { in: ['PROJECT', 'REPO'] }, project: { deletedAt: null },
          ...(scope.projectIds === 'all' ? {} : { projectId: { in: scope.projectIds } }) },
      ] }];
      if (queryText) where.title = { contains: queryText, mode: 'insensitive' };
    }
    const project = history ? { project: { select: { slug: true, name: true } } } : homeProjectInclude(scope);
    const rows = await this.prisma.client.chatThread.findMany({ where, include: threadInclude(project), skip, take, orderBy: [{ lastActivityAt: 'desc' }, { id: 'desc' }] });
    const jobs = rows.length ? await this.prisma.client.fleetJob.findMany({ where: { threadId: { in: rows.map((row) => row.id) }, command: 'THREAD', state: { notIn: TERMINAL_JOB_STATES } }, orderBy: [{ queuedAt: 'desc' }, { id: 'desc' }], select: { id: true, state: true, threadId: true, requestedById: true, requestedByType: true } }) : [];
    const active = new Map<string, (typeof jobs)[number]>();
    for (const job of jobs) if (job.threadId && !active.has(job.threadId)) active.set(job.threadId, job);
    const names = await readPrincipalNames(this.prisma.client, rows.map((row) => row.createdById));
    const mockSets = await this.mockSetDigests(rows);
    const uiImpacts = await this.publishedUiImpacts(rows);
    return rows.map((row) => ({ ...this.mapThread(row, active.get(row.id) ?? null, { omitMcpCatalog: true, mockSets: mockSets.get(row.id) ?? null, uiImpacts }), createdByName: names.get(row.createdById) ?? null }));
  }

  async get(scope: ThreadScope, id: string, options: { mockRefs?: boolean } = {}): Promise<ChatThreadRecord | null> {
    const row = await this.prisma.client.chatThread.findFirst({ where: { id, ...scopeWhere(scope) }, include: threadInclude(homeProjectInclude(scope)) });
    if (!row) return null;
    const job = await this.prisma.client.fleetJob.findFirst({ where: { threadId: id, command: 'THREAD', state: { notIn: TERMINAL_JOB_STATES } }, orderBy: [{ queuedAt: 'desc' }, { id: 'desc' }], select: { id: true, state: true, requestedById: true, requestedByType: true } });
    return this.mapThreadWithMocks(row, job, options.mockRefs === true);
  }

  async handoff(threadId: string, repoId: string) {
    const [plan, run] = await Promise.all([
      this.prisma.client.fleetJob.findFirst({ where: { threadId, repoId, command: 'PLAN' }, orderBy: [{ queuedAt: 'desc' }, { id: 'desc' }], select: { id: true, state: true, stateReason: true } }),
      this.prisma.client.fleetJob.findFirst({ where: { threadId, repoId, command: 'RUN' }, orderBy: [{ queuedAt: 'desc' }, { id: 'desc' }], select: { id: true, state: true, stateReason: true } }),
    ]);
    return {
      plan: plan ? { jobId: plan.id, state: plan.state, stateReason: plan.stateReason } : null,
      run: run ? { jobId: run.id, state: run.state, stateReason: run.stateReason } : null,
    };
  }

  /**
   * branch fix M1: the latest PLAN and RUN of every addressed worktree in one read — thread detail draws one
   * handoff per worktree and the allowed worktree count is unbounded, so a read per row is an unbounded number of
   * database calls. `DISTINCT ON ("repoId", "command")` keeps the newest `(queuedAt, id)` of each command per
   * repository, so the answer is at most two rows per addressed repository, and the result always names every
   * repoId asked for.
   */
  async handoffs(threadId: string, repoIds: readonly string[]): Promise<Map<string, ChatThreadHandoff>> {
    const result = new Map<string, ChatThreadHandoff>(repoIds.map((repoId) => [repoId, { plan: null, run: null }]));
    if (repoIds.length === 0) return result;
    const rows = await this.prisma.client.$queryRaw<Array<{ id: string; repoId: string; command: string; state: string; stateReason: string | null }>>`
      SELECT DISTINCT ON ("repoId", "command") "id", "repoId", "command", "state", "stateReason"
      FROM "FleetJob"
      WHERE "threadId" = ${threadId} AND "repoId" IN (${Prisma.join([...repoIds])}) AND "command" IN ('PLAN', 'RUN')
      ORDER BY "repoId", "command", "queuedAt" DESC, "id" DESC`;
    for (const row of rows) {
      const current = result.get(row.repoId);
      if (current === undefined) continue;
      const job: ThreadHandoffJob = { jobId: row.id, state: row.state, stateReason: row.stateReason };
      result.set(row.repoId, row.command === 'PLAN' ? { ...current, plan: job } : { ...current, run: job });
    }
    return result;
  }

  /**
   * S5b 2a-D12: the thread's open actions for its detail. Newest decisions are already gone from the list, so the
   * reader sees exactly what can still be decided, oldest first; the cap is the same one propose enforces, so the
   * list can never grow past what one thread may hold. The slug comes from each action's own `projectId` — a
   * WORKSPACE thread's action that acts in another project answers that project's slug, not the thread's home.
   * The scope fence is part of the query (M1): a thread outside `scope` matches no row, so a caller that never ran
   * `get` first still cannot read a preview it may not see.
   */
  async pendingActions(scope: ThreadScope, threadId: string): Promise<ChatThreadPendingAction[]> {
    const rows = await this.prisma.client.assistantActionRequest.findMany({
      where: { threadId, request: { status: 'pending' }, thread: scopeWhere(scope) },
      orderBy: [{ createdAt: 'asc' }, { requestId: 'asc' }],
      take: MAX_PENDING_ACTIONS,
      select: {
        requestId: true, tool: true, preview: true, createdAt: true,
        request: { select: { id: true, projectId: true, expiresAt: true } },
      },
    });
    if (rows.length === 0) return [];
    const projectIds = [...new Set(rows.flatMap((row) => row.request.projectId ? [row.request.projectId] : []))];
    const projects = projectIds.length === 0 ? [] : await this.prisma.client.project.findMany({
      where: { id: { in: projectIds } }, select: { id: true, slug: true },
    });
    const slugs = new Map(projects.map((project) => [project.id, project.slug]));
    return rows.map((row) => ({
      id: row.request.id, approvalId: row.request.id, tool: row.tool, preview: row.preview,
      projectSlug: row.request.projectId ? slugs.get(row.request.projectId) ?? '' : '',
      expiresAt: row.request.expiresAt, createdAt: row.createdAt,
    }));
  }

  async sendRefusalOf(projectId: string, thread: ChatThreadRecord): Promise<ThreadSendRefusal | null> {
    const job = await this.prisma.client.fleetJob.findFirst({
      where: { threadId: thread.id, command: 'THREAD', state: { notIn: TERMINAL_JOB_STATES } },
      orderBy: [{ queuedAt: 'desc' }, { id: 'desc' }],
      select: { id: true, state: true, leaseEpoch: true },
    });
    const result = await this.sendRefusalFor({
      id: thread.id, kind: thread.kind, status: thread.status, runnerId: thread.runnerId, repoId: thread.repoId, projectId,
      costUsd: new Prisma.Decimal(thread.costUsd), maxCostUsd: new Prisma.Decimal(thread.maxCostUsd),
      estimatedCostUsd: thread.estimatedCostUsd ? new Prisma.Decimal(thread.estimatedCostUsd) : null,
    }, job);
    // thread-steer US-002: a send is no longer refused while a turn runs (it steers or waits), so `turnRunning` is
    // reported as null here. A thread at the queued-input cap answers `inputQueueFull`, which no send path returns.
    if (result.refusal !== null && result.refusal !== 'turnRunning') return result.refusal;
    const queued = await this.prisma.client.chatMessage.count({
      where: { threadId: thread.id, status: { in: [...THREAD_QUEUED_INPUT_STATUSES] } },
    });
    return queued >= THREAD_QUEUED_INPUT_LIMIT ? 'inputQueueFull' : null;
  }

  async messages(threadId: string, afterSeq: number, limit: number): Promise<ChatMessageRecord[]> {
    const rows = await this.prisma.client.chatMessage.findMany({ where: { threadId, seq: { gt: afterSeq } }, orderBy: { seq: 'asc' }, take: limit, include: { images: MESSAGE_IMAGES_INCLUDE } });
    return rows.map((row) => this.mapMessage(row));
  }

  async archivedThreadIds(runnerId: string): Promise<string[]> {
    const rows = await this.prisma.client.chatThread.findMany({ where: { runnerId, status: 'ARCHIVED' }, orderBy: [{ archivedAt: 'desc' }, { id: 'desc' }], take: THREAD_LIMITS.maxArchivedThreadIds, select: { id: true } });
    return rows.map((row) => row.id);
  }

  /**
   * worktree-cleanup US-003 (see `chat-thread.domain.ts`). The live-flow exclusion is part of the query, so the page
   * limit counts eligible rows only: a worktree held back by a live flow can never be reported for removal, so a
   * page of them must not fill the window and starve the eligible worktrees that sort after them on every sync.
   *
   * Branch fix B4: the window also rotates. A row the runner could not clean up — a dirty worktree, an active thread,
   * a key it held at the time — stays eligible forever, so ordering by id alone let such a prefix fill all
   * `MAX_DONE_WORKTREES` slots on every sync and hide every worktree behind it. Rows therefore sort least recently
   * offered first, and a full page is stamped with `doneOfferedAt` so the next sync moves past it. A page that is not
   * full listed every eligible row, so nothing needs rotating and nothing is written. The stamp is housekeeping
   * (`runner.worktree-done-offer`); a failed stamp only delays rotation, and is answered as a warning.
   *
   * The runner keeps every page it is answered with until its prune pass has evaluated it (daemon review fix B4), so
   * the pages served between two daily passes are not lost: this rotation only has to keep cycling, never to pace the
   * runner, and a runner that sees fewer syncs a day advances a page a sync, not a page a pass.
   * A `candidate` check uses the same eligibility query, restricted to that feature/head identity, with no rotation.
   */
  async doneWorktreesFor(runnerId: string, candidate?: DoneWorktree): Promise<DoneWorktree[]> {
    const rows = await this.prisma.client.$queryRaw<Array<{ id: string; threadId: string; repoId: string; feature: string; prHeadSha: string | null }>>`
      SELECT w."id" AS "id", w."threadId" AS "threadId", w."repoId" AS "repoId",
             w."feature" AS "feature", w."prHeadSha" AS "prHeadSha"
        FROM "ThreadWorktree" w
        JOIN "ChatThread" t ON t."id" = w."threadId"
       WHERE w."removedAt" IS NULL
         AND w."prState" IN (${Prisma.join(DONE_PR_STATES)})
         AND t."kind" = 'PROJECT'
         AND t."status" = 'ACTIVE'
         AND t."runnerId" = ${runnerId}
         AND NOT EXISTS (
           SELECT 1 FROM "FleetFlow" f
            WHERE f."threadId" = w."threadId"
              AND f."repoId" = w."repoId"
              AND f."state" IN (${Prisma.join([...LIVE_FLOW_STATES])})
         )
         ${candidate ? Prisma.sql`AND w."threadId" = ${candidate.threadId} AND w."repoId" = ${candidate.repoId}
           AND w."feature" = ${candidate.feature} AND w."prHeadSha" IS NOT DISTINCT FROM ${candidate.headSha ?? null}` : Prisma.empty}
       ORDER BY w."doneOfferedAt" ASC NULLS FIRST, w."threadId" ASC, w."repoId" ASC
       LIMIT ${candidate ? 1 : MAX_DONE_WORKTREES}`;
    if (!candidate && rows.length === MAX_DONE_WORKTREES) {
      try {
        const offered = new Date();
        await bookkeeping('runner.worktree-done-offer', () => this.prisma.client.threadWorktree.updateMany({
          where: { id: { in: rows.map((row) => row.id) } }, data: { doneOfferedAt: offered },
        }));
      } catch (error) {
        this.logger.warn(`done worktrees of runner ${runnerId} were not rotated: ${error instanceof Error ? error.name : 'unknown'}`);
      }
    }
    return rows.map((row) => ({
      threadId: row.threadId,
      repoId: row.repoId,
      feature: row.feature,
      ...(row.prHeadSha !== null ? { headSha: row.prHeadSha } : {}),
    }));
  }

  /**
   * worktree-cleanup US-003 (see `chat-thread.domain.ts`). Each entry is one conditional `updateMany`: a thread pinned
   * to another runner, an already removed row and a `pr_done` entry whose row is not merged or closed match no row
   * and change nothing. The sync's report is bookkeeping like its heartbeat, not an audited decision.
   */
  async markWorktreesRemoved(runnerId: string, entries: readonly RemovedWorktree[]): Promise<void> {
    if (entries.length === 0) return;
    const now = new Date();
    await bookkeeping('runner.housekeeping', async () => {
      for (const entry of entries) {
        await this.prisma.client.threadWorktree.updateMany({
          where: {
            threadId: entry.threadId,
            repoId: entry.repoId,
            removedAt: null,
            thread: { runnerId },
            ...(entry.reason === 'pr_done' ? { prState: { in: DONE_PR_STATES } } : {}),
          },
          data: { removedAt: now, removedReason: entry.reason, writtenPaths: [] },
        });
      }
    });
  }

  async lockForFlow(projectId: string, threadId: string): Promise<ChatThreadRecord | null> {
    await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
    // #760: a workspace thread never starts a flow, so even its creator is answered as for an unknown id.
    const row = await this.prisma.client.chatThread.findFirst({ where: { id: threadId, projectId, kind: { not: 'WORKSPACE' } }, include: threadInclude() });
    return row ? this.mapThread(row, null, { mockSets: null, uiImpacts: await this.publishedUiImpacts([row]) }) : null;
  }

  async setPreApproval(projectId: string, threadId: string, preApproval: ThreadPreApproval): Promise<ChatThreadRecord> {
    return this.txManager.run(async () => {
      await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
      const before = await this.prisma.client.chatThread.findFirst({ where: { id: threadId, projectId, kind: { not: 'WORKSPACE' } } });
      if (!before) throw new NotFoundAppException({}, 'threads.notFound');
      if (before.status === 'ARCHIVED') throw new ConflictAppException({}, 'threads.archived');
      const row = await this.prisma.client.chatThread.update({ where: { id: threadId }, data: { preApproval: preApproval as unknown as Prisma.InputJsonValue }, include: threadInclude() });
      await this.audit.record({ key: 'fleet.thread.preapprove', resourceType: 'thread', resourceId: row.id, projectId, summary: 'pre-approval set' });
      return this.mapThread(row, null, { mockSets: null, uiImpacts: await this.publishedUiImpacts([row]) });
    });
  }

  async clearPreApproval(projectId: string, threadId: string): Promise<boolean> {
    return this.txManager.run(async () => {
      await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
      const before = await this.prisma.client.chatThread.findFirst({ where: { id: threadId, projectId, kind: { not: 'WORKSPACE' } } });
      if (!before) throw new NotFoundAppException({}, 'threads.notFound');
      if (before.preApproval === null) return false;
      const row = await this.prisma.client.chatThread.update({ where: { id: threadId }, data: { preApproval: Prisma.DbNull } });
      await this.audit.record({ key: 'fleet.thread.preapprove', resourceType: 'thread', resourceId: row.id, projectId, summary: 'pre-approval cleared' });
      return true;
    });
  }

  async consumePreApproval(threadId: string): Promise<void> {
    await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
    const row = await this.prisma.client.chatThread.findUnique({ where: { id: threadId }, select: { preApproval: true } });
    if (row && row.preApproval !== null) await this.prisma.client.chatThread.update({ where: { id: threadId }, data: { preApproval: Prisma.DbNull } });
  }

  async updateCap(scope: ThreadScope, threadId: string, userId: string, maxCostUsd: string, canOperate = false): Promise<ChatThreadRecord> {
    const updated = await this.txManager.run(async () => {
      const before = await this.prisma.client.chatThread.findFirst({ where: { id: threadId, ...scopeWhere(scope) } });
      if (!before) throw new NotFoundAppException({}, 'threads.notFound');
      if (!canOperate && before.createdById !== userId) throw new ForbiddenAppException({}, 'permissions');
      const job = await this.currentThreadJob(threadId);
      if (job) await this.jobs.lockById(job.id);
      await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
      const thread = await this.prisma.client.chatThread.findFirst({ where: { id: threadId, ...scopeWhere(scope) } });
      if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
      if (!canOperate && thread.createdById !== userId) throw new ForbiddenAppException({}, 'permissions');
      const row = await this.prisma.client.chatThread.update({ where: { id: threadId }, data: { maxCostUsd }, include: threadInclude() });
      await this.audit.record({ key: threadAuditKey('cap', scope.kind === 'workspace'), resourceType: 'thread', resourceId: row.id, projectId: row.projectId, summary: 'fields: maxCostUsd' });
      return this.mapThreadWithMocks(row, job);
    });
    return updated;
  }

  /** Mode, transcript note, audit and idle-session close are one write, with the same lock order as send. */
  async changeMode(projectId: string, threadId: string, actor: { id: string; type: 'USER' | 'AGENT' }, mode: ThreadMode, canOperate: boolean): Promise<ChatThreadRecord> {
    let notification: { messageId: string; runnerId: string | null } | null = null;
    const result = await this.txManager.run(async () => {
      const where = { id: threadId, ...scopeWhere({ kind: 'project', projectId }) };
      const before = await this.prisma.client.chatThread.findFirst({ where });
      if (!before) throw new NotFoundAppException({}, 'threads.notFound');
      const assertOwner = (thread: typeof before) => {
        if (!canOperate && (thread.createdById !== actor.id || thread.createdByType !== actor.type)) {
          throw new ForbiddenAppException({}, 'permissions');
        }
      };
      assertOwner(before);
      const current = await this.activeThreadJob(threadId);
      if (current) await this.jobs.lockById(current.id);
      await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
      const thread = await this.prisma.client.chatThread.findFirst({ where, include: threadInclude() });
      if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
      assertOwner(thread);
      if (mapThreadKind(thread.kind) === 'WORKSPACE' && mode !== 'read') throw new ValidationAppException({ reason: 'mode' }, 'threads.input');
      const active = await this.activeThreadJob(threadId);
      if ((current?.id ?? null) !== (active?.id ?? null)) throw new ConflictAppException({}, 'threads.busy');
      // A no-op is harmless even during a turn; it never closes or annotates the session.
      if (thread.mode === mode) return this.mapThreadWithMocks(thread, active);
      if (active && (active.command !== 'THREAD' || active.action !== 'SESSION')) throw new ConflictAppException({}, 'threads.busy');
      // thread-steer US-005: queued input counts as a turn in flight here — a mode change must not land between a turn
      // and the follow-up it already queued. Earlier refusals keep their precedence inside `sendRefusal`.
      const { refusal } = await this.sendRefusalFor(thread, active, { countQueued: true });
      if (refusal === 'turnRunning') throw new ConflictAppException({}, 'threads.turnRunning');
      const close = active ? await this.prisma.client.fleetCommand.findFirst({ where: effectiveCloseWhere(active.id, active.leaseEpoch), select: { id: true } }) : null;
      // Mode changes do not need send budget/runner eligibility, but those earlier send refusals must
      // not hide a queued/running turn. UPLOADING and a close already sent are closing, not new turns.
      const closing = active?.state === 'UPLOADING' || (active?.state === 'RUNNING' && close !== null);
      if (!closing && (active?.state === 'QUEUED' || active?.state === 'ASSIGNED' || await this.hasOpenMessage(threadId))) {
        throw new ConflictAppException({}, 'threads.turnRunning');
      }
      let runnerId: string | null = null;
      if (active?.state === 'RUNNING' && active.runnerId && !close) {
        await this.jobs.createCommand({ runnerId: active.runnerId, jobId: active.id, type: FleetCommandType.THREAD_CLOSE, leaseEpoch: active.leaseEpoch, payload: {} });
        runnerId = active.runnerId;
      }
      const from = thread.mode;
      const row = await this.prisma.client.chatThread.update({ where: { id: threadId }, data: { mode, lastActivityAt: new Date() }, include: threadInclude() });
      const displayName = actor.type === 'AGENT'
        ? (await this.prisma.client.agent.findUnique({ where: { id: actor.id }, select: { name: true, slug: true } }))
        : (await this.prisma.client.user.findUnique({ where: { id: actor.id }, select: { name: true, email: true } }));
      const name = displayName?.name ?? (displayName && ('email' in displayName ? displayName.email : displayName.slug)) ?? actor.id;
      // Persist English transcript text (also consumed by agents), resolving the actor's name at write time.
      const content = threadMessages.modeChanged.replace('{from}', () => from).replace('{to}', () => mode).replace('{name}', () => name);
      const seq = await allocateThreadSeq(this.prisma.client, threadId);
      const message = await this.prisma.client.chatMessage.create({ data: { threadId, seq, role: 'system', status: 'complete', content } });
      await this.audit.record({ key: threadModeKey(mode), resourceType: 'thread', resourceId: threadId, projectId, summary: `mode changed from ${from} to ${mode}` });
      notification = { messageId: message.id, runnerId };
      return this.mapThreadWithMocks(row, active);
    });
    if (notification) {
      const { messageId, runnerId } = notification;
      if (runnerId) this.notifier.notify(runnerId);
      committedEffect(() => {
        const at = new Date().toISOString();
        this.threadEvents.publish({ id: randomUUID(), type: 'message', threadId, messageId, at });
        this.threadEvents.publish({ id: randomUUID(), type: 'thread', threadId, at });
      });
    }
    return result;
  }

  async command(scope: ThreadScope, threadId: string, userId: string, type: string, payload: object, canOperate = false, expectedJobId?: string): Promise<void> {
    let runnerId: string | null = null;
    await this.txManager.run(async () => {
      const before = await this.prisma.client.chatThread.findFirst({ where: { id: threadId, ...scopeWhere(scope) } });
      if (!before) throw new NotFoundAppException({}, 'threads.notFound');
      if (!canOperate && before.createdById !== userId) throw new ForbiddenAppException({}, 'permissions');
      const current = await this.currentThreadJob(threadId);
      if (current) await this.jobs.lockById(current.id);
      await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
      const thread = await this.prisma.client.chatThread.findFirst({ where: { id: threadId, ...scopeWhere(scope) } });
      if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
      if (!canOperate && thread.createdById !== userId) throw new ForbiddenAppException({}, 'permissions');
      // US-008: an answer carries either a text or a decision, and each is checked against its own pending list —
      // a decision never satisfies a pending question, and a text answer never satisfies a pending approval.
      const answer = payload as { requestId?: unknown; decision?: unknown; webTrust?: ThreadWebTrustInput };
      const decision = type === FleetCommandType.THREAD_ANSWER ? readApprovalDecision(answer.decision) : null;
      if (type === FleetCommandType.THREAD_ANSWER) {
        if (decision !== null) {
          const pending = readPendingApprovals(thread.pendingApprovals).find((row) => row.requestId === answer.requestId);
          if (!pending) throw new ConflictAppException({}, 'threads.noApproval');
          const trust = answer.webTrust;
          if (trust !== undefined) {
            // The grant must match the stored review of a live web request: fail closed otherwise.
            const review = pending.webReview;
            const expired = Date.parse(pending.expiresAt) <= Date.now();
            if (expired || pending.webExposure !== true || !review || review.readCount !== trust.throughReadCount ||
                (review.incomplete && trust.confirmOmitted !== true)) {
              throw new ConflictAppException({}, 'threads.noApproval');
            }
          }
        } else {
          const question = thread.pendingQuestion as { requestId?: unknown } | null;
          if (!question || question.requestId !== answer.requestId) throw new ConflictAppException({}, 'threads.noQuestion');
        }
      }
      const job = await this.currentThreadJob(threadId);
      if (!current || current.id !== job?.id || job.state !== 'RUNNING' || !job.runnerId) throw new ConflictAppException({}, 'threads.noSession');
      if (expectedJobId !== undefined) {
        const turnId = 'expectedTurnId' in payload ? payload.expectedTurnId : undefined;
        if (expectedJobId !== job.id || typeof turnId !== 'string' || !await this.prisma.client.chatMessage.findFirst({
          where: { threadId, jobId: job.id, turnId, role: 'assistant', status: 'streaming' }, select: { id: true },
        })) throw new ConflictAppException({}, 'threads.noSession');
      }
      // C2-D7: a PUBLISH or DISCARD job has no session to stop or end (the question check above already ran).
      if (type === FleetCommandType.THREAD_STOP_TURN || type === FleetCommandType.THREAD_CLOSE) {
        const turn = await this.prisma.client.fleetThreadTurn.findUnique({ where: { jobId: job.id }, select: { action: true } });
        if (turn?.action === 'PUBLISH' || turn?.action === 'DISCARD') throw new ConflictAppException({}, 'threads.noSession');
      }
      const closed = await this.prisma.client.fleetCommand.findFirst({ where: effectiveCloseWhere(job.id, job.leaseEpoch), select: { id: true } });
      if (closed) throw new ConflictAppException({}, 'threads.noSession');
      // Permissions P1 US-002: an answer steers the live turn, so only the turn's requester may send it.
      if (type === FleetCommandType.THREAD_ANSWER) this.assertOwnLiveSession(job, userId);
      await this.jobs.createCommand({ runnerId: job.runnerId, jobId: job.id, type: type as FleetCommandType, leaseEpoch: job.leaseEpoch, payload });
      const action = type === FleetCommandType.THREAD_STOP_TURN ? 'stop'
        : type === FleetCommandType.THREAD_CLOSE ? 'end-session'
          : type === FleetCommandType.THREAD_ANSWER ? (decision === null ? 'answer' : 'approve') : null;
      if (action) await this.audit.record({
        key: threadAuditKey(action, scope.kind === 'workspace'), resourceType: 'thread', resourceId: thread.id,
        projectId: thread.projectId,
        // US-008: the decision's audit entry names which way it went, so the transcript says allow or deny.
        summary: action === 'stop' ? 'stop requested'
          : action === 'end-session' ? 'end requested'
            : action === 'approve' ? (answer.webTrust
              ? `queued ${answer.webTrust.grant} through ${answer.webTrust.throughReadCount} for ${String(answer.requestId)}${answer.webTrust.confirmOmitted === true ? ' confirmedOmitted=true' : ''}`
              : `decision ${decision} for ${String(answer.requestId)}`) : 'answered',
      });
      runnerId = job.runnerId;
    });
    if (runnerId) this.notifier.notify(runnerId);
  }

  async unstartedTurnJob(scope: ThreadScope, threadId: string, userId: string, canOperate = false): Promise<UnstartedTurn | null> {
    const thread = await this.prisma.client.chatThread.findFirst({ where: { id: threadId, ...scopeWhere(scope) }, select: { createdById: true } });
    if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
    if (!canOperate && thread.createdById !== userId) throw new ForbiddenAppException({}, 'permissions');
    const job = await this.currentThreadJob(threadId);
    // C2-D7: only a SESSION turn is Stop's to end; a queued PUBLISH or DISCARD keeps answering noSession.
    if (!job || job.threadTurn?.action !== 'SESSION' || (job.state !== 'QUEUED' && job.state !== 'ASSIGNED')) return null;
    return { jobId: job.id, projectId: job.projectId };
  }

  /** Availability is intentionally independent of placement capabilities: disabled OR offline is enough. */
  private async moveRunnerAvailable(runnerId: string): Promise<boolean> {
    const runner = await this.prisma.client.runner.findUnique({ where: { id: runnerId }, select: { enabled: true, lastSeenAt: true } });
    return !!runner?.enabled && isRunnerOnline(runner.lastSeenAt, new Date(), this.config.runnerOfflineSec);
  }

  async movable(thread: Pick<ChatThreadRecord, 'id' | 'runnerId' | 'status'>): Promise<boolean> {
    if (thread.status !== 'ACTIVE' || !thread.runnerId || await this.moveRunnerAvailable(thread.runnerId)) return false;
    // Inspect all active turns, not only the latest; only an unstarted SESSION can be cancelled by Move.
    const blocking = await this.prisma.client.fleetJob.findFirst({ where: {
      threadId: thread.id, command: 'THREAD', state: { notIn: TERMINAL_JOB_STATES },
      NOT: { state: { in: ['QUEUED', 'ASSIGNED'] }, threadTurn: { is: { action: 'SESSION' } } },
    }, select: { id: true } });
    return blocking === null;
  }

  private async moveCandidate(scope: ThreadScope, threadId: string, userId: string, canOperate: boolean) {
    // Unlike workspace reads (404), Move explicitly refuses a non-creator with 403, even with an any-row grant.
    const where = scope.kind === 'project' ? scopeWhere(scope) : { kind: 'WORKSPACE' };
    const thread = await this.prisma.client.chatThread.findFirst({ where: { id: threadId, ...where }, include: threadInclude() });
    if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
    const owns = thread.createdById === userId && thread.createdByType === actorTypeFor(userId);
    if ((scope.kind === 'workspace' && (scope.userId !== userId || !owns)) || (!canOperate && !owns)) {
      throw new ForbiddenAppException({}, 'permissions');
    }
    if (thread.status === 'ARCHIVED') throw new ConflictAppException({}, 'threads.archived');
    if (!thread.runnerId) throw new ConflictAppException({}, 'threads.moveNotNeeded');
    if (await this.moveRunnerAvailable(thread.runnerId)) throw new ConflictAppException({}, 'threads.runnerStillOnline');
    return thread;
  }

  async moveEligibility(scope: ThreadScope, threadId: string, userId: string, canOperate = false): Promise<ChatThreadRecord> {
    const thread = await this.moveCandidate(scope, threadId, userId, canOperate);
    return this.mapThread(thread, null, { mockSets: null, uiImpacts: await this.publishedUiImpacts([thread]) });
  }

  /**
   * US-019 (D-2): the move's authoritative runner-availability read must not race a heartbeat or an enable, so the
   * move takes this runner-row lock before it cancels anything and keeps it to commit. A recovery (the sync's
   * `lastSeenAt`, an `enabled` edit) either commits before this transaction takes the lock — and the recheck in
   * `moveThread` sees it — or waits for the move to commit.
   *
   * `FOR NO KEY UPDATE`, not `FOR UPDATE`, for the reason review B4 gives runner edits: it conflicts with placement's
   * `FOR UPDATE` and with another edit's lock, but not with the `FOR KEY SHARE` lock the queued turn's CANCEL command
   * insert takes on this row — a lock this move takes itself while holding this one.
   *
   * Runner before job before thread: placement (`lockRunners`) and runner management lock the runner row first, so this
   * adds no inverted pair, and the job-before-thread order stays as the repository has it.
   */
  private async lockMoveRunner(runnerId: string): Promise<void> {
    await this.prisma.client.$queryRaw`SELECT "id" FROM "Runner" WHERE "id" = ${runnerId} FOR NO KEY UPDATE`;
  }

  async moveThread(scope: ThreadScope, threadId: string, userId: string, canOperate = false, cancelUnstarted?: (turn: UnstartedTurn) => Promise<boolean>): Promise<void> {
    // Direct service calls need the same rollback-safe event boundary as approval execution.
    await withCommittedEffects(() => this.txManager.run(async () => {
      const candidate = await this.moveCandidate(scope, threadId, userId, canOperate);
      // US-019 (D-2): protection against a recovery that lands between the preflight and the locked recheck below.
      if (candidate.runnerId) await this.lockMoveRunner(candidate.runnerId);
      const current = await this.currentThreadJob(threadId);
      if (current) await this.jobs.lockById(current.id);
      await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
      await this.moveCandidate(scope, threadId, userId, canOperate);
      // A start/send can win before the thread lock. Never cancel a job we did not lock, nor acquire
      // another job lock after the thread lock. Let the caller retry instead.
      const active = await this.currentThreadJob(threadId);
      if (active && active.id !== current?.id) throw new ConflictAppException({}, 'threads.turnRunning');
      const unstarted = active && await this.unstartedTurnJob(scope, threadId, userId, canOperate);
      if (unstarted && cancelUnstarted) await cancelUnstarted(unstarted);
      // Cancellation joins this transaction: a false cancel, a newly running turn, or any later
      // eligibility refusal leaves the queued job, its messages and both audits untouched.
      if (await this.currentThreadJob(threadId)) throw new ConflictAppException({}, 'threads.turnRunning');
      const thread = await this.moveCandidate(scope, threadId, userId, canOperate);
      const latest = await this.prisma.client.chatMessage.findFirst({ where: { threadId }, orderBy: { seq: 'desc' }, select: { seq: true } });
      await this.prisma.client.chatThread.update({ where: { id: threadId }, data: {
        runnerId: null, movedAt: new Date(), movedFromRunnerId: thread.runnerId, movedAfterSeq: latest?.seq ?? 0,
      } });
      await this.audit.record({ key: threadAuditKey('end-session', scope.kind === 'workspace'), resourceType: 'thread',
        resourceId: threadId, projectId: thread.projectId, summary: 'moved' });
      this.txManager.afterCommit(() => committedEffect(() => this.threadEvents.publish({ id: randomUUID(), type: 'thread', threadId, at: new Date().toISOString() })));
    }));
  }

  async archive(scope: ThreadScope, threadId: string, userId: string, canArchive: boolean, force = false): Promise<string | null> {
    return this.txManager.run(async () => {
      const before = await this.prisma.client.chatThread.findFirst({ where: { id: threadId, ...scopeWhere(scope) } });
      if (!before) throw new NotFoundAppException({}, 'threads.notFound');
      // Permissions P1 US-002: `canArchive` is the any-row `thread.archive` grant, never the project role.
      // worktree-cleanup US-005: force bypasses the unpublished-work refusal below only, never this check.
      if (!canArchive && before.createdById !== userId) throw new ForbiddenAppException({}, 'permissions');
      const current = await this.currentThreadJob(threadId);
      if (current) await this.jobs.lockById(current.id);
      await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
      const thread = await this.prisma.client.chatThread.findFirst({ where: { id: threadId, ...scopeWhere(scope) } });
      if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
      if (thread.status === 'ARCHIVED') return null;
      // worktree-cleanup US-005: an unforced archive refuses (409) while any worktree of the thread still holds
      // unpublished work — decided under the thread row lock, before the status changes. A WORKSPACE thread has no
      // worktrees, so the read answers nothing there.
      if (!force) {
        const worktrees = await this.prisma.client.threadWorktree.findMany({
          where: { threadId },
          select: {
            repoId: true, latestSpecUiImpact: true, writtenPaths: true, latestSpecSha256: true, publishedSpecSha256: true, removedAt: true,
            publishedMockSetSha256: true, mockSkipSetSha256: true,
          },
        });
        const mockSets = (await this.mockSetDigests([{ id: threadId, worktrees }])).get(threadId);
        if (worktrees.some((worktree) => worktreeHasUnpublishedWork(worktree, mockSets?.get(worktree.repoId) ?? null))) throw new ConflictAppException({}, 'threads.archiveUnpublished');
      }
      const archived = await this.prisma.client.chatThread.update({ where: { id: threadId }, data: { status: 'ARCHIVED', archivedAt: new Date() } });
      await this.audit.record({ key: threadAuditKey('archive', scope.kind === 'workspace'), resourceType: 'thread', resourceId: archived.id, projectId: archived.projectId, summary: 'archived' });
      // A send that took the locks first may have created a job the pre-lock read never saw, so
      // the cancel target is read again under the thread row lock.
      return (await this.currentThreadJob(threadId))?.id ?? null;
    });
  }

  async publish(projectId: string, threadId: string, userId: string, canOperate = false, openPr = false, repoId?: string): Promise<{ jobId: string | null }> {
    let notifyRunnerId: string | null = null;
    let placeJobId: string | null = null;
    const result = await this.txManager.run(async () => {
      const before = await this.prisma.client.chatThread.findFirst({ where: { id: threadId, projectId, kind: { not: 'WORKSPACE' } }, include: THREAD_WITH_WORKTREES });
      if (!before) throw new NotFoundAppException({}, 'threads.notFound');
      // Resolve once before ownership for uniform target errors, then again under the thread lock.
      resolveThreadWorktree((before.worktrees ?? []).map((row) => mapThreadWorktree(row, null)), repoId);
      // Permissions P1 US-002: the any-row `thread.publish` holder publishes another creator's thread as itself.
      if (!canOperate && before.createdById !== userId) throw new ForbiddenAppException({}, 'permissions');
      const current = await this.activeThreadJob(threadId);
      if (current) await this.jobs.lockById(current.id);
      await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
      const thread = await this.prisma.client.chatThread.findFirst({ where: { id: threadId, projectId, kind: { not: 'WORKSPACE' } }, include: THREAD_WITH_WORKTREES });
      if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
      const worktree = resolveThreadWorktree((thread.worktrees ?? []).map((row) => mapThreadWorktree(row, null)), repoId);
      const active = await this.activeThreadJob(threadId);
      if ((current?.id ?? null) !== (active?.id ?? null)) throw new ConflictAppException({}, 'threads.busy');
      if (!canOperate && thread.createdById !== userId) throw new ForbiddenAppException({}, 'permissions');
      if (openPr && thread.mode === 'read') throw new ValidationAppException({}, 'threads.openPrNotAllowed');
      if (!this.config.threadsEnabled) throw new ConflictAppException({}, 'threads.disabled');
      if (thread.status === 'ARCHIVED') throw new ConflictAppException({}, 'threads.archived');
      if (!thread.runnerId) throw new ConflictAppException({}, 'threads.nothingToPublish');
      const runner = await this.prisma.client.runner.findUnique({ where: { id: thread.runnerId }, select: { lastSeenAt: true, protocolVersion: true, capabilities: true } });
      if (!runner || !isRunnerOnline(runner.lastSeenAt, new Date(), this.config.runnerOfflineSec)) throw new ConflictAppException({}, 'threads.runnerOffline');
      const capabilities = runner.capabilities as { threadWrite?: unknown; threadPublishPr?: unknown; threadMocks?: unknown };
      if (runner.protocolVersion < THREAD_MIN_PROTOCOL_VERSION || capabilities.threadWrite !== true || (openPr && capabilities.threadPublishPr !== true)) throw new ConflictAppException({}, 'threads.runnerOutdated');
      const pausedPolicy = this.budgets.snapshot(new Date()).then((snapshot) => snapshot.match(jobGateKeys({ projectId: thread.projectId, repoId: worktree.repoId, pinnedRunnerId: thread.runnerId })));
      const paused = await pausedPolicy;
      if (paused) throw new BudgetPausedException(paused);
      const prBody = openPr ? await this.threadPrBody(thread, userId) : null;
      // thread-steer US-005 / branch fix B3: a steered or waiting message is in flight too — publish must not overtake
      // the follow-up a turn already queued. The check runs before either dispatch branch and regardless of an active
      // SESSION: between a job's terminal commit and the asynchronous waiting start there is no active job at all, and
      // a PUBLISH job created there would run ahead of the queued follow-up the waiting start is about to place.
      const inFlight = await this.hasOpenMessage(threadId);
      if (active?.command === 'THREAD' && active.action === 'SESSION') {
        const close = await this.prisma.client.fleetCommand.findFirst({ where: effectiveCloseWhere(active.id, active.leaseEpoch), select: { id: true } });
        if (active.state === 'UPLOADING' || (active.state === 'RUNNING' && close)) throw new ConflictAppException({}, 'threads.closing');
        if (active.state === 'QUEUED' || active.state === 'ASSIGNED' || inFlight) throw new ConflictAppException({}, 'threads.turnRunning');
        if (active.state !== 'RUNNING' || !active.runnerId) throw new ConflictAppException({}, 'threads.busy');
        // Permissions P1 US-002: publishing into a live turn steers it, so only the turn's requester may do it.
        this.assertOwnLiveSession(active, userId);
        if (openPr) await this.markPrRequested(thread.id, userId, worktree.repoId);
        const mocks = await this.publishMockPlan(thread, worktree.repoId, capabilities.threadMocks === true);
        await this.jobs.createCommand({
          runnerId: active.runnerId, jobId: active.id, type: FleetCommandType.THREAD_PUBLISH, leaseEpoch: active.leaseEpoch,
          payload: {
            ...(thread.kind === 'PROJECT' ? { repoId: worktree.repoId } : {}),
            ...(openPr ? { openPr: true, prBody } : {}),
            ...(mocks?.mocks ? { mocks: mocks.mocks } : {}),
          },
          // A runner without the capability refuses an unknown payload key, so what it was not sent stays out of it.
          ...(mocks && !mocks.mocks ? { mockSetUnsentSha256: mocks.sha256 } : {}),
        });
        await this.audit.record({ key: threadAuditKey('publish', false), resourceType: 'thread', resourceId: thread.id, projectId: thread.projectId, summary: `publish into session ${active.id}` });
        notifyRunnerId = active.runnerId;
        return { jobId: null };
      }
      if (active) throw new ConflictAppException({}, 'threads.busy');
      // thread-agents-modes (branch fix B1): `writtenPaths` counts write_doc only, and an `ask`/`full` turn edits the
      // worktree through native Write/Edit/Bash or the ACP agent's own tools, so those modes publish the runner's own
      // diff and the API has nothing to count in advance. `read` keeps the guard: there is nothing else to publish,
      // unless (mock-publish) the thread's approved mocks still have to reach this worktree, or are worth a retry.
      if (thread.mode === 'read' && worktree.writtenPaths.length === 0 && !(await this.worktreeHasMocksToPublish(thread, worktree.repoId))) {
        throw new ConflictAppException({}, 'threads.nothingToPublish');
      }
      // branch fix B3: with no active job, queued input is still in flight — the waiting start owns the next turn, and a
      // PUBLISH job created now would run ahead of it. `nothingToPublish` keeps its precedence: it is the stronger
      // answer, and a thread with no changes has nothing for a queued follow-up to overtake.
      if (inFlight) throw new ConflictAppException({}, 'threads.turnRunning');
      if (openPr) await this.markPrRequested(thread.id, userId, worktree.repoId);
      const job = await this.createThreadJob(thread, 'PUBLISH', undefined, undefined, { id: userId, type: actorTypeFor(userId) }, openPr && prBody !== null ? { openPr: true, prBody } : undefined, worktree);
      await this.jobs.appendEvent(job.id, { leaseEpoch: 0, runnerSeq: null, type: 'state', payload: { from: null, to: 'QUEUED', by: 'server', reason: null } });
      await this.activity.record({ actorType: 'USER', actorId: userId, action: 'job.dispatched', entityType: 'job', entityId: job.id, jobId: job.id, projectId: thread.projectId, responsibleUserId: userId, payload: { repoId: worktree.repoId, feature: `thread-${thread.id}`, command: 'THREAD', ref: worktree.baseRef } });
      await this.audit.record({ key: threadAuditKey('publish', false), resourceType: 'thread', resourceId: thread.id, projectId: thread.projectId, summary: `publish job ${job.id}` });
      placeJobId = job.id;
      return { jobId: job.id };
    });
    if (notifyRunnerId) this.notifier.notify(notifyRunnerId);
    if (placeJobId) await this.placement.placeJob(placeJobId);
    return result;
  }

  /**
   * thread-grow-in-place US-003: records who asked for the draft PR on the addressed worktree row. Caller holds the
   * thread row lock.
   */
  private async markPrRequested(threadId: string, userId: string, repoId: string): Promise<void> {
    const data = { prRequestedById: userId, prRequestedByType: actorTypeFor(userId) };
    await this.prisma.client.threadWorktree.updateMany({ where: { threadId, repoId }, data });
  }

  /**
   * thread-publish-pr US-005: the dispatch context of a thread's first-PR review. The repo row is read on its
   * own, so a thread whose repo was deleted answers `repoId: null` (never another repo's settings) instead of
   * failing; the caller refuses that dispatch (US-006). The cap keeps the 4-decimal shape a `FleetRepoRecord`
   * carries, so the caller's `Number(...)` reads the same value the auto-review pass would use.
   */
  async prContext(threadId: string, targetRepoId?: string): Promise<ThreadPrContext | null> {
    const thread = await this.prisma.client.chatThread.findUnique({
      where: { id: threadId },
      select: { projectId: true, repoId: true, worktrees: { select: { repoId: true, prRequestedById: true, prRequestedByType: true } } },
    });
    if (!thread) return null;
    const worktrees = thread.worktrees ?? [];
    const worktree = targetRepoId !== undefined ? worktrees.find((row) => row.repoId === targetRepoId) : worktrees.length === 1 ? worktrees[0] : undefined;
    const repoId = worktree?.repoId ?? null;
    const repo = repoId === null ? null : await this.prisma.client.fleetRepo.findUnique({
      where: { id: repoId },
      select: { autoReviewProfiles: true, autoReviewMaxCostUsd: true },
    });
    const requestedById = worktree?.prRequestedById ?? null;
    const requestedByTypeValue = worktree?.prRequestedByType ?? null;
    const requestedByType = requestedByTypeValue === 'AGENT' ? 'AGENT' : 'USER';
    return {
      projectId: thread.projectId,
      repoId: repo === null ? null : repoId,
      autoReviewProfiles: repo === null ? [] : [...repo.autoReviewProfiles],
      autoReviewMaxCostUsd: repo === null ? NO_REPO_CAP : repo.autoReviewMaxCostUsd.toFixed(4),
      requestedBy: requestedById === null ? null : { id: requestedById, type: requestedByType },
    };
  }

  /**
   * thread-publish-pr US-005: the review outcome on the addressed worktree row. A job id also clears
   * `prReviewError`, so the thread never shows an old refusal beside a live review job.
   *
   * No row lock: what it writes is this thread's own bookkeeping and nothing reads it back inside a transaction.
   */
  async recordPrReview(threadId: string, update: ThreadPrReviewUpdate, repoId?: string): Promise<void> {
    const data = 'jobId' in update
      ? { prReviewJobId: update.jobId, prReviewError: null }
      : { prReviewError: update.error };
    const worktree = resolveThreadWorktree(await this.listWorktrees(threadId), repoId);
    await this.prisma.client.threadWorktree.updateMany({ where: { threadId, repoId: worktree.repoId }, data });
  }

  /**
   * Discard clears a stale session's unpublished changes (fleet S5a §4). Same locks and creator gate as Publish; it
   * refuses any active job of the thread, a live session included, so the DISCARD job runs alone in the worktree.
   */
  async discard(projectId: string, threadId: string, userId: string, canOperate = false, repoId?: string): Promise<{ jobId: string }> {
    let placeJobId: string | null = null;
    const result = await this.txManager.run(async () => {
      const before = await this.prisma.client.chatThread.findFirst({ where: { id: threadId, projectId, kind: { not: 'WORKSPACE' } }, include: THREAD_WITH_WORKTREES });
      if (!before) throw new NotFoundAppException({}, 'threads.notFound');
      resolveThreadWorktree((before.worktrees ?? []).map((row) => mapThreadWorktree(row, null)), repoId);
      if (!canOperate && before.createdById !== userId) throw new ForbiddenAppException({}, 'permissions');
      const current = await this.activeThreadJob(threadId);
      if (current) await this.jobs.lockById(current.id);
      await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
      const thread = await this.prisma.client.chatThread.findFirst({ where: { id: threadId, projectId, kind: { not: 'WORKSPACE' } }, include: THREAD_WITH_WORKTREES });
      if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
      const worktree = resolveThreadWorktree((thread.worktrees ?? []).map((row) => mapThreadWorktree(row, null)), repoId);
      const active = await this.activeThreadJob(threadId);
      if ((current?.id ?? null) !== (active?.id ?? null)) throw new ConflictAppException({}, 'threads.busy');
      if (!canOperate && thread.createdById !== userId) throw new ForbiddenAppException({}, 'permissions');
      if (!this.config.threadsEnabled) throw new ConflictAppException({}, 'threads.disabled');
      if (thread.status === 'ARCHIVED') throw new ConflictAppException({}, 'threads.archived');
      if (!thread.runnerId) throw new ConflictAppException({}, 'threads.nothingToDiscard');
      const runner = await this.prisma.client.runner.findUnique({ where: { id: thread.runnerId }, select: { lastSeenAt: true, protocolVersion: true, capabilities: true } });
      if (!runner || !isRunnerOnline(runner.lastSeenAt, new Date(), this.config.runnerOfflineSec)) throw new ConflictAppException({}, 'threads.runnerOffline');
      const capabilities = runner.capabilities as { threadWrite?: unknown };
      if (runner.protocolVersion < THREAD_MIN_PROTOCOL_VERSION || capabilities.threadWrite !== true) throw new ConflictAppException({}, 'threads.runnerOutdated');
      const paused = (await this.budgets.snapshot(new Date())).match(jobGateKeys({ projectId: thread.projectId, repoId: worktree.repoId, pinnedRunnerId: thread.runnerId }));
      if (paused) throw new BudgetPausedException(paused);
      if (active) throw new ConflictAppException({}, 'threads.busy');
      const job = await this.createThreadJob(thread, 'DISCARD', undefined, undefined, { id: userId, type: actorTypeFor(userId) }, undefined, worktree);
      await this.jobs.appendEvent(job.id, { leaseEpoch: 0, runnerSeq: null, type: 'state', payload: { from: null, to: 'QUEUED', by: 'server', reason: null } });
      await this.activity.record({ actorType: 'USER', actorId: userId, action: 'job.dispatched', entityType: 'job', entityId: job.id, jobId: job.id, projectId: thread.projectId, responsibleUserId: userId, payload: { repoId: worktree.repoId, feature: `thread-${thread.id}`, command: 'THREAD', ref: worktree.baseRef } });
      await this.audit.record({ key: threadAuditKey('discard', false), resourceType: 'thread', resourceId: thread.id, projectId: thread.projectId, summary: `discard job ${job.id}` });
      placeJobId = job.id;
      return { jobId: job.id };
    });
    if (placeJobId) await this.placement.placeJob(placeJobId);
    return result;
  }

  /**
   * thread-steer US-005: the person removes one of their own queued messages instead of waiting for its turn. It is
   * `discard`'s opposite number for a message: `discard` clears the worktree through a DISCARD job, this only takes a
   * `waiting` message out of the thread's queue.
   *
   * The send path's own locks (job, then thread) are taken so a discard cannot race a turn that started: the status is
   * read again under them and anything but `waiting` answers 409 `threads.notWaiting`. The author gate is the message's
   * stored author, never the thread's creator — a member may discard a reply they queued on someone else's thread —
   * and `canOperate` (an any-row `thread.message.send` holder in a project thread) may discard another author's.
   */
  async discardMessage(input: { scope: ThreadScope; threadId: string; messageId: string; userId: string; canOperate?: boolean }): Promise<ChatMessageRecord> {
    const canOperate = input.canOperate === true;
    const result = await this.txManager.run(async () => {
      const threadBefore = await this.prisma.client.chatThread.findFirst({
        where: { id: input.threadId, ...scopeWhere(input.scope) }, select: { id: true, projectId: true },
      });
      if (!threadBefore) throw new NotFoundAppException({}, 'threads.notFound');
      const before = await this.messageOfThread(input.threadId, input.messageId);
      this.assertMessageAuthor(before, input.userId, canOperate);
      const current = await this.currentThreadJob(input.threadId);
      if (current) await this.jobs.lockById(current.id);
      await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${input.threadId} FOR UPDATE`;
      const message = await this.messageOfThread(input.threadId, input.messageId);
      this.assertMessageAuthor(message, input.userId, canOperate);
      // A turn that started between the first read and the locks may already hold this message: it is no longer waiting.
      if (message.status !== 'waiting') throw new ConflictAppException({}, 'threads.notWaiting');
      const updated = await this.prisma.client.chatMessage.update({
        where: { id: message.id }, data: { status: 'discarded' }, include: { images: MESSAGE_IMAGES_INCLUDE },
      });
      await this.undelivered?.run(input.threadId, [message.id]);
      await this.audit.record({
        key: threadAuditKey('message', input.scope.kind === 'workspace'), resourceType: 'thread', resourceId: input.threadId,
        projectId: threadBefore.projectId, summary: `discarded message ${message.id}`,
      });
      return this.mapMessage(updated);
    });
    // After the commit: the open page refetches the message that left the queue, and the thread it waited on.
    committedEffect(() => {
      const at = new Date().toISOString();
      this.threadEvents.publish({ id: randomUUID(), type: 'message', threadId: input.threadId, messageId: input.messageId, at });
      this.threadEvents.publish({ id: randomUUID(), type: 'thread', threadId: input.threadId, at });
    });
    return result;
  }

  /** thread-steer US-005: one message of one thread (images included), or 404 — another thread's id is never this one's. */
  private async messageOfThread(threadId: string, messageId: string) {
    const row = await this.prisma.client.chatMessage.findFirst({
      where: { id: messageId, threadId }, include: { images: MESSAGE_IMAGES_INCLUDE },
    });
    if (!row) throw new NotFoundAppException({}, 'threads.notFound');
    return row;
  }

  /** thread-steer US-005: only the message's own author may discard it, unless the caller holds the any-row send key. */
  private assertMessageAuthor(message: { authorUserId: string | null }, userId: string, canOperate: boolean): void {
    if (!canOperate && message.authorUserId !== userId) throw new ForbiddenAppException({}, 'permissions');
  }

  async hasOpenMessage(threadId: string): Promise<boolean> {
    const open = await this.prisma.client.chatMessage.findFirst({
      where: { threadId, status: { in: [...THREAD_OPEN_MESSAGE_STATUSES, ...THREAD_QUEUED_INPUT_STATUSES] } }, select: { id: true },
    });
    return open !== null;
  }

  async messageStatus(messageId: string): Promise<string | null> {
    const row = await this.prisma.client.chatMessage.findUnique({ where: { id: messageId }, select: { status: true } });
    return row?.status ?? null;
  }

  async messageIdOf(threadId: string, clientMessageId: string): Promise<string | null> {
    const row = await this.prisma.client.chatMessage.findUnique({ where: { threadId_clientMessageId: { threadId, clientMessageId } }, select: { id: true } });
    return row?.id ?? null;
  }

  async sendMessage(input: { scope: ThreadScope; threadId: string; userId: string; text: string; clientMessageId: string; imageIds?: readonly string[]; repoContext?: string; canOperate?: boolean; assertServed?: (need: ThreadServeNeed) => Promise<void> }): Promise<{ message: ChatMessageRecord; jobId: string | null; deduplicated: boolean }> {
    // Permissions P1 US-002: ownership comes from the keys. An any-row `thread.message.send` holder sends into
    // another creator's thread; a `.own` holder (or the unchanged workspace callers, which pass no flag) keeps the
    // creator compare.
    const canOperate = input.canOperate === true;
    const imageIds = input.imageIds ?? [];
    // The scope's project, not the thread's: a workspace thread stores its images with no project (US-006 checks it).
    const imageProjectId = input.scope.kind === 'workspace' ? null : input.scope.projectId;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await this.txManager.run(async () => {
        const threadBefore = await this.prisma.client.chatThread.findFirst({ where: { id: input.threadId, ...scopeWhere(input.scope) } });
        if (!threadBefore) throw new NotFoundAppException({}, 'threads.notFound');
        if (!canOperate && threadBefore.createdById !== input.userId) throw new ForbiddenAppException({}, 'permissions');
        const duplicate = await this.prisma.client.chatMessage.findUnique({ where: { threadId_clientMessageId: { threadId: input.threadId, clientMessageId: input.clientMessageId } }, include: { images: MESSAGE_IMAGES_INCLUDE } });
        if (duplicate) return { kind: 'done' as const, result: { message: this.mapMessage(duplicate), jobId: null, deduplicated: true } };

        const currentJob = await this.currentThreadJob(input.threadId);
        if (currentJob) await this.jobs.lockById(currentJob.id);
        await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${input.threadId} FOR UPDATE`;
        const thread = await this.prisma.client.chatThread.findFirst({ where: { id: input.threadId, ...scopeWhere(input.scope) } });
        if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
        const currentAfterLock = await this.currentThreadJob(input.threadId);
        if ((currentJob?.id ?? null) !== (currentAfterLock?.id ?? null)) return { kind: 'retry' as const };
        if (!canOperate && thread.createdById !== input.userId) throw new ForbiddenAppException({}, 'permissions');
        // A resend answers the original message and its own images before any image is read or written.
        const duplicateAfterLock = await this.prisma.client.chatMessage.findUnique({ where: { threadId_clientMessageId: { threadId: input.threadId, clientMessageId: input.clientMessageId } }, include: { images: MESSAGE_IMAGES_INCLUDE } });
        if (duplicateAfterLock) return { kind: 'done' as const, result: { message: this.mapMessage(duplicateAfterLock), jobId: null, deduplicated: true } };

        const refused = await this.sendRefusalFor(thread, currentAfterLock);
        if (refused.refusal === 'budgetPaused') throw new BudgetPausedException(refused.pausedPolicy);
        // thread-steer US-002: `turnRunning` is no longer a refusal for a send — the steer rule below decides whether
        // the message steers the running turn or waits for the next one. Every other refusal still answers first.
        if (refused.refusal !== null && refused.refusal !== 'turnRunning') throw this.refusalException(refused.refusal);
        const active = await this.activeThreadJob(thread.id);
        if (active && (active.command !== 'THREAD' || active.action === 'PUBLISH' || active.action === 'DISCARD')) {
          throw new ConflictAppException({}, 'threads.busy');
        }
        // Permissions P1 US-002: input that steers a live turn comes from the turn's requester, and this refusal
        // runs before the sequence is allocated so a refused send writes nothing at all.
        this.assertOwnLiveSession(currentAfterLock, input.userId);
        // #436: a send that would queue a new turn is refused when no runner can host the thread's backend, mode or kind.
        // Like every refusal above it runs before the sequence is allocated, so a refused send writes nothing.
        const feedsLiveSession = currentAfterLock?.state === 'RUNNING' && Boolean(currentAfterLock.runnerId);
        // thread-images US-007: a send with images needs a runner that can receive them, and that holds for a live
        // session too — the image is handed to the hosting runner, which would refuse it after the message was
        // written. The turn is judged on the live job's own runner, exactly where the THREAD_INPUT goes.
        if (input.assertServed) {
          if (imageIds.length > 0) {
            const liveRunnerId = feedsLiveSession ? currentAfterLock?.runnerId ?? null : null;
            // A live session keeps running on its runner even after an admin disables it (a text send still feeds
            // it), so only the image rule is judged there; `enabledOnly` applies to a turn that must be placed.
            const { enabledOnly, ...need } = serveNeedOf(thread);
            await input.assertServed(liveRunnerId
              ? { ...need, images: true, runnerId: liveRunnerId }
              : { ...need, enabledOnly, images: true });
          } else if (!feedsLiveSession) {
            await input.assertServed(serveNeedOf(thread));
          }
        }

        // thread-steer US-002: the steer rule. It runs when a turn is in flight, the thread's job holds it, or the
        // thread already carries queued input — so a new send never overtakes queued messages, including in the moment
        // between a `turn_end` and the waiting check. Every check above ran first, and both the queue cap and the
        // status choice happen here, under the same thread and job locks as the write below.
        const queued = await this.queuedInput(thread.id);
        const queuedStatus = refused.refusal === 'turnRunning' || queued.count > 0
          ? await this.queuedInputStatus(thread, currentAfterLock, queued, {
            hasImages: imageIds.length > 0, openTurn: refused.openTurn, closeRequested: refused.closeRequested,
          })
          : null;
        // A steered or waiting message starts no turn: it stays `pending` only when this send does.
        const status = queuedStatus ?? 'pending';

        // A completed out-of-band message can sit at or above the counter, so the shared allocator takes the higher.
        const seq = await allocateThreadSeq(this.prisma.client, thread.id);
        const messageRow = await this.prisma.client.chatMessage.create({ data: {
          threadId: thread.id, seq, role: 'user', status, authorUserId: input.userId,
          // Permissions P1 US-001: the sender's type from the action context; an agent's send is the agent's message.
          authorType: actorTypeFor(input.userId),
          clientMessageId: input.clientMessageId, content: input.text,
        } });
        await this.created?.run({ threadId: thread.id, messageId: messageRow.id, clientMessageId: input.clientMessageId });
        await this.prisma.client.chatThread.update({ where: { id: thread.id }, data: { lastActivityAt: new Date() } });
        // thread-images US-005: the images attach in this transaction, after the message row exists and before the
        // command or the job, so the message and its images commit together.
        const attached = await attachImages(this.prisma.client, {
          threadId: thread.id, messageId: messageRow.id, projectId: imageProjectId, senderId: input.userId, imageIds,
        });
        const message: ChatMessageRecord = { ...this.mapMessage(messageRow), images: attached.map(toMessageImage) };
        // thread-steer US-002: a steered or waiting message takes no outcome notes — the message that starts a turn
        // delivers them (US-004). A steer goes to the running turn at its lease epoch; a waiting message queues
        // nothing and is started later by the waiting check.
        if (queuedStatus !== null) {
          const steerRunner = queuedStatus === 'steering' && currentAfterLock?.state === 'RUNNING' ? currentAfterLock.runnerId : null;
          if (steerRunner && currentAfterLock) {
            const payload: ThreadSteerPayload = { messageId: message.id, text: input.text };
            await this.jobs.createCommand({ runnerId: steerRunner, jobId: currentAfterLock.id, type: FleetCommandType.THREAD_STEER, leaseEpoch: currentAfterLock.leaseEpoch, payload });
          }
          await this.audit.record({ key: threadAuditKey('message', input.scope.kind === 'workspace'), resourceType: 'thread', resourceId: thread.id, projectId: thread.projectId, summary: `message ${message.id}` });
          return steerRunner
            ? { kind: 'done' as const, result: { message, jobId: null, deduplicated: false }, notifyRunnerId: steerRunner }
            : { kind: 'done' as const, result: { message, jobId: null, deduplicated: false }, waiting: queuedStatus === 'waiting' };
        }
        // 2aw-D3: the outcome hand-off, inside the same transaction, after the message exists and before either
        // branch. The stored message keeps the plain `input.text`.
        const dispatched = await this.dispatchTurn({
          thread, job: currentAfterLock, message, userText: input.text, images: attached.map(toThreadImageRef),
          repoContext: input.repoContext, requester: { id: input.userId, type: actorTypeFor(input.userId) },
          workspace: input.scope.kind === 'workspace',
        });
        return {
          kind: 'done' as const,
          result: { message: dispatched.message, jobId: dispatched.jobId, deduplicated: false },
          notifyRunnerId: dispatched.notifyRunnerId, placeJobId: dispatched.placeJobId,
        };
      });
      if (outcome.kind === 'retry') continue;
      if (outcome.notifyRunnerId) this.notifier.notify(outcome.notifyRunnerId);
      if (outcome.placeJobId) await this.placement.placeJob(outcome.placeJobId);
      if ('waiting' in outcome && outcome.waiting) await this.requestWaitingCheck(input.threadId);
      return outcome.result;
    }
    throw new ConflictAppException({}, 'threads.turnRunning');
  }

  async waitingTurnRef(threadId: string): Promise<{ kind: ChatThreadKind; projectId: string; repoId: string | null } | null> {
    const row = await this.prisma.client.chatThread.findUnique({ where: { id: threadId }, select: { kind: true, projectId: true, repoId: true } });
    return row ? { kind: mapThreadKind(row.kind), projectId: row.projectId, repoId: row.repoId } : null;
  }

  /**
   * pre-release-fixes US-002: the work list the waiting sweep walks. One grouped read of the `waiting` messages
   * stranded at or before `olderThan` answers the threads that hold them, oldest first and bounded by `limit` in SQL,
   * so neither the row count nor the order depends on a caller's paging. A thread holding several stranded messages
   * appears once, at its oldest one.
   */
  async staleWaitingThreadIds(olderThan: Date, limit: number): Promise<string[]> {
    const rows = await this.prisma.client.$queryRaw<Array<{ threadId: string }>>`
      SELECT "threadId"
      FROM "ChatMessage"
      WHERE "status" = 'waiting' AND "createdAt" <= ${olderThan}
      GROUP BY "threadId"
      ORDER BY MIN("createdAt") ASC
      LIMIT ${limit}`;
    return rows.map((row) => row.threadId);
  }

  /**
   * thread-steer US-004: starts the turn a thread's `waiting` messages asked for.
   *
   * It runs `sendMessage`'s own locks (job, then thread) and answers three ways. A turn in flight
   * (`pending`/`streaming`/`steering` message, a `QUEUED`/`ASSIGNED`/`UPLOADING` job, or a close requested on a
   * `RUNNING` one) leaves everything as it is: the check runs again after the next turn ends. A refusal any later
   * than that — a turn that got in flight meanwhile, the cost cap, a paused budget, an offline runner, a live session
   * another principal started, no runner serving the backend — errors every selected message with the refusal's key
   * and dispatches nothing, because the person's next correction is to send again (an errored message is theirs to
   * replace). Otherwise the batch's lead is dispatched exactly as its send would have been.
   *
   * The send checks and the dispatch run as the lead's stored author: its id *and* principal type (never the system
   * component the listener runs as, and never the thread's creator), which is who the turn's job names as requester.
   */
  async startWaitingTurn(input: { threadId: string; repoContext?: string; assertServed?: (need: ThreadServeNeed) => Promise<void> }): Promise<void> {
    // branch fix B2: one check may handle more than one batch. A batch refused as a whole errors its own messages and
    // dispatches nothing, so the `waiting` messages behind it are still waiting and no later event may ever name them
    // (with no active job, nothing else runs) — the next round reaches them instead of stranding them behind a batch no
    // turn will start. A dispatched turn ends the loop: its own end asks for the following check. The thread holds at
    // most THREAD_QUEUED_INPUT_LIMIT queued messages and every refusal errors at least one of them, so the bound can
    // never cut a batch that would have started.
    for (let round = 0; round < WAITING_START_ROUNDS; round += 1) {
      let selected: string[] = [];
      const outcome = await this.txManager.run(async () => {
        const currentJob = await this.currentThreadJob(input.threadId);
        if (currentJob) await this.jobs.lockById(currentJob.id);
        await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${input.threadId} FOR UPDATE`;
        const thread = await this.prisma.client.chatThread.findUnique({ where: { id: input.threadId } });
        if (!thread) return { kind: 'none' as const };
        const job = await this.currentThreadJob(input.threadId);
        // Another check moved the thread's job between the lock we took and the row lock we hold: read it again.
        if ((currentJob?.id ?? null) !== (job?.id ?? null)) return { kind: 'retry' as const };
        if (await this.turnInFlight(thread, job)) return { kind: 'none' as const };
        const batch = await this.waitingBatchOf(thread.id);
        if (batch.messages.length === 0) return { kind: 'none' as const };
        const verdict = await this.waitingBatchRefusal(thread, job, batch, input.assertServed);
        if (verdict.kind === 'inFlight') return { kind: 'none' as const };
        if (verdict.kind === 'refused') {
          const ids = batch.messages.map((message) => message.id);
          // Bookkeeping, not a domain write of its own: the batch never reached a turn, and the reason is what the
          // person sees on their own message.
          await this.errorWaiting(input.threadId, ids, verdict.errorKey);
          return { kind: 'refused' as const, changed: ids };
        }
        selected = batch.messages.map((message) => message.id);
        return this.startWaitingBatch(thread, job, batch, input);
      }).catch(async (error: unknown) => {
        const errorKey = refusalKeyOf(error);
        if (errorKey === null || errorKey === 'threads.turnRunning' || selected.length === 0) throw error;
        // The dispatch transaction rolled back; a second one errors the batch so it cannot stay waiting forever.
        return this.errorRefusedBatch(input.threadId, selected, errorKey);
      });
      if (outcome.kind === 'retry') continue;
      if (outcome.kind === 'none') return;
      // After the commit that made the batch's messages visible: an open page refetches what it is shown. A refused
      // batch changed messages too, so its events go out here as well.
      committedEffect(() => this.publishWaitingEvents(input.threadId, outcome.changed));
      if (outcome.kind === 'started') {
        if (outcome.notifyRunnerId) this.notifier.notify(outcome.notifyRunnerId);
        if (outcome.placeJobId) await this.placement.placeJob(outcome.placeJobId);
        return;
      }
    }
  }

  /** A dispatch the batch's transaction could not make: same locks as the dispatch, then the still-waiting messages error. */
  private async errorRefusedBatch(threadId: string, ids: string[], errorKey: string): Promise<{ kind: 'refused'; changed: string[] }> {
    return this.txManager.run(async () => {
      const currentJob = await this.currentThreadJob(threadId);
      if (currentJob) await this.jobs.lockById(currentJob.id);
      await this.prisma.client.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${threadId} FOR UPDATE`;
      await this.errorWaiting(threadId, ids, errorKey);
      return { kind: 'refused' as const, changed: ids };
    });
  }

  /** Errors those still waiting and reports them undelivered. Caller holds the thread row lock. */
  private async errorWaiting(threadId: string, ids: string[], errorKey: string): Promise<void> {
    await bookkeeping('thread.waiting-refused', () => this.prisma.client.chatMessage.updateMany({
      where: { id: { in: ids }, status: 'waiting' }, data: { status: 'errored', errorReason: errorKey },
    }));
    if (!this.undelivered) return;
    // One of the batch may have left `waiting` on its own since it was chosen: only what errored is reported.
    const errored = await this.prisma.client.chatMessage.findMany({ where: { id: { in: ids }, status: 'errored' }, select: { id: true } });
    await this.undelivered.run(threadId, errored.map(({ id }) => id));
  }

  /**
   * thread-steer US-004: whether a turn holds the thread right now. Its own message is still `pending`, `streaming` or
   * `steering`; its job has not started, is queued, or is uploading; or it is running with a close already queued —
   * a closing session takes no new turn.
   *
   * branch fix B1: a `RUNNING` job whose stored session snapshot already says `closed` or `failed` takes no turn either.
   * The job is still RUNNING for a moment after its own closing line folded, and dispatching into that session errors
   * the batch instead of starting it; leaving the messages `waiting` lets the job's terminal transition ask again.
   */
  private async turnInFlight(thread: Prisma.ChatThreadGetPayload<object>, job: { id: string; state: string; leaseEpoch: number } | null): Promise<boolean> {
    const open = await this.prisma.client.chatMessage.findFirst({
      where: { threadId: thread.id, status: { in: [...THREAD_OPEN_MESSAGE_STATUSES, 'steering'] } }, select: { id: true },
    });
    if (open) return true;
    if (!job) return false;
    if (job.state === FleetJobState.QUEUED || job.state === FleetJobState.ASSIGNED || job.state === FleetJobState.UPLOADING) return true;
    if (job.state !== FleetJobState.RUNNING) return false;
    const session = thread.session as { jobId?: unknown; state?: unknown } | null;
    if (session?.jobId === job.id && session.state !== 'live') return true;
    const close = await this.prisma.client.fleetCommand.findFirst({ where: effectiveCloseWhere(job.id, job.leaseEpoch), select: { id: true } });
    return close !== null;
  }

  /**
   * thread-steer US-004: the `waiting` messages one turn starts with, in `seq` order and bounded by the queue cap (a
   * thread never holds more than that, and a remainder waits for the turn this batch starts to end).
   */
  private async waitingBatchOf(threadId: string): Promise<{ messages: WaitingMessageRow[]; text: string }> {
    const rows = await this.prisma.client.chatMessage.findMany({
      where: { threadId, status: 'waiting' }, orderBy: { seq: 'asc' }, take: THREAD_QUEUED_INPUT_LIMIT,
      include: { images: WAITING_IMAGES_INCLUDE },
    });
    return waitingBatch(rows);
  }

  /**
   * thread-steer US-004: the lead author's own send checks on the batch. `turnRunning` is not a refusal here — it means
   * a turn got in flight meanwhile, and the next check starts the batch — while every other answer (or a refusal thrown
   * by the live-session ownership check or the served check) becomes the key the batch's messages store.
   */
  private async waitingBatchRefusal(
    thread: Prisma.ChatThreadGetPayload<object>,
    job: { id: string; state: string; runnerId: string | null; leaseEpoch: number; requestedById: string; requestedByType: string; threadTurn?: { action: string } | null } | null,
    batch: { messages: WaitingMessageRow[] },
    assertServed?: (need: ThreadServeNeed) => Promise<void>,
  ): Promise<{ kind: 'ready' } | { kind: 'inFlight' } | { kind: 'refused'; errorKey: string }> {
    const { refusal } = await this.sendRefusalFor(thread, job);
    if (refusal === 'turnRunning') return { kind: 'inFlight' };
    if (refusal !== null) return { kind: 'refused', errorKey: this.refusalKey(refusal) };
    const lead = batch.messages[0];
    if (!lead) return { kind: 'ready' };
    // The dispatched `THREAD_INPUT` carries the lead's images *and* every joined message's, so the image rule is
    // judged on the whole selected batch: a text-only lead must not hide a joined message's image.
    const hasImages = batch.messages.some((message) => message.images.length > 0);
    try {
      this.assertOwnLiveSession(job, lead.authorUserId ?? '', authorTypeOf(lead));
      const need = this.waitingServeNeed(thread, job, hasImages);
      if (assertServed && need !== null) await assertServed(need);
    } catch (error) {
      const errorKey = refusalKeyOf(error);
      if (errorKey === null) throw error;
      return { kind: 'refused', errorKey };
    }
    return { kind: 'ready' };
  }

  /**
   * thread-steer US-004: what the batch's turn needs from the fleet, judged as a send judges it. A batch carrying
   * images needs a runner that can receive them — judged on the live session's own runner alone when the turn feeds
   * one, because that session keeps running on a runner an admin has since disabled — and a batch that would queue a
   * new turn needs an enabled runner that hosts the thread at all.
   */
  private waitingServeNeed(thread: Prisma.ChatThreadGetPayload<object>, job: { state: string; runnerId: string | null } | null, hasImages: boolean): ThreadServeNeed | null {
    const feedsLiveSession = job?.state === FleetJobState.RUNNING && Boolean(job.runnerId);
    if (!hasImages && feedsLiveSession) return null;
    const { enabledOnly, ...need } = serveNeedOf(thread);
    if (!hasImages) return { ...need, enabledOnly };
    return feedsLiveSession ? { ...need, images: true, runnerId: job?.runnerId ?? null } : { ...need, enabledOnly, images: true };
  }

  /**
   * thread-steer US-004: the batch's write and dispatch, under the locks `startWaitingTurn` holds. The lead becomes
   * `pending` (it starts the turn), and every joined message becomes `pending` with `batchLeadId` = the lead, so
   * whatever ends the lead ends them too. The dispatch is `sendMessage`'s own branch, so the notes, the command, the
   * job, the audit entry, placement and the runner wake all behave exactly as the lead's send would have.
   */
  private async startWaitingBatch(
    thread: Prisma.ChatThreadGetPayload<object>,
    job: { id: string; state: string; runnerId: string | null; leaseEpoch: number } | null,
    batch: { messages: WaitingMessageRow[]; text: string },
    input: { repoContext?: string },
  ): Promise<{ kind: 'started'; changed: string[]; notifyRunnerId: string | null; placeJobId: string | null }> {
    const [lead, ...joined] = batch.messages;
    if (!lead) return { kind: 'started', changed: [], notifyRunnerId: null, placeJobId: null };
    // STEER-SEC-1: the turn runs as the lead's author, so their key is re-checked before anything is written. A throw
    // here rolls this transaction back and the caller's refusal path errors every message of the batch.
    await this.assertBatchAuthorMaySend(thread, lead);
    await this.prisma.client.chatMessage.updateMany({ where: { id: lead.id, status: 'waiting' }, data: { status: 'pending' } });
    if (joined.length > 0) {
      await this.prisma.client.chatMessage.updateMany({
        where: { id: { in: joined.map((message) => message.id) }, status: 'waiting' },
        data: { status: 'pending', batchLeadId: lead.id },
      });
    }
    const dispatched = await this.dispatchTurn({
      thread, job, message: this.mapMessage(lead), userText: batch.text,
      images: batch.messages.flatMap((message) => message.images).map(toThreadImageRef),
      repoContext: input.repoContext,
      requester: { id: lead.authorUserId ?? '', type: authorTypeOf(lead) },
      workspace: thread.kind === 'WORKSPACE',
    });
    return { kind: 'started', changed: batch.messages.map((message) => message.id), ...dispatched };
  }

  /**
   * STEER-SEC-1: the batch is dispatched as its lead's stored author — the turn's job names them as requester and its
   * tools check their keys — so the author's own send key is re-checked here, not the key of whoever happened to send
   * an earlier message. A role revoked, or a project they left, since the message was stored must not keep starting
   * turns for them.
   *
   * A project thread asks for `thread.message.send` in the project (the route's own key). A workspace thread asks for
   * `thread.workspace.message.send` *and* that the author is still the thread's creator: the workspace scope is the
   * creator's own thread, so an author who no longer owns it may not run a turn on it. The stored principal type is
   * part of the identity, exactly as the send rule reads it.
   *
   * Both questions are the key's, not a row's: `canHoldKey` answers a holder of `X` or `X.own` (the developer's
   * `thread.*.own`), which is what the route guard accepts before the service compares the row.
   */
  private async assertBatchAuthorMaySend(
    thread: { projectId: string; kind: string | null; createdById: string; createdByType: string | null },
    lead: { authorUserId: string | null; authorType?: string | null },
  ): Promise<void> {
    const author: PrincipalRef | null = lead.authorUserId === null ? null : { type: authorTypeOf(lead), id: lead.authorUserId };
    const allowed = author !== null && await this.batchAuthorHoldsSend(thread, author);
    if (!allowed) throw new ForbiddenAppException({}, 'permissions');
  }

  private async batchAuthorHoldsSend(
    thread: { projectId: string; kind: string | null; createdById: string; createdByType: string | null },
    author: PrincipalRef,
  ): Promise<boolean> {
    if (mapThreadKind(thread.kind) !== 'WORKSPACE') {
      return this.permissions.canHoldKey(author, 'thread.message.send', { projectId: thread.projectId });
    }
    if (thread.createdById !== author.id || (thread.createdByType ?? 'USER') !== author.type) return false;
    return this.permissions.canHoldKey(author, 'thread.workspace.message.send', { projectId: thread.projectId });
  }

  /**
   * thread-steer US-004: the live events a batch change owes an open page — one `message` per changed message and one
   * `thread` — published after the transaction that changed them committed, the shape `ThreadJobEffects.onJobEnded`
   * returns.
   */
  private publishWaitingEvents(threadId: string, messageIds: readonly string[]): void {
    if (messageIds.length === 0) return;
    const at = new Date().toISOString();
    for (const messageId of messageIds) this.threadEvents.publish({ id: randomUUID(), type: 'message', threadId, messageId, at });
    this.threadEvents.publish({ id: randomUUID(), type: 'thread', threadId, at });
  }

  /**
   * thread-steer US-004: the dispatch branch `sendMessage` and `startWaitingTurn` share. The turn's message row exists;
   * this hands it to the thread's live session as one `THREAD_INPUT`, or creates the SESSION job that starts one.
   * Caller holds the thread and job locks and is inside the transaction the command or the job commits with.
   *
   * `userText` is the message's own text (a batch's joined text): the outcome notes are delivered here, once, and the
   * stored messages keep their plain content — a new job rebuilds the hand-off from `deliveredMessageId` (2aw-D3/D4).
   */
  private async dispatchTurn(input: {
    thread: Prisma.ChatThreadGetPayload<object>;
    job: { id: string; state: string; runnerId: string | null; leaseEpoch: number } | null;
    message: ChatMessageRecord;
    userText: string;
    images: readonly ThreadImageRef[];
    repoContext: string | undefined;
    requester: { id: string; type: ActorType };
    workspace: boolean;
  }): Promise<{ message: ChatMessageRecord; jobId: string | null; notifyRunnerId: string | null; placeJobId: string | null }> {
    const auditKey = threadAuditKey('message', input.workspace);
    const handoffText = await this.deliverOutcomeNotes(input.thread.id, input.message.id, input.userText);
    // The refusal gate passed, so a RUNNING job here is a live session with no turn in flight.
    if (input.job?.state === FleetJobState.RUNNING && input.job.runnerId) {
      await this.jobs.createCommand({
        runnerId: input.job.runnerId, jobId: input.job.id, type: FleetCommandType.THREAD_INPUT, leaseEpoch: input.job.leaseEpoch,
        payload: { messageId: input.message.id, text: handoffText, ...(input.images.length > 0 ? { images: [...input.images] } : {}) },
      });
      await this.audit.record({ key: auditKey, resourceType: 'thread', resourceId: input.thread.id, projectId: input.thread.projectId, summary: `message ${input.message.id}` });
      return { message: input.message, jobId: null, notifyRunnerId: input.job.runnerId, placeJobId: null };
    }
    const job = await this.createThreadJob(input.thread, 'SESSION', input.message, input.repoContext, input.requester);
    await this.prisma.client.chatMessage.update({ where: { id: input.message.id }, data: { jobId: job.id, turnId: job.id } });
    await this.jobs.appendEvent(job.id, { leaseEpoch: 0, runnerSeq: null, type: 'state', payload: { from: null, to: 'QUEUED', by: 'server', reason: null } });
    // The job names where it runs: a PROJECT thread's job carries the anchor repo, not the thread's null repo fields.
    await this.activity.record({ actorType: 'USER', actorId: input.requester.id, action: 'job.dispatched', entityType: 'job', entityId: job.id, jobId: job.id,
      projectId: input.thread.projectId, responsibleUserId: input.requester.id, payload: { repoId: job.repoId, feature: `thread-${input.thread.id}`, command: 'THREAD', ref: job.ref } });
    await this.audit.record({ key: auditKey, resourceType: 'thread', resourceId: input.thread.id, projectId: input.thread.projectId, summary: `message ${input.message.id}, job ${job.id}` });
    return { message: { ...input.message, jobId: job.id, turnId: job.id }, jobId: job.id, notifyRunnerId: null, placeJobId: job.id };
  }

  /**
   * 2aw-D3: the outcome hand-off, which thread-pipeline-awareness US-005 widens to the outcome ledger. This thread's
   * undelivered terminal actions are read in age order, at most `MAX_DELIVERED_NOTES` of them, then its undelivered
   * `ThreadOutcome` rows for whatever the action links left of that cap (US-005); the action notes (`outcomeNote`)
   * followed by the outcome rows' own text are folded into the byte-bounded delivery text (`deliveryText`), and each
   * table marks the prefix of its own rows that was delivered, on this message, in one update. A note is therefore
   * handed over exactly once: a new-turn job rebuilds the same text from `deliveredMessageId` (2aw-D4), and a send
   * that never reaches this point — a duplicate `clientMessageId`, a refusal — delivers nothing. Answers the text the
   * runner path carries: `userText` itself when no note fits or none is undelivered.
   */
  private async deliverOutcomeNotes(threadId: string, messageId: string, userText: string): Promise<string> {
    const links = await this.prisma.client.assistantActionRequest.findMany({
      where: { threadId, deliveredAt: null, request: { status: { in: [...DELIVERABLE_STATUSES] } } },
      orderBy: [{ createdAt: 'asc' }, { requestId: 'asc' }],
      take: MAX_DELIVERED_NOTES,
      select: { requestId: true, tool: true, request: { select: { status: true, result: true } } },
    });
    const actionNotes = links.map((link) => requestOutcomeNote({
      requestId: link.requestId,
      tool: link.tool,
      status: link.request.status as (typeof DELIVERABLE_STATUSES)[number],
      result: link.request.result,
    }));
    // A full cap of action links leaves no room for a ledger row, so the outcome read is skipped: an empty `take`
    // says the same thing without asking the database.
    const outcomes = links.length >= MAX_DELIVERED_NOTES ? [] : await this.prisma.client.threadOutcome.findMany({
      where: { threadId, deliveredAt: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: MAX_DELIVERED_NOTES - links.length,
      select: { id: true, content: true },
    });
    const notes = [...actionNotes, ...outcomes.map((outcome) => outcome.content)];
    const { text, delivered } = deliveryText(notes, userText, THREAD_LIMITS.messageMaxBytes);
    // The delivered count is a prefix of the concatenated list: the action links first, then the ledger rows.
    const deliveredLinks = Math.min(delivered, links.length);
    const deliveredOutcomes = delivered - deliveredLinks;
    const at = new Date();
    if (deliveredLinks > 0) {
      await this.prisma.client.assistantActionRequest.updateMany({
        where: { requestId: { in: links.slice(0, deliveredLinks).map((link) => link.requestId) }, deliveredAt: null },
        data: { deliveredAt: at, deliveredMessageId: messageId },
      });
    }
    if (deliveredOutcomes > 0) {
      await this.prisma.client.threadOutcome.updateMany({
        where: { id: { in: outcomes.slice(0, deliveredOutcomes).map((outcome) => outcome.id) }, deliveredAt: null },
        data: { deliveredAt: at, deliveredMessageId: messageId },
      });
    }
    return text;
  }

  /** thread-steer US-002: the queued input of a thread — how many messages hold it, and whether one is `waiting`. */
  private async queuedInput(threadId: string): Promise<{ count: number; hasWaiting: boolean }> {
    const [count, waiting] = await Promise.all([
      this.prisma.client.chatMessage.count({ where: { threadId, status: { in: [...THREAD_QUEUED_INPUT_STATUSES] } } }),
      this.prisma.client.chatMessage.findFirst({ where: { threadId, status: 'waiting' }, select: { id: true } }),
    ]);
    return { count, hasWaiting: waiting !== null };
  }

  /**
   * thread-steer US-002: how a send that must not start a turn right now is stored — `steering` when the turn that is
   * running can take it, `waiting` when it cannot — or 409 `threads.inputQueueFull` past the queue cap. Reads only: the
   * caller writes the status and, for a steer, the command. Runs under the thread and job locks.
   */
  private async queuedInputStatus(
    thread: { backend: unknown },
    job: { id: string; state: string; runnerId: string | null } | null,
    queued: { count: number; hasWaiting: boolean },
    send: { hasImages: boolean; openTurn: boolean; closeRequested: boolean },
  ): Promise<'steering' | 'waiting'> {
    if (queued.count >= THREAD_QUEUED_INPUT_LIMIT) throw new ConflictAppException({}, 'threads.inputQueueFull');
    const steers = steersRunningTurn({
      backendKind: backendKindOf(thread.backend),
      hasImages: send.hasImages,
      openTurn: send.openTurn,
      job: job ? { state: job.state, hasRunner: Boolean(job.runnerId), closeRequested: send.closeRequested } : null,
      runnerSteers: job?.runnerId ? await this.runnerSteers(job.runnerId) : false,
      hasWaiting: queued.hasWaiting,
    });
    return steers ? 'steering' : 'waiting';
  }

  /** thread-steer US-002: whether the job's runner advertised `threadSteer` (untrusted input, so exactly `true`). */
  private async runnerSteers(runnerId: string): Promise<boolean> {
    const runner = await this.prisma.client.runner.findUnique({ where: { id: runnerId }, select: { capabilities: true } });
    return (runner?.capabilities as { threadSteer?: unknown } | null)?.threadSteer === true;
  }

  /** The facts `sendRefusal` judges, read under the thread and job locks. Writes nothing.
   *
   * thread-steer US-002: `countQueued` also counts a `steering` or `waiting` message as a turn in flight, so an action
   * that must not run between a turn and its queued follow-up (mode change, publish) sees it. Sends leave it off: for
   * them queued input is not a refusal, and `sendMessage` applies the steer rule on the facts returned here.
   */
  private async sendRefusalFor(
    thread: { id: string; kind?: string; status: string; costUsd: Prisma.Decimal; estimatedCostUsd: Prisma.Decimal | null; maxCostUsd: Prisma.Decimal; runnerId: string | null; projectId: string; repoId: string | null },
    job: { id: string; state: string; leaseEpoch: number } | null,
    options: { countQueued?: boolean } = {},
  ): Promise<SendRefusalResult> {
    // PROJECT and WORKSPACE threads own no repo, so their budget gate uses the home project's anchor (S5b-R13);
    // a project without a fleet repo gates no repo scope at all. The missing anchor is not a send refusal (US-004).
    const gateRepoId = mapThreadKind(thread.kind) !== 'REPO' ? (await this.anchorRepoFor(thread.projectId))?.id ?? null : thread.repoId;
    const pauses = await this.budgets.snapshot(new Date());
    const pausedPolicy = pauses.match(jobGateKeys({ projectId: thread.projectId, repoId: gateRepoId, pinnedRunnerId: thread.runnerId }));
    const runnerRow = thread.runnerId ? await this.prisma.client.runner.findUnique({ where: { id: thread.runnerId }, select: { lastSeenAt: true, protocolVersion: true } }) : null;
    const closeCommand = job ? await this.prisma.client.fleetCommand.findFirst({ where: effectiveCloseWhere(job.id, job.leaseEpoch), select: { id: true } }) : null;
    const [openTurn, queuedInput] = await Promise.all([
      this.prisma.client.chatMessage.findFirst({ where: { threadId: thread.id, status: { in: [...THREAD_OPEN_MESSAGE_STATUSES] } }, select: { id: true } }),
      options.countQueued
        ? this.prisma.client.chatMessage.findFirst({ where: { threadId: thread.id, status: { in: [...THREAD_QUEUED_INPUT_STATUSES] } }, select: { id: true } })
        : null,
    ]);
    const refusal = sendRefusal({
      threadsEnabled: this.config.threadsEnabled,
      status: thread.status, costUsd: thread.costUsd, estimatedCostUsd: thread.estimatedCostUsd, maxCostUsd: thread.maxCostUsd,
      pausedPolicy,
      runner: runnerRow ? { online: isRunnerOnline(runnerRow.lastSeenAt, new Date(), this.config.runnerOfflineSec), protocolVersion: runnerRow.protocolVersion } : null,
      job: job ? { state: job.state, closeRequested: closeCommand !== null } : null,
      turnInFlight: openTurn !== null || queuedInput !== null,
    });
    const facts = { openTurn: openTurn !== null, closeRequested: closeCommand !== null };
    if (refusal === 'budgetPaused' && pausedPolicy) return { refusal: 'budgetPaused', pausedPolicy, ...facts };
    return { refusal, pausedPolicy: null, ...facts };
  }

  private refusalException(refusal: Exclude<ThreadSendRefusal, 'budgetPaused'>): Error {
    return new ConflictAppException({}, this.refusalKey(refusal));
  }

  /**
   * thread-steer US-004: the i18n key a refusal answers with — what `refusalException` throws, and what a waiting batch
   * that is refused for good stores on its messages. `budgetPaused` carries its policy in the thrown exception, so the
   * stored key is the exception's own.
   */
  private refusalKey(refusal: ThreadSendRefusal): string {
    switch (refusal) {
      case 'disabled': return 'threads.disabled';
      case 'archived': return 'threads.archived';
      case 'costCap': return 'threads.costCap';
      case 'budgetPaused': return 'fleet.budgetPaused';
      case 'runnerOffline': return 'threads.runnerOffline';
      case 'runnerOutdated': return 'threads.runnerOutdated';
      case 'closing': return 'threads.closing';
      case 'turnRunning': return 'threads.turnRunning';
      case 'inputQueueFull': return 'threads.inputQueueFull';
    }
  }

  private async activeThreadJob(threadId: string) {
    const job = await this.prisma.client.fleetJob.findFirst({
      where: { threadId, state: { in: [...ACTIVE_STATES] } },
      orderBy: [{ queuedAt: 'desc' }, { id: 'desc' }],
      include: { threadTurn: { select: { action: true } } },
    });
    return job ? { ...job, action: job.threadTurn?.action ?? null } : null;
  }

  /**
   * Creates a thread's THREAD job and its turn. A REPO thread runs on its own repo and is told to draft the feature's
   * spec there; a PROJECT thread has no repo to check out, so its job lands on the project's anchor repo — bookkeeping
   * for placement, budgets, dashboards and activity (S5b-R13) — and is told it has no repository. A project with no
   * fleet repo cannot run one: 409 `threads.noFleetRepo`.
   *
   * `repoContext` is the repository section `ThreadsService` resolved before the transaction (1c-D1); only a SESSION
   * passes it, so a PUBLISH or DISCARD turn keeps today's instructions.
   *
   * `requester` is who asked for this turn (permissions P1 US-001): the message's sender, or the caller of `publish` or
   * `discard`. It is never the thread's creator — an agent may send into, publish or discard a thread a user created —
   * so the job's `requestedById`/`requestedByType` name the requester and every reader of them (outcome notifications,
   * PR attribution, `responsibleUserOf`) judges that principal.
   */
  private async threadPrBody(thread: Prisma.ChatThreadGetPayload<object>, publisherId: string): Promise<string> {
    const [project, user] = await Promise.all([
      // US-011 (PUBLISH-ENH-1): the koda link is the project's switch, read with the slug it renders from.
      this.prisma.client.project.findUnique({ where: { id: thread.projectId }, select: { slug: true, threadPrKodaLink: true } }),
      actorTypeFor(publisherId) === 'USER'
        ? this.prisma.client.user.findUnique({ where: { id: publisherId }, select: { name: true } })
        : Promise.resolve(null),
    ]);
    return buildThreadPrBody({
      title: thread.title,
      publisherName: user?.name || publisherId,
      slug: project?.slug ?? '',
      threadId: thread.id,
      webPublicUrl: this.emailConfig.webPublicUrl,
      // A project row that is gone keeps the default: the link is what every body carried before the switch.
      linkKoda: project?.threadPrKodaLink ?? true,
    });
  }

  /**
   * branch fix M1: the conversation a fresh session's handoff carries (US-013), read newest first and only as far back
   * as the handoff can hold. One page at a time, stopping as soon as `moveHandoffFilled` says the budget is spent, so a
   * long thread costs the handoff's own limit instead of its whole transcript in one query. The page count is capped as
   * well: a thread whose newest messages are all tiny would otherwise be walked to its start.
   */
  private async moveHandoffMessages(threadId: string): Promise<MoveHandoffMessage[]> {
    const messages: MoveHandoffMessage[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < THREAD_MOVE_HANDOFF_MAX_PAGES; page += 1) {
      const rows = await this.prisma.client.chatMessage.findMany({
        where: { threadId, role: { in: ['user', 'assistant'] }, status: { in: ['complete', 'steered'] } },
        orderBy: { seq: 'desc' },
        take: THREAD_MOVE_HANDOFF_PAGE_SIZE,
        select: { id: true, role: true, status: true, content: true },
        ...(cursor === null ? {} : { cursor: { id: cursor }, skip: 1 }),
      });
      messages.push(...rows);
      if (rows.length < THREAD_MOVE_HANDOFF_PAGE_SIZE || moveHandoffFilled(messages)) return messages;
      const next = rows[rows.length - 1]?.id;
      if (next === undefined) return messages;
      cursor = next;
      if (page === THREAD_MOVE_HANDOFF_MAX_PAGES - 1) {
        this.logger.warn(`thread ${threadId} handoff read stopped after ${THREAD_MOVE_HANDOFF_MAX_PAGES} pages`);
      }
    }
    return messages;
  }

  private async createThreadJob(thread: Prisma.ChatThreadGetPayload<object>, action: ThreadAction, message: ChatMessageRecord | undefined, repoContext: string | undefined, requester: { id: string; type: ActorType }, publishPr?: { openPr: true; prBody: string }, worktree?: ThreadWorktreeRecord) {
    const skills = thread.skills as unknown as ThreadSkillSource[];
    const backend = thread.backend as unknown as ThreadBackend;
    const target = await this.jobTargetFor(worktree ? { ...thread, kind: 'REPO', repoId: worktree.repoId, baseRef: worktree.baseRef, feature: worktree.feature, specPath: worktree.specPath } : thread, repoContext);
    const previousSession = action === 'SESSION' ? await this.prisma.client.fleetThreadTurn.findFirst({ where: { threadId: thread.id, action: 'SESSION' }, select: { jobId: true } }) : null;
    const fresh = action === 'SESSION' && previousSession !== null && thread.runnerId === null;
    const instructions = fresh
      ? `${target.instructions}\n\n${buildMoveHandoff(await this.moveHandoffMessages(thread.id))}`
      : target.instructions;
    const remaining = new Prisma.Decimal(thread.maxCostUsd).minus(cappedSpendUsd(thread.costUsd, thread.estimatedCostUsd));
    let job;
    try {
      job = await this.jobs.createJob({
        projectId: thread.projectId, repoId: target.repoId, ref: target.ref, command: 'THREAD', threadId: thread.id,
        feature: `thread-${thread.id}`, planFrom: null, profiles: [], maxCostUsd: action === 'SESSION' ? remaining.toString() : '0', bashMode: 'raw',
        approvalTimeoutSec: DEFAULT_APPROVAL_TIMEOUT_SEC, selectorLabels: [], pinnedRunnerId: thread.runnerId,
        requestedById: requester.id, requestedByType: requester.type,
      });
    } catch (error) {
      if (error instanceof DuplicateActiveJobError) throw new ConflictAppException({}, action === 'SESSION' ? 'threads.turnRunning' : 'threads.busy');
      throw error;
    }
    await this.prisma.client.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId: thread.id, action, ...(worktree ? { repoId: worktree.repoId } : {}), initialMessageId: message?.id ?? null, instructions,
      backend: backend as Prisma.InputJsonValue, skills: skills as unknown as Prisma.InputJsonValue,
      mode: thread.mode,
      resume: action === 'SESSION' && previousSession !== null && !fresh,
      ...(action === 'PUBLISH' && publishPr ? { openPr: true, prBody: publishPr.prBody } : {}),
    } });
    return job;
  }

  /** Job bookkeeping uses the thread's own repo, or the home anchor for PROJECT/WORKSPACE; only REPO gets a checkout. */
  private async jobTargetFor(thread: Prisma.ChatThreadGetPayload<object>, repoContext?: string): Promise<{ repoId: string; ref: string; instructions: string }> {
    const skills = thread.skills as unknown as ThreadSkillSource[];
    if (mapThreadKind(thread.kind) === 'WORKSPACE') {
      const anchor = await this.anchorRepoFor(thread.projectId);
      if (!anchor) throw new ConflictAppException({}, 'threads.noFleetRepo');
      return { repoId: anchor.id, ref: anchor.defaultBranch, instructions: buildWorkspaceThreadInstructions({ skills }) };
    }
    if (mapThreadKind(thread.kind) === 'PROJECT') {
      const anchor = await this.anchorRepoFor(thread.projectId);
      if (!anchor) throw new ConflictAppException({}, 'threads.noFleetRepo');
      const project = await this.prisma.client.project.findUnique({ where: { id: thread.projectId }, select: { slug: true, brief: true } });
      if (!project) throw new NotFoundAppException({}, 'projects');
      const aggregate = await this.prisma.client.chatThread.findUniqueOrThrow({
        where: { id: thread.id },
        select: { worktrees: {
          // worktree-cleanup US-004: a removed checkout is history; the session is told only of the live ones.
          where: { removedAt: null },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { feature: true, repo: { select: { owner: true, name: true } } },
        } },
      });
      return { repoId: anchor.id, ref: anchor.defaultBranch, instructions: buildProjectThreadInstructions({ project: project.slug, skills, mode: (thread.mode ?? 'read') as ThreadMode,
        worktrees: aggregate.worktrees.map(w => ({ ...w.repo, feature: w.feature })), brief: this.briefBlock(project.brief, repoContext) }) };
    }
    const { repoId, baseRef, feature, specPath } = thread;
    if (repoId === null || baseRef === null || feature === null || specPath === null) throw new Error('REPO thread is missing creation fields');
    const repo = await this.prisma.client.fleetRepo.findUnique({ where: { id: repoId }, select: { owner: true, name: true } });
    if (!repo) throw new NotFoundAppException({}, 'fleet.repos');
    return { repoId, ref: baseRef, instructions: buildThreadInstructions({ repo: `${repo.owner}/${repo.name}`, baseRef, feature, specPath, skills, mode: (thread.mode ?? 'read') as ThreadMode, brief: await this.readBriefBlock(thread.projectId, repoContext) }) };
  }

  /**
   * The L0 brief block of a turn that carries a repository context section (1c-D1): the project's brief and the
   * section, rendered here, inside the transaction — the brief is a database read. A turn without a section (a
   * PUBLISH or DISCARD job) gets no block, so its instructions are exactly as before.
   */
  private briefBlock(brief: string | null, repoContext: string | undefined): string | undefined {
    return repoContext === undefined ? undefined : renderBriefBlock({ brief, repoContext });
  }

  /** The block for a REPO thread, whose project row is not read for anything else: no section, no brief read. */
  private async readBriefBlock(projectId: string, repoContext: string | undefined): Promise<string | undefined> {
    if (repoContext === undefined) return undefined;
    const project = await this.prisma.client.project.findUnique({ where: { id: projectId }, select: { brief: true } });
    return this.briefBlock(project?.brief ?? null, repoContext);
  }

  /**
   * The project's anchor repo (S5b-R13), with the same rule as `IFleetRepoRepository.findAnchor`: the oldest repo by
   * `createdAt`, ties broken by the smallest `id`. The anchor is bookkeeping only — placement, budget keys, dashboards
   * and activity — and the runner neither clones nor fetches it.
   */
  private anchorRepoFor(projectId: string) {
    return this.prisma.client.fleetRepo.findFirst({
      where: { projectId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, defaultBranch: true },
    });
  }

  private async currentThreadJob(threadId: string) {
    return this.prisma.client.fleetJob.findFirst({
      where: { threadId, command: 'THREAD', state: { notIn: TERMINAL_JOB_STATES } },
      orderBy: [{ queuedAt: 'desc' }, { id: 'desc' }],
      // Permissions P1 US-002: the requester and the turn's action decide whether this is a live session someone
      // else started, which input-bearing calls must not steer.
      select: {
        id: true, projectId: true, state: true, runnerId: true, leaseEpoch: true, requestedById: true, requestedByType: true,
        threadTurn: { select: { action: true } },
      },
    });
  }

  /**
   * Permissions P1 US-002: a live session belongs to its requester. Input that steers a running turn — a message,
   * an answer, an in-session publish — must come from the principal that started it, because that turn's tools check
   * its keys and its writes are recorded as its own. A job with no turn, or a turn that is not a SESSION, is not a
   * live session for this rule, and stop/end-session carry no input and are not checked. The refusal is 409
   * `threads.sessionOtherPrincipal`: the sender ends the session first (`end-session`, which an any-row holder may do).
   */
  private assertOwnLiveSession(
    job: { state: string; requestedById: string; requestedByType: string; threadTurn?: { action: string } | null } | null,
    actorId: string,
    actorType: ActorType = actorTypeFor(actorId),
  ): void {
    if (!job || job.state !== 'RUNNING' || job.threadTurn?.action !== 'SESSION') return;
    // The type is compared too: the action context says which principal the id names in this request — or, when a
    // listener asks, the stored author type of the message being started (thread-steer US-004).
    if (job.requestedById === actorId && job.requestedByType === actorType) return;
    throw new ConflictAppException({}, 'threads.sessionOtherPrincipal');
  }

  /**
   * Strips the fold-internal columns (`threadId`, `streamRound`, `streamRoundStart`) that never leave the API.
   *
   * thread-images US-005: a row read without its `images` relation (a stub, or a write that returns no include) maps
   * to `images: []`, and one read with it lists the images in `position` order.
   *
   * thread-mcp-composer US-006: `inputExpansion` is the notes an `input_expanded` line stored on this message; a row
   * no such line named (every row written before the column existed included) answers `null`, never `undefined`, so
   * every message read carries the field.
   */
  private mapMessage(row: Prisma.ChatMessageGetPayload<object> & { images?: readonly MessageImageRow[] }): ChatMessageRecord {
    const { threadId: _threadId, streamRound: _streamRound, streamRoundStart: _streamRoundStart, images, ...message } = row;
    return {
      ...message, costUsd: row.costUsd?.toString() ?? null, images: (images ?? []).map(toMessageImage),
      inputExpansion: (row.inputExpansion as unknown as ChatMessageInputExpansion | null) ?? null,
    };
  }

  private mapThread(
    row: Prisma.ChatThreadGetPayload<object> & { project?: { slug: string; name: string }; ticket: ThreadTicketRow | null; worktrees?: ThreadWorktreeRow[] },
    activeJob: { id: string; state: string; requestedByType: string; requestedById: string } | null,
    options: { omitMcpCatalog?: boolean; mockSets: ReadonlyMap<string, string> | null; uiImpacts: ReadonlyMap<string, SpecUiImpact | null>; unnamedMocks?: ReadonlyMap<string, string[]> },
  ): ChatThreadRecord {
    const storedSession = (row.session as unknown as ThreadSession | null) ?? null;
    const session = options.omitMcpCatalog && storedSession?.mcpCatalog !== undefined
      ? (({ mcpCatalog: _mcpCatalog, ...rest }) => rest)(storedSession)
      : storedSession;
    return {
      mode: (row.mode ?? 'read') as ThreadMode,
      id: row.id, kind: mapThreadKind(row.kind), projectId: row.projectId,
      ...(row.project ? { homeProject: row.project } : {}),
      repoId: row.repoId, baseRef: row.baseRef, feature: row.feature,
      title: row.title,
      // ticket-spec-step US-001: a soft-deleted ticket reads as no ticket, so a page never links a ticket the project
      // has already removed from its lists.
      ticket: row.ticket && row.ticket.deletedAt === null
        ? { id: row.ticket.id, ref: `${row.ticket.project.key}-${row.ticket.number}`, title: row.ticket.title, status: row.ticket.status }
        : null,
      createdById: row.createdById, createdByType: row.createdByType as 'USER' | 'AGENT', runnerId: row.runnerId,
      backend: row.backend as unknown as ThreadBackend, status: row.status, archivedAt: row.archivedAt,
      movedAt: row.movedAt ?? null, movedAfterSeq: row.movedAfterSeq ?? null,
      skills: row.skills as unknown as ThreadSkillSource[], maxCostUsd: row.maxCostUsd.toString(),
      costUsd: row.costUsd.toString(), estimatedCostUsd: row.estimatedCostUsd?.toString() ?? null, tokens: row.tokens, specPath: row.specPath,
      pendingQuestion: row.pendingQuestion, session,
      // thread-todo US-003: the agent's current list, read on every thread read (the detail and the list both).
      todos: readThreadTodos(row.todos),
      pendingApprovals: readPendingApprovals(row.pendingApprovals),
      lastActivityAt: row.lastActivityAt, createdAt: row.createdAt,
      activeJob: activeJob && { id: activeJob.id, state: activeJob.state, requesterUserId: activeJob.requestedByType === 'USER' ? activeJob.requestedById : null },
      preApproval: (row.preApproval as unknown as ThreadPreApproval | null) ?? null,
      // thread-grow-in-place US-002: every thread read loads its worktrees in the same query (`THREAD_WITH_WORKTREES`),
      // so this stays synchronous; a row read without the include maps to no worktrees rather than failing.
      worktrees: (row.worktrees ?? []).map((worktree) => mapThreadWorktree(
        worktree, options.mockSets?.get(worktree.repoId) ?? null, options.uiImpacts.get(worktree.id) ?? null,
        options.unnamedMocks?.get(worktree.id) ?? [],
      )),
    };
  }
}
