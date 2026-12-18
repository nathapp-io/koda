import { threadModeKey, validateThreadMode } from './thread-mode';
import { ChangeThreadModeDto } from './dto/thread.dto';
import { validateCreateThread } from './thread-input';
import { ApprovalGated } from '../../approvals/route/approval-gated.decorator';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { THREAD_ROUTE_VARIANTS } from './thread-route.commands';
import { THREAD_TICKET_REF_PATTERN, type ChatThreadRecord, type ChatThreadDetail, type ThreadListStatus, type ThreadListFilter } from './domain/chat-thread.domain';
import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import { JsonResponse, ValidationAppException } from '@nathapp/nestjs-common';
import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { Requires } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { CurrentProject } from '../../projects/current-project.decorator';
import { ProjectMembershipGuard } from '../../projects/project-membership.guard';
import type { ProjectContext } from '../../projects/project-context';
import { ThreadsService } from './threads.service';
import { AnswerQuestionDto, ChatMessageListDto, ChatMessageDto, CreateThreadDto, DecideThreadApprovalDto, DiscardMessageResultDto, SendMessageDto, SendMessageResultDto, ThreadDetailDto, ThreadDto, ThreadListDto, UpdateThreadDto } from './dto/thread.dto';
import { PlanThreadDto, RunThreadDto } from './dto/thread-handoff.dto';
import { DiscardThreadDto } from './dto/discard-thread.dto';
import { PublishThreadDto } from './dto/publish-thread.dto';
import { ArchiveThreadDto } from './dto/archive-thread.dto';
import { DispatchResultDto } from '../jobs/dto/fleet-job.dto';

/**
 * The project thread routes, migrated onto permission keys by permissions P1 US-002.
 *
 * Every route declares `ProjectMembershipGuard, RequiresGuard` in one `@UseGuards`, so the membership
 * guard resolves `request.projectContext` before the key check. There is no principal-type refusal and
 * no CASL check left: an agent may create and drive a thread, and the key decides.
 *
 * The thread write keys are ownable, so `RequiresGuard` passes a caller holding only `X.own`
 * (`not-owner`) on purpose — the row is not loaded yet. The route command then asks for the same key
 * *without* a resource: `canOperate` is true only for an any-row holder, and a `.own` holder keeps the
 * creator compare in the service and repository. `plan` and `run` also need `fleet.job.dispatch`,
 * because both dispatch a job.
 */
@ApiTags('fleet threads')
@ApiBearerAuth()
@ApiParam({ name: 'slug', required: true, schema: { type: 'string' } })
@Controller('projects/:slug/threads')
export class ThreadsController {
  constructor(private readonly threads: ThreadsService, private readonly routeGate: ApprovalRouteGate) {}

