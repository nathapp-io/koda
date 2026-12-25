import { withSlotHolders } from './queued-holders';
import { threadModeKey, validateThreadMode } from './thread-mode';
import { PermissionService } from '../../permissions/permission.service';
import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { bookkeeping } from '../../action-context/audit-coverage';
import { AfterCommitService } from '../../permissions/after-commit.service';
import { ConfigType } from '@nestjs/config';
import { ForbiddenAppException, NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { FLEET_CFG, fleetConfig } from '../../config/fleet.config';
import { isUniqueViolation } from '../../common/utils/prisma-errors';
import { SkillsService } from '../../skills/skills.service';
import { FLEET_REPO_REPOSITORY, type IFleetRepoRepository } from '../repos/domain/fleet-repo.domain';
import { CHAT_THREAD_REPOSITORY, resolveThreadWorktree, type ChatMessageRecord, type ChatThreadDetail, type ChatThreadHandoff, type ChatThreadRecord, type ChatThreadRepository, type FlowThreadRecord, type ThreadPreApproval, type ThreadPrContext, type ThreadPrReviewUpdate, type ThreadServeNeed, type ThreadListStatus, type ThreadListFilter } from './domain/chat-thread.domain';
import { isMaxCostUsd, validateCreateThread, type CreateThreadInput } from './thread-input';
import { validateImageIds } from './images/attach-images';
import { assertThreadServed } from './thread-backend-served';
import { ProjectBriefService } from './project-brief.service';
import type { AnswerQuestionDto, SendMessageDto } from './dto/thread.dto';
import type { PlanThreadDto, RunThreadDto } from './dto/thread-handoff.dto';
import { THREAD_HANDOFF_DEFAULT_MAX_COST_USD } from './thread-handoff';
import { decisionPayload, validateAnswerRequestId, validateApprovalDecision, validateWebTrust } from './thread-decision';
import { FleetCommandType } from '../../common/enums';
import { FleetJobsService } from '../jobs/fleet-jobs.service';
import { FleetTicketsService, type TicketActor } from '../tickets/fleet-tickets.service';
import { cancelUnstartedTurn } from './thread-stop';
import { PlacementService } from '../jobs/placement.service';
import type { ThreadMode } from '../common/thread-jobs';

@Injectable()
export class ThreadsService {
  private readonly logger = new Logger(ThreadsService.name);

  constructor(
    @Inject(CHAT_THREAD_REPOSITORY) private readonly threads: ChatThreadRepository,
    @Inject(FLEET_REPO_REPOSITORY) private readonly repos: IFleetRepoRepository,
    private readonly skills: SkillsService,
    @Inject(FLEET_CFG) private readonly config: ConfigType<typeof fleetConfig>,
    private readonly fleetJobs: FleetJobsService,
    private readonly projectBrief: ProjectBriefService,
    private readonly afterCommit: AfterCommitService,
    private readonly permissions: PermissionService,
    private readonly placement: PlacementService,
    /**
     * ticket-spec-step US-001: the create-time ticket lookup. Appended last so every existing positional construction
     * keeps its meaning; the module imports FleetTicketsModule (FleetJobsModule does not re-export the service).
     */
    private readonly fleetTickets: FleetTicketsService,
  ) {}

  /** Check before opening approval and again at execution: approval never substitutes for possession of the mode key. */
  async assertModeAllowed(projectId: string, principal: KodaPrincipal, mode: ThreadMode): Promise<void> {
    if (mode !== 'read' && !(await this.permissions.can(principal, `thread.mode.${mode}`, { projectId })).allowed) {
      throw new ForbiddenAppException({}, 'permissions');
    }
  }

  /**
   * #399, US-001 (#424): refuses (409) a thread no enabled thread-capable runner can host — its backend, its kind's
   * hosting capability or its mode's capability. The route asks before its approval gate.
   */
  async assertThreadServed(need: ThreadServeNeed): Promise<void> {
    await assertThreadServed(this.threads, need);
  }

  /**
   * US-001 (#424): a mode change to `ask`/`full` needs a runner that can host that mode. The thread's own runner is
   * judged when it has one, because every later turn is pinned to it; a thread that has not run yet is judged
   * against the fleet. `read` is never refused by this check.
   *
   * thread-grow-in-place US-008: a PROJECT thread is judged like a REPO thread, and its worktree count goes with the
   * need because a PROJECT thread needs a runner that can drive its worktrees.
   */
  async assertModeServed(projectId: string, threadId: string, mode: ThreadMode): Promise<void> {
    if (mode === 'read') return;
    const thread = await this.threads.get({ kind: 'project', projectId }, threadId);
    if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
    await assertThreadServed(this.threads, { backend: thread.backend, kind: thread.kind, mode, runnerId: thread.runnerId, modesOnly: true, worktreeCount: thread.worktrees.length });
  }

  async create(projectId: string, principal: KodaPrincipal, input: CreateThreadInput): Promise<ChatThreadRecord> {
    if (!this.config.threadsEnabled) throw new ConflictAppException({}, 'threads.disabled');
    const normalized = validateCreateThread(input, input.baseRef ?? 'main');
    // thread-grow-in-place US-008: a PROJECT thread's mode needs its key like a REPO thread's.
    await this.assertModeAllowed(projectId, principal, normalized.mode);
    const userId = principal.id;
    // S5b-R3: a PROJECT thread has no repo, worktree or feature. The anchor repo is bookkeeping only (S5b-R13).
    if (normalized.kind === 'PROJECT') {
      const anchor = await this.repos.findAnchor(projectId);
      if (!anchor) throw new ConflictAppException({}, 'threads.noFleetRepo');
      // #399, US-001, again at execution: the fleet may have changed. US-008: judged in the thread's own mode.
      await this.assertThreadServed({ backend: normalized.backend, kind: 'PROJECT', mode: normalized.mode });
      const skills = await this.skills.snapshotForProject(projectId);
      return this.threads.create({ kind: 'PROJECT', mode: normalized.mode, projectId, repoId: null, baseRef: null, feature: null, title: normalized.title, createdById: userId, backend: normalized.backend, skills, maxCostUsd: normalized.maxCostUsd, ticketId: null });
    }
    const repo = await this.repos.findById(normalized.repoId);
    if (!repo || repo.projectId !== projectId) throw new NotFoundAppException({}, 'fleet.repos');
    // #399, US-001, again at execution: the fleet may have changed.
    await this.assertThreadServed({ backend: normalized.backend, kind: 'REPO', mode: normalized.mode });
    // Today's two-pass flow: the repo's own default branch replaces the placeholder of the first pass.
    const resolved = validateCreateThread({ ...input, kind: 'REPO' }, repo.defaultBranch);
    // ticket-spec-step US-001: the ticket is resolved before the thread is written, through the same lookup a dispatch
    // uses — so an unknown, deleted, CLOSED or REJECTED ticket answers its 400 and no thread is created.
    const ticketId = resolved.ticketRef === null ? null : (await this.fleetTickets.resolveForDispatch(projectId, [resolved.ticketRef]))[0]?.id ?? null;
    const skills = await this.skills.snapshotForProject(projectId);
    try {
      return await this.threads.create({ kind: 'REPO', mode: resolved.mode, projectId, repoId: repo.id, baseRef: resolved.baseRef, feature: resolved.feature, title: resolved.title, createdById: userId, backend: resolved.backend, skills, maxCostUsd: resolved.maxCostUsd, ticketId });
    } catch (error) {
      if (isUniqueViolation(error, 'repo_feature')) throw new ConflictAppException({ feature: resolved.feature }, 'threads.featureTaken');
      throw error;
    }
  }

  async list(projectId: string, status: ThreadListStatus | undefined, skip: number, take: number, filter?: ThreadListFilter): Promise<{ items: ChatThreadRecord[]; threadsEnabled: boolean }> {
    return { items: await this.threads.list({ kind: 'project', projectId }, status, skip, take, filter), threadsEnabled: this.config.threadsEnabled };
  }
  async get(projectId: string, id: string): Promise<ChatThreadDetail> {
    const scope = { kind: 'project', projectId } as const;
    const result = await this.threads.get(scope, id, { mockRefs: true });
    if (!result) throw new NotFoundAppException({}, 'threads.notFound');
    // branch fix M1: every worktree's handoff comes from one bounded read, never one query per worktree.
    const repoIds = result.worktrees.map((row) => row.repoId);
    const [sendRefusal, worktreeHandoffs, pendingActions, queuedTurn, publishPrSupported, movable, ticketOpenPr] = await Promise.all([
      this.threads.sendRefusalOf(projectId, result),
      repoIds.length === 0 ? Promise.resolve(new Map<string, ChatThreadHandoff>()) : this.threads.handoffs(result.id, repoIds),
      this.threads.pendingActions(scope, result.id),
      result.activeJob?.state === 'QUEUED'
        ? this.placement.queuedVerdict(result.activeJob.id, new Date(), this.config.jobQueuedWarnSec)
        : Promise.resolve(null),
      this.threads.publishPrSupported(result), this.threads.movable(result), this.openTicketPr(result),
    ]);
    const worktrees = result.worktrees.map((row) => ({ ...row, handoff: worktreeHandoffs.get(row.repoId) ?? { plan: null, run: null } }));
    // The thread-level handoff is the one worktree's for a single-worktree thread, and nothing for any other.
    const handoff = worktrees.length === 1 ? worktrees[0].handoff : { plan: null, run: null };
    return { ...result, worktrees, sendRefusal, handoff, pendingActions, queuedTurn: await withSlotHolders(this.threads, scope, queuedTurn), publishPrSupported, movable, ticketOpenPr };
  }

  /**
   * ticket-spec-step US-002: the ticket's open VCS pull requests, counted with the same rule #231 applies to a
   * dispatch — a PR link whose state is null or not merged/closed, and only a `vcs`-sourced link, so a fleet-opened PR
   * never makes the page ask. A thread without a ticket (a soft-deleted ticket reads as one) asks nothing.
   */
  private async openTicketPr(thread: ChatThreadRecord): Promise<boolean> {
    if (thread.ticket == null) return false;
    return (await this.fleetTickets.findOpenVcsPrLinks([thread.ticket.id])).length > 0;
  }
  async messages(projectId: string, id: string, afterSeq: number, limit: number): Promise<{ items: ChatMessageRecord[] }> {
    const thread = await this.threads.get({ kind: 'project', projectId }, id);
    if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
    return { items: await this.threads.messages(thread.id, afterSeq, limit) };
  }

  /** Parent row lock for an existing flow's transition; no create-only eligibility guards.
   * Archived, disabled or runner-less threads must still allow their existing flow to stop.
   * The caller owns the transaction and takes the flow row lock next.
   */
  async lockForFlowTransition(projectId: string, threadId: string, repoId: string): Promise<FlowThreadRecord | null> {
    const thread = await this.threads.lockForFlow(projectId, threadId);
    if (!thread) return null;
    return { ...thread, publishedSha: thread.worktrees.find((worktree) => worktree.repoId === repoId)?.publishedSha ?? null };
  }

  async lockForFlow(projectId: string, threadId: string, repoId?: string): Promise<FlowThreadRecord> {
    const thread = await this.threads.lockForFlow(projectId, threadId);
    if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
    if (repoId === undefined ? thread.kind !== 'REPO' : thread.kind !== 'REPO' && thread.kind !== 'PROJECT') {
      throw new ConflictAppException({}, 'threads.notRepoThread');
    }
    const worktree = resolveThreadWorktree(thread.worktrees, repoId ?? thread.repoId ?? undefined);
    if (!this.config.threadsEnabled) throw new ConflictAppException({}, 'threads.disabled');
    if (thread.status === 'ARCHIVED') throw new ConflictAppException({}, 'threads.archived');
    if (!worktree.specPublished) throw new ConflictAppException({}, 'threads.notPublished');
    if (!thread.runnerId) throw new ConflictAppException({}, 'threads.runnerMissing');
    return { ...thread, publishedSha: worktree.publishedSha };
  }

  /** flow-setup-check: the repository a single flow of this thread would run on; null when it has none (the start refuses it). */
  async flowRepoId(projectId: string, threadId: string): Promise<string | null> {
    const thread = await this.threads.get({ kind: 'project', projectId }, threadId);
    return thread?.kind === 'REPO' ? thread.repoId : null;
  }

  /** mock-flow-checks: the mocks a flow started on this worktree can name (`ChatThreadRepository`). */
  committedMockSlugs(threadId: string, repoId: string): Promise<string[]> {
    return this.threads.committedMockSlugs(threadId, repoId);
  }

  /** mock-flow-checks: the text of the published spec of a worktree (`ChatThreadRepository`). */
  publishedSpecContent(threadId: string, repoId: string): Promise<string | null> {
    return this.threads.publishedSpecContent(threadId, repoId);
  }

  setPreApproval(projectId: string, threadId: string, userId: string, costCapUsd: string): Promise<ChatThreadRecord> {
    const preApproval: ThreadPreApproval = { userId, at: new Date().toISOString(), costCapUsd };
    return this.threads.setPreApproval(projectId, threadId, preApproval);
  }

  clearPreApproval(projectId: string, threadId: string): Promise<boolean> {
    return this.threads.clearPreApproval(projectId, threadId);
  }

  consumePreApproval(threadId: string): Promise<void> {
    return this.threads.consumePreApproval(threadId);
  }

  async updateCap(projectId: string, threadId: string, userId: string, value: unknown, canOperate = false): Promise<ChatThreadRecord> {
    if (!isMaxCostUsd(value)) throw new ValidationAppException({ reason: 'maxCostUsd' }, 'threads.input');
    return this.threads.updateCap({ kind: 'project', projectId }, threadId, userId, String(value), canOperate);
  }

  async changeMode(projectId: string, threadId: string, principal: KodaPrincipal, value: unknown): Promise<ChatThreadRecord> {
    const mode = validateThreadMode(value);
    if (principal.actorType === 'runner') throw new ForbiddenAppException({}, 'permissions');
    const thread = await this.threads.get({ kind: 'project', projectId }, threadId);
    if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
    // thread-grow-in-place US-008: a PROJECT thread takes any mode; a WORKSPACE thread stays read-only.
    if (thread.kind === 'WORKSPACE' && mode !== 'read') throw new ValidationAppException({ reason: 'mode' }, 'threads.input');
    const [anyRow, target] = await Promise.all([
      this.permissions.can(principal, 'thread.cap.update', { projectId }),
      this.permissions.can(principal, threadModeKey(mode), {
        projectId, resource: { createdBy: { id: thread.createdById, type: thread.createdByType ?? 'USER' } },
      }),
    ]);
    if (!target.allowed) throw new ForbiddenAppException({}, 'permissions');
    // US-001 (#424): a mode no runner can host is refused before the mode is stored.
    await this.assertModeServed(projectId, threadId, mode);
    return this.threads.changeMode(projectId, threadId, { id: principal.id, type: principal.actorType === 'agent' ? 'AGENT' : 'USER' }, mode, anyRow.allowed);
  }

  /** #428: a turn no runner has started is cancelled server-side; any other turn gets the runner's stop command. */
  async stop(projectId: string, threadId: string, userId: string, canOperate = false, expectedJobId?: string, expectedTurnId?: string): Promise<void> {
    const scope = { kind: 'project' as const, projectId };
    // A confirmed interruption targets a running session, never a replacement queued after confirmation.
    // The repository admits the thread's creator and refuses anyone else without `canOperate`: the creator
    // could already stop the same turn without confirmation, so no grant is required here (#655).
    if (expectedJobId) {
      return this.threads.command(scope, threadId, userId, FleetCommandType.THREAD_STOP_TURN, { expectedTurnId }, canOperate, expectedJobId);
    }
    const unstarted = await this.threads.unstartedTurnJob(scope, threadId, userId, canOperate);
    if (unstarted && await cancelUnstartedTurn(this.fleetJobs, userId, unstarted, { id: threadId, workspace: false })) return;
    return this.threads.command(scope, threadId, userId, FleetCommandType.THREAD_STOP_TURN, {}, canOperate);
  }

  async move(projectId: string, threadId: string, userId: string, canOperate = false): Promise<void> {
    const scope = { kind: 'project', projectId } as const;
    await this.threads.moveEligibility(scope, threadId, userId, canOperate);
    await this.threads.moveThread(scope, threadId, userId, canOperate, turn =>
      cancelUnstartedTurn(this.fleetJobs, userId, turn, { id: threadId, workspace: false },
        { action: 'end-session', summary: 'move cancelled the queued turn' }));
  }

  endSession(projectId: string, threadId: string, userId: string, canOperate = false): Promise<void> {
    return this.threads.command({ kind: 'project', projectId }, threadId, userId, FleetCommandType.THREAD_CLOSE, {}, canOperate);
  }

  async answer(projectId: string, threadId: string, userId: string, input: AnswerQuestionDto, canOperate = false): Promise<void> {
    if (typeof input.requestId !== 'string' || input.requestId.length < 1 || input.requestId.length > 128 || typeof input.text !== 'string' || input.text.length < 1 || Buffer.byteLength(input.text, 'utf8') > 32768) throw new ValidationAppException({ reason: 'answer' }, 'threads.input');
    return this.threads.command({ kind: 'project', projectId }, threadId, userId, FleetCommandType.THREAD_ANSWER, input, canOperate);
  }

  /** US-008: the same `THREAD_ANSWER` command as the text answer, carrying the decision for a pending approval. */
  async decide(projectId: string, threadId: string, userId: string, requestId: unknown, decision: unknown, canOperate = false, webTrust?: unknown): Promise<void> {
    const request = validateAnswerRequestId(requestId);
    const verdict = validateApprovalDecision(decision);
    const payload = decisionPayload(request, verdict, validateWebTrust(verdict, webTrust));
    return this.threads.command({ kind: 'project', projectId }, threadId, userId, FleetCommandType.THREAD_ANSWER, payload, canOperate);
  }

  /**
   * worktree-cleanup US-005: `force` is the caller's explicit acknowledgement of the archive warning — without it a
   * worktree holding unpublished work makes the repository refuse (409 `threads.archiveUnpublished`). Force bypasses
   * that refusal only: the creator/any-row permission check is decided the same way either way.
   */
  async archive(projectId: string, threadId: string, userId: string, canArchive: boolean, force = false): Promise<void> {
    const jobId = await this.threads.archive({ kind: 'project', projectId }, threadId, userId, canArchive, force);
    if (!jobId) return;
    const cancel = async () => {
      try { await this.fleetJobs.cancel(userId, projectId, jobId, true); }
      catch (error) {
        // The terminal transition may win after archive commits.
        if (!(error instanceof ConflictAppException)) throw error;
      }
    };
    // The archive is committed when deferred tasks run: cancellation cannot fail that commit.
    const deferred = () => cancel().catch((error: unknown) => this.logger.warn(`archive cancel of job ${jobId} failed: ${String(error)}`));
    if (!this.afterCommit.defer(deferred)) await cancel();
  }

  async plan(projectId: string, threadId: string, userId: string, input: PlanThreadDto, canOperate = false, ticketActor?: TicketActor): Promise<import('../jobs/dto/fleet-job.dto').DispatchResultDto> {
    const thread = await this.threads.get({ kind: 'project', projectId }, threadId);
    if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
    const worktree = resolveThreadWorktree(thread.worktrees, input.repoId);
    const { repoId, feature, specPath } = worktree;
    // Permissions P1 US-002: ownership comes from the keys — an any-row `thread.plan` holder plans another creator's
    // thread, and its own dispatch is the job's requester. A `.own` holder keeps the creator compare.
    if (!canOperate && thread.createdById !== userId) throw new ForbiddenAppException({}, 'permissions');
    if (!this.config.threadsEnabled) throw new ConflictAppException({}, 'threads.disabled');
    if (thread.status === 'ARCHIVED') throw new ConflictAppException({}, 'threads.archived');
    if (!worktree.specPublished) throw new ConflictAppException({}, 'threads.notPublished');
    if (!thread.runnerId) throw new ConflictAppException({}, 'threads.runnerMissing');
    const ticket = thread.ticket;
    const linkableTicket = ticket && ticket.status !== 'CLOSED' && ticket.status !== 'REJECTED' ? ticket : null;
    // US-003: the thread is recorded as the job's origin thread as well as its owner, so it hears how the job
    // ended — the origin link never binds the job to the thread the way `threadId` does.
    return this.fleetJobs.dispatch(userId, projectId, {
      repoId, command: 'PLAN', ref: `feat/${feature}`, feature,
      planFrom: specPath, profiles: input.profiles, maxCostUsd: input.maxCostUsd ?? THREAD_HANDOFF_DEFAULT_MAX_COST_USD,
      pinnedRunnerId: thread.runnerId ?? undefined,
      ...(linkableTicket ? { ticketRefs: [linkableTicket.ref] } : {}),
    }, { threadId, originThreadId: threadId, auditKey: 'thread.plan', ...(linkableTicket && ticketActor ? { ticketActor } : {}) });
  }

  /** US-007: dispatches the thread's RUN after its latest PLAN completed. Same gates and cap default as Plan. */
  async run(projectId: string, threadId: string, userId: string, input: RunThreadDto, canOperate = false, ticketActor?: TicketActor): Promise<import('../jobs/dto/fleet-job.dto').DispatchResultDto> {
    const thread = await this.threads.get({ kind: 'project', projectId }, threadId);
    if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
    const { repoId, feature } = resolveThreadWorktree(thread.worktrees, input.repoId);
    // Permissions P1 US-002: as Plan — the any-row `thread.run` holder runs another creator's thread as itself.
    if (!canOperate && thread.createdById !== userId) throw new ForbiddenAppException({}, 'permissions');
    if (!this.config.threadsEnabled) throw new ConflictAppException({}, 'threads.disabled');
    if (thread.status === 'ARCHIVED') throw new ConflictAppException({}, 'threads.archived');
    const { plan } = await this.threads.handoff(thread.id, repoId);
    if (plan?.state !== 'COMPLETED') throw new ConflictAppException({}, 'threads.notPlanned');
    if (!thread.runnerId) throw new ConflictAppException({}, 'threads.runnerMissing');
    const ticket = thread.ticket;
    const linkableTicket = ticket && ticket.status !== 'CLOSED' && ticket.status !== 'REJECTED' ? ticket : null;
    return this.fleetJobs.dispatch(userId, projectId, {
      repoId, command: 'RUN', ref: `feat/${feature}`, feature,
      profiles: input.profiles, maxCostUsd: input.maxCostUsd ?? THREAD_HANDOFF_DEFAULT_MAX_COST_USD,
      bashMode: input.bashMode, pinnedRunnerId: thread.runnerId ?? undefined,
      ...(linkableTicket ? { ticketRefs: [linkableTicket.ref] } : {}),
      ...(input.acknowledgeOpenPr === true ? { acknowledgeOpenPr: true } : {}),
    }, { threadId, originThreadId: threadId, auditKey: 'thread.run', ...(linkableTicket && ticketActor ? { ticketActor } : {}) });
  }

  publish(projectId: string, threadId: string, userId: string, canOperate = false, openPr = false, repoId?: string): Promise<{ jobId: string | null }> {
    return this.threads.publish(projectId, threadId, userId, canOperate, openPr, repoId);
  }

  /**
   * thread-publish-pr US-005: what dispatching a thread's first-PR review is built from — its project, the repo
   * with the auto-review settings a review runs with, and the principal that asked for the PR. Null when the
   * thread is gone. The listener asks this after the publish commits, never inside the ingest transaction.
   */
  prContext(threadId: string, repoId?: string): Promise<ThreadPrContext | null> {
    return this.threads.prContext(threadId, repoId);
  }

  /**
   * thread-publish-pr US-005: stores the review outcome on the thread — the dispatched job, or (US-006) the skip
   * reason. It is bookkeeping beside a job that already exists or was already refused, so it counts no write of
   * its own: the dispatch it follows records `system.thread-pr-review.dispatch`.
   */
  recordPrReview(threadId: string, update: ThreadPrReviewUpdate, repoId?: string): Promise<void> {
    return bookkeeping('fleet.thread-pr-bookkeeping', () => this.threads.recordPrReview(threadId, update, repoId));
  }

  discard(projectId: string, threadId: string, userId: string, canOperate = false, repoId?: string): Promise<{ jobId: string }> {
    return this.threads.discard(projectId, threadId, userId, canOperate, repoId);
  }

  /**
   * thread-steer US-005: the author — or, in a project thread, an any-row `thread.message.send` holder — removes one
   * of the thread's `waiting` messages. `canOperate` is that any-row grant, decided by the route command; the message's
   * own author is the row check the repository makes under the send's locks.
   */
  async discardMessage(projectId: string, threadId: string, messageId: string, userId: string, canOperate = false): Promise<{ message: ChatMessageRecord }> {
    return { message: await this.threads.discardMessage({ scope: { kind: 'project', projectId }, threadId, messageId, userId, canOperate }) };
  }

  /**
   * pre-release-fixes US-002: the threads whose oldest `waiting` message is at or before `olderThan`, oldest first and
   * at most `limit` — the work list `ThreadWaitingSweeper` walks. It reads what is stranded now, so a message a turn
   * took (or a batch that started) since the last tick is not in it.
   */
  staleWaitingThreadIds(olderThan: Date, limit: number): Promise<string[]> {
    return this.threads.staleWaitingThreadIds(olderThan, limit);
  }

  /**
   * thread-steer US-004: starts the turn a thread's `waiting` messages asked for. `ThreadWaitingListener` calls it after
   * the check that leaves those messages behind commits; there is no caller principal, because the batch runs as the
   * lead message's stored author — which the repository reads from the row, together with the send checks it applies.
   *
   * The repository context is resolved here, before the start's transaction: the forge read must not run under its
   * locks (1c-D1). A start that cannot proceed answers quietly — it either leaves the batch for the next check or
   * errors it on the thread — so there is nothing to return.
   */
  async startWaitingTurn(threadId: string): Promise<void> {
    const ref = await this.threads.waitingTurnRef(threadId);
    if (ref === null) return;
    const repoContext = await this.projectBrief.resolveRepoContext(await this.repoIdForThread(ref.projectId, ref));
    await this.threads.startWaitingTurn({ threadId, repoContext, assertServed: (need) => this.assertThreadServed(need) });
  }

  async sendMessage(projectId: string, threadId: string, userId: string, input: SendMessageDto, canOperate = false): Promise<{ message: ChatMessageRecord; jobId: string | null; deduplicated: boolean }> {
    return (await this.prepareSendMessage(projectId, threadId, userId, input, canOperate))();
  }

  /** Resolve external context before the deferred execution transaction; the repository rechecks under its lock. */
  async prepareSendMessage(projectId: string, threadId: string, userId: string, input: SendMessageDto, canOperate = false): Promise<() => Promise<{ message: ChatMessageRecord; jobId: string | null; deduplicated: boolean }>> {
    // thread-images US-006: the image list's shape is refused here, before the send transaction opens; the
    // eligibility, scope, expiry and total-size checks are the repository's, inside that transaction.
    const imageIds = validateImageIds(input.imageIds);
    // thread-images US-005: empty text is valid when the message carries an image.
    if (typeof input.text !== 'string' || (input.text.length === 0 && imageIds.length === 0) || Buffer.byteLength(input.text, 'utf8') > 32768 ||
        typeof input.clientMessageId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(input.clientMessageId)) {
      throw new ValidationAppException({ reason: 'message' }, 'threads.input');
    }
    // 1c-D1: the repository context is resolved here, before the send transaction, because the GitHub read must not
    // run inside it. A missing thread skips the resolution entirely: the repository answers its own not-found.
    const thread = await this.threads.get({ kind: 'project', projectId }, threadId);
    const repoContext = thread ? await this.projectBrief.resolveRepoContext(await this.repoIdForThread(projectId, thread)) : undefined;
    return () => this.threads.sendMessage({ scope: { kind: 'project', projectId }, threadId, userId, text: input.text, clientMessageId: input.clientMessageId, imageIds, repoContext, canOperate, assertServed: need => this.assertThreadServed(need) });
  }

  /**
   * The repository whose context file a turn's brief block reads (1c-D2): the REPO thread's own repository, or the
   * project's anchor repository for a PROJECT thread — the same repo its job lands on — and null when the project has
   * no fleet repo. Both are read at their own default branch (inside `ProjectBriefService`), never the thread's baseRef.
   */
  private async repoIdForThread(projectId: string, thread: Pick<ChatThreadRecord, 'kind' | 'repoId'>): Promise<string | null> {
    if (thread.kind !== 'PROJECT') return thread.repoId;
    return (await this.repos.findAnchor(projectId))?.id ?? null;
  }
}