  @Post()
  @HttpCode(201)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.create')
  @ApiOperation({ summary: 'Create a chat thread (thread.create)' })
  @ApiResponse({ status: 201, type: ThreadDto })
  @ApiResponse({ status: 403, description: 'thread.create is missing' })
  @ApiResponse({ status: 409, description: 'threads.backendUnavailable: no enabled thread-capable runner offers backend.model, backend.agent or (no model) any native model (#399); threads.projectThreadsUnavailable: no enabled thread-capable runner can host a PROJECT thread; threads.modeUnavailable: no enabled thread-capable runner can host the requested mode (#424); threads.worktreesUnavailable: no enabled runner can manage a PROJECT thread\'s worktrees (US-008)' })
  @ApprovalGated()
  async create(@Body() dto: CreateThreadDto, @CurrentProject() ctx: ProjectContext, @Principal() principal: KodaPrincipal) {
    const normalized = validateCreateThread(dto, dto.baseRef ?? 'main');
    // thread-grow-in-place US-008: a PROJECT thread's mode is authorized like a REPO thread's.
    if (normalized.mode !== 'read') await this.threads.assertModeAllowed(ctx.project.id, principal, normalized.mode);
    // #399, US-001: before the gate, so no approver is asked to approve a thread that could never run.
    await this.threads.assertThreadServed({ backend: normalized.backend, kind: normalized.kind, mode: normalized.mode });
    const alsoKeys = normalized.mode !== 'read' ? [`thread.mode.${normalized.mode}`] : [];
    const outcome = await this.routeGate.run<ChatThreadRecord>({
      ...(alsoKeys.length ? { alsoKeys } : {}),
      key: 'thread.create', variant: THREAD_ROUTE_VARIANTS.create, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, thread: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Get()
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.read')
  @ApiOperation({ summary: 'List project chat threads (thread.read)' })
  @ApiResponse({ status: 200, type: ThreadListDto })
  @ApiResponse({ status: 403, description: 'thread.read is missing' })
  async list(@Query() query: Record<string, unknown>, @CurrentProject() ctx: ProjectContext, @Principal() principal?: KodaPrincipal) {
    const rawStatus = query.status;
    if (rawStatus !== undefined && rawStatus !== 'ACTIVE' && rawStatus !== 'CLOSED' && rawStatus !== 'ARCHIVED') throw new ValidationAppException({ reason: 'status' }, 'threads.input');
    const status = rawStatus as ThreadListStatus | undefined;
    let filter: ThreadListFilter | undefined;
    if (query.q !== undefined) {
      if (typeof query.q !== 'string') throw new ValidationAppException({ reason: 'q' }, 'threads.input');
      const q = query.q.trim();
      if (q.length > 100) throw new ValidationAppException({ reason: 'q' }, 'threads.input');
      if (q) filter = { q };
    }
    if (query.mine !== undefined) {
      if (typeof query.mine !== 'string' || (query.mine !== '1' && query.mine !== 'true')) throw new ValidationAppException({ reason: 'mine' }, 'threads.input');
      if (!principal) throw new ValidationAppException({ reason: 'mine' }, 'threads.input');
      filter = { ...filter, createdBy: { id: principal.id, type: principal.actorType === 'agent' ? 'AGENT' : 'USER' } };
    }
    // ticket-spec-step US-002: `?ticket=KEY-N` narrows the list to the threads linked to that ticket. The value is
    // trimmed and upper-cased first, so `web-3` and ` WEB-3 ` are the same filter; anything that is not a ref is a 400
    // rather than a silent empty list.
    if (query.ticket !== undefined) {
      if (typeof query.ticket !== 'string') throw new ValidationAppException({ reason: 'ticket' }, 'threads.input');
      const ticketRef = query.ticket.trim().toUpperCase();
      if (!THREAD_TICKET_REF_PATTERN.test(ticketRef)) throw new ValidationAppException({ reason: 'ticket' }, 'threads.input');
      filter = { ...filter, ticketRef };
    }
    // A query string is only digits here, so `Number('1e3')` or `Number('')` never become a page.
    const intParam = (raw: string | undefined, min: number, max: number): number | null => {
      if (raw === undefined || !/^\d+$/.test(raw)) return null;
      const value = Number(raw);
      return value >= min && value <= max ? value : null;
    };
    const pageRaw = typeof query.page === 'string' ? query.page : undefined;
    const sizeRaw = typeof query.size === 'string' ? query.size : undefined;
    const page = intParam(pageRaw, 1, Number.MAX_SAFE_INTEGER);
    const size = intParam(sizeRaw, 1, 100);
    if ((query.page !== undefined && page === null) || (query.size !== undefined && size === null)) throw new ValidationAppException({ reason: query.page !== undefined && page === null ? 'page' : 'size' }, 'threads.input');
    const current = page ?? 1;
    const take = size ?? 20;
    return JsonResponse.Ok(await (filter
      ? this.threads.list(ctx.project.id, status, (current - 1) * take, take, filter)
      : this.threads.list(ctx.project.id, status, (current - 1) * take, take)));
  }

  @Get(':id')
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.read')
  @ApiOperation({ summary: 'Get a chat thread (thread.read)' })
  @ApiResponse({ status: 200, type: ThreadDetailDto })
  @ApiResponse({ status: 403, description: 'thread.read is missing' })
  async get(@Param('id') id: string, @CurrentProject() ctx: ProjectContext) {
    return JsonResponse.Ok(await this.threads.get(ctx.project.id, id));
  }

  @Patch(':id')
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.cap.update')
  @ApiOperation({ summary: 'Update a chat thread cost cap (thread.cap.update: the creator, or the any-row key)' })
  @ApiResponse({ status: 200, type: ThreadDto })
  @ApiResponse({ status: 403, description: 'The caller neither holds thread.cap.update nor created the thread' })
  @ApprovalGated()
  async update(@Param('id') id: string, @Body() dto: UpdateThreadDto, @CurrentProject() ctx: ProjectContext, @Principal() principal: KodaPrincipal) {
    const outcome = await this.routeGate.run<ChatThreadRecord>({
      key: 'thread.cap.update', variant: THREAD_ROUTE_VARIANTS.update, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, id, patch: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Patch(':id/mode')
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires(['thread.mode.ask', 'thread.mode.full', 'thread.cap.update'], { mode: 'any', enforcedBy: 'service' })
  @ApiOperation({ summary: 'Change a repository thread mode between turns' })
  @ApiResponse({ status: 200, type: ThreadDto })
  @ApiResponse({ status: 400, description: 'Invalid mode; ask and full need a REPO or PROJECT thread (a WORKSPACE thread stays read-only)' })
  @ApiResponse({ status: 403, description: 'Target mode key or creator/any-row thread.cap.update authority is missing' })
  @ApiResponse({ status: 409, description: 'threads.turnRunning or threads.busy; threads.modeUnavailable: no enabled thread-capable runner can host the requested mode (#424); threads.worktreesUnavailable: no enabled runner can manage a PROJECT thread\'s worktrees (US-008)' })
  @ApprovalGated()
  async changeMode(@Param('id') id: string, @Body() dto: ChangeThreadModeDto, @CurrentProject() ctx: ProjectContext, @Principal() principal: KodaPrincipal) {
    const mode = validateThreadMode(dto.mode);
    // US-001 (#424): before the gate, so no approver is asked to approve a mode no runner can host.
    await this.threads.assertModeServed(ctx.project.id, id, mode);
    const outcome = await this.routeGate.run<ChatThreadRecord>({
      key: threadModeKey(mode), variant: THREAD_ROUTE_VARIANTS.mode, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, id, mode },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Post(':id/plan')
  @HttpCode(201)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires(['thread.plan', 'fleet.job.dispatch'])
  @ApiOperation({ summary: 'Plan a published thread spec (thread.plan and fleet.job.dispatch: the creator, or the any-row key)' })
  @ApiResponse({ status: 201, type: DispatchResultDto })
  @ApiResponse({ status: 403, description: 'thread.plan or fleet.job.dispatch is missing, or the caller did not create the thread' })
  @ApprovalGated()
  async plan(@Param('id') id: string, @Body() dto: PlanThreadDto, @CurrentProject() ctx: ProjectContext, @Principal() principal: KodaPrincipal) {
    const outcome = await this.routeGate.run<Awaited<ReturnType<ThreadsService['plan']>>>({
      key: 'thread.plan', variant: THREAD_ROUTE_VARIANTS.plan, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, id, plan: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Post(':id/run')
  @HttpCode(201)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires(['thread.run', 'fleet.job.dispatch'])
  @ApiOperation({ summary: 'Run a thread after its latest plan completed (thread.run and fleet.job.dispatch: the creator, or the any-row key)' })
  @ApiResponse({ status: 201, type: DispatchResultDto })
  @ApiResponse({ status: 403, description: 'thread.run or fleet.job.dispatch is missing, or the caller did not create the thread' })
  @ApprovalGated()
  async run(@Param('id') id: string, @Body() dto: RunThreadDto, @CurrentProject() ctx: ProjectContext, @Principal() principal: KodaPrincipal) {
    const outcome = await this.routeGate.run<Awaited<ReturnType<ThreadsService['run']>>>({
      key: 'thread.run', variant: THREAD_ROUTE_VARIANTS.run, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, id, run: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Post(':id/stop')
  @HttpCode(200)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.stop')
  @ApiOperation({ summary: 'Stop the live turn of a chat thread (thread.stop: the creator, or the any-row key)' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'The caller neither holds thread.stop nor created the thread' })
  @ApprovalGated()
  @ApiQuery({ name: 'expectedTurnId', required: false, type: String })
  @ApiQuery({ name: 'expectedJobId', required: false, type: String })
  async stop(@Param('id') id: string, @CurrentProject() ctx: ProjectContext, @Principal() principal: KodaPrincipal,
    @Query('expectedJobId') expectedJobId?: string, @Query('expectedTurnId') expectedTurnId?: string) {
    if ((expectedJobId !== undefined || expectedTurnId !== undefined) &&
      (!expectedJobId || typeof expectedTurnId !== 'string' || !expectedTurnId || expectedTurnId.length > 200)) {
      throw new ValidationAppException({ reason: 'expectedTurnId' }, 'threads.input');
    }
    if (expectedJobId !== undefined && (typeof expectedJobId !== 'string' || !expectedJobId || expectedJobId.length > 200)) {
      throw new ValidationAppException({ reason: 'expectedJobId' }, 'threads.input');
    }
    const outcome = await this.routeGate.run<void>({
      key: 'thread.stop', variant: THREAD_ROUTE_VARIANTS.stop, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, id, ...(expectedJobId ? { expectedJobId, expectedTurnId } : {}) },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Post(':id/move')
  @HttpCode(200)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.end-session')
  @ApiOperation({ summary: 'Move a thread off an unavailable runner; unpublished changes stay on the old runner' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'thread.end-session requires the creator own-row grant or the any-row grant' })
  @ApiResponse({ status: 409, description: 'threads.archived, threads.moveNotNeeded, threads.runnerStillOnline, or threads.turnRunning' })
  @ApprovalGated()
  async move(@Param('id') id: string, @CurrentProject() ctx: ProjectContext) {
    const outcome = await this.routeGate.run<Record<string, never>>({
      key: 'thread.end-session', variant: THREAD_ROUTE_VARIANTS.move, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, id },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok({});
  }

  @Post(':id/end-session')
  @HttpCode(200)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.end-session')
  @ApiOperation({ summary: 'Close the live session of a chat thread (thread.end-session: the creator, or the any-row key)' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'The caller neither holds thread.end-session nor created the thread' })
  @ApprovalGated()
  async endSession(@Param('id') id: string, @CurrentProject() ctx: ProjectContext, @Principal() principal: KodaPrincipal) {
    const outcome = await this.routeGate.run<void>({
      key: 'thread.end-session', variant: THREAD_ROUTE_VARIANTS.endSession, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, id },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Post(':id/answer')
  @HttpCode(200)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.answer')
  @ApiOperation({ summary: 'Answer a pending question of a chat thread (thread.answer: the creator, or the any-row key)' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'The caller neither holds thread.answer nor created the thread' })
  @ApiResponse({ status: 409, description: 'threads.noQuestion, threads.noSession, or threads.sessionOtherPrincipal' })
  @ApprovalGated()
  async answer(@Param('id') id: string, @Body() dto: AnswerQuestionDto, @CurrentProject() ctx: ProjectContext, @Principal() principal: KodaPrincipal) {
    const outcome = await this.routeGate.run<void>({
      key: 'thread.answer', variant: THREAD_ROUTE_VARIANTS.answer, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, id, answer: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Post(':id/approvals/:requestId')
  @HttpCode(200)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.answer')
  @ApiOperation({ summary: 'Decide a pending session approval of a chat thread (thread.answer: the creator, or the any-row key)' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 400, description: 'The decision is not allow or deny' })
  @ApiResponse({ status: 403, description: 'The caller neither holds thread.answer nor created the thread' })
  @ApiResponse({ status: 409, description: 'threads.noApproval, threads.noSession, or threads.sessionOtherPrincipal' })
  @ApiBody({ type: DecideThreadApprovalDto })
  @ApprovalGated()
  async decideApproval(@Param('id') id: string, @Param('requestId') requestId: string, @Body() dto: Record<string, unknown>, @CurrentProject() ctx: ProjectContext, @Principal() principal: KodaPrincipal) {
    const outcome = await this.routeGate.run<void>({
      key: 'thread.answer', variant: THREAD_ROUTE_VARIANTS.approve, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, id, requestId, approval: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Post(':id/archive')
  @HttpCode(200)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.archive')
  @ApiOperation({ summary: 'Archive a chat thread (thread.archive: the creator, or the any-row key)' })
  @ApiBody({ type: ArchiveThreadDto, required: false })
  @ApiResponse({ status: 200, type: ThreadDetailDto })
  @ApiResponse({ status: 403, description: 'The caller neither holds thread.archive nor created the thread' })
  @ApiResponse({ status: 409, description: 'threads.archiveUnpublished: a worktree of the thread holds unpublished work and the body did not pass force: true' })
  @ApprovalGated()
  async archive(@Param('id') id: string, @CurrentProject() ctx: ProjectContext, @Principal() principal: KodaPrincipal, @Body() body: ArchiveThreadDto = {}) {
    const outcome = await this.routeGate.run<ChatThreadDetail>({
      key: 'thread.archive', variant: THREAD_ROUTE_VARIANTS.archive, projectId: ctx.project.id,
      // worktree-cleanup US-005: the acknowledgement is part of the frozen input, so a held request keeps it.
      input: { slug: ctx.project.slug, projectId: ctx.project.id, id, ...(body?.force === true ? { force: true } : {}) },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Post(':id/publish')
  @HttpCode(200)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.publish')
  @ApiOperation({ summary: 'Publish thread documents (thread.publish: the creator, or the any-row key)' })
  @ApiBody({ type: PublishThreadDto, required: false })
  @ApiResponse({ status: 200, schema: { type: 'object', properties: { jobId: { type: 'string', nullable: true } } } })
  @ApiResponse({ status: 403, description: 'The caller neither holds thread.publish nor created the thread' })
  @ApiResponse({ status: 409, description: 'threads.sessionOtherPrincipal when another principal started the live session' })
  @ApprovalGated()
  async publish(@Param('id') id: string, @CurrentProject() ctx: ProjectContext, @Principal() principal: KodaPrincipal, @Body() body: PublishThreadDto = {}) {
    const outcome = await this.routeGate.run<Awaited<ReturnType<ThreadsService['publish']>>>({
      key: 'thread.publish', variant: THREAD_ROUTE_VARIANTS.publish, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, id, ...(body?.repoId !== undefined ? { repoId: body.repoId } : {}), ...(body?.openPr === true ? { openPr: true } : {}) },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Post(':id/discard')
  @HttpCode(200)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.discard')
  @ApiOperation({ summary: 'Discard the thread worktree changes (thread.discard: the creator, or the any-row key)' })
  @ApiBody({ type: DiscardThreadDto, required: false })
  @ApiResponse({ status: 200, schema: { type: 'object', properties: { jobId: { type: 'string' } } } })
  @ApiResponse({ status: 403, description: 'The caller neither holds thread.discard nor created the thread' })
  @ApprovalGated()
  async discard(@Param('id') id: string, @CurrentProject() ctx: ProjectContext, @Principal() principal: KodaPrincipal, @Body() body: DiscardThreadDto = {}) {
    const outcome = await this.routeGate.run<Awaited<ReturnType<ThreadsService['discard']>>>({
      key: 'thread.discard', variant: THREAD_ROUTE_VARIANTS.discard, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, id, ...(body?.repoId !== undefined ? { repoId: body.repoId } : {}) },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Post(':id/messages')
  @HttpCode(201)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.message.send')
  @ApiOperation({ summary: 'Send a message to a chat thread (thread.message.send: the creator, or the any-row key)' })
  @ApiResponse({ status: 201, type: SendMessageResultDto })
  @ApiResponse({ status: 200, type: SendMessageResultDto })
  @ApiResponse({ status: 403, description: 'The caller neither holds thread.message.send nor created the thread' })
  @ApiResponse({ status: 409, description: 'threads.sessionOtherPrincipal when another principal started the live session; threads.backendUnavailable (or the hosting-capability or mode cause) when no enabled thread-capable runner serves the thread any more, before anything is written' })
  @ApprovalGated()
  async sendMessage(    @Param('id') id: string,
    @Body() dto: SendMessageDto,
    @CurrentProject() ctx: ProjectContext,
    @Principal() principal: KodaPrincipal,
    @Res({ passthrough: true }) response: { status: (code: number) => unknown },
  ) {
    const outcome = await this.routeGate.run<Awaited<ReturnType<ThreadsService['sendMessage']>>>({
      key: 'thread.message.send', variant: THREAD_ROUTE_VARIANTS.message, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, id, message: dto },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    const result = outcome.result;
    if (result.deduplicated) response.status(200);
    return JsonResponse.Ok({ message: result.message, jobId: result.jobId });
  }

  @Post(':id/messages/:messageId/discard')
  @HttpCode(200)
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.message.send')
  @ApiOperation({ summary: 'Discard a waiting thread message (thread.message.send: the message author, or the any-row key)' })
  @ApiResponse({ status: 200, type: DiscardMessageResultDto })
  @ApiResponse({ status: 403, description: 'The caller is not the message author and does not hold the any-row thread.message.send key' })
  @ApiResponse({ status: 404, description: 'threads.notFound when the thread, or a message of it, does not exist' })
  @ApiResponse({ status: 409, description: 'threads.notWaiting when the message is no longer waiting' })
  @ApprovalGated()
  async discardMessage(@Param('id') id: string, @Param('messageId') messageId: string, @CurrentProject() ctx: ProjectContext, @Principal() principal: KodaPrincipal) {
    const outcome = await this.routeGate.run<Awaited<ReturnType<ThreadsService['discardMessage']>>>({
      key: 'thread.message.send', variant: THREAD_ROUTE_VARIANTS.messageDiscard, projectId: ctx.project.id,
      input: { slug: ctx.project.slug, projectId: ctx.project.id, id, messageId },
    });
    if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
    return JsonResponse.Ok(outcome.result);
  }

  @Get(':id/messages')
  @UseGuards(ProjectMembershipGuard, RequiresGuard)
  @Requires('thread.read')
  @ApiOperation({ summary: 'List chat thread messages (thread.read)' })
  @ApiResponse({ status: 200, type: ChatMessageListDto })
  @ApiResponse({ status: 403, description: 'thread.read is missing' })
  async messages(@Param('id') id: string, @Query() query: Record<string, string | undefined>, @CurrentProject() ctx: ProjectContext) {
    const intParam = (raw: string | undefined, min: number, max: number): number | null => {
      if (raw === undefined || !/^\d+$/.test(raw)) return null;
      const value = Number(raw);
      return value >= min && value <= max ? value : null;
    };
    const after = intParam(query.afterSeq, 0, Number.MAX_SAFE_INTEGER);
    const limit = intParam(query.limit, 1, 200);
    if ((query.afterSeq !== undefined && after === null) || (query.limit !== undefined && limit === null)) throw new ValidationAppException({ reason: 'messages' }, 'threads.input');
    return JsonResponse.Ok(await this.threads.messages(ctx.project.id, id, after ?? 0, limit ?? 100));
  }

}
