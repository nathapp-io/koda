import { validateThreadMode } from './thread-mode';
import { validateApprovalDecision, validateWebTrust } from './thread-decision';
import type { ThreadMode } from '../common/thread-jobs';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ForbiddenAppException } from '@nathapp/nestjs-common';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import { parseBody } from '../../approvals/route/parse-body';
import { parseRouteInput } from '../../approvals/route/parse-route-input';
import { routeCommand } from '../../approvals/route/route-command';
import { ActorPrincipalLoader } from '../../auth/principal/actor-principal.loader';
import { PermissionService } from '../../permissions/permission.service';
import { ThreadsService } from './threads.service';
import { AnswerQuestionDto, CreateThreadDto, DecideThreadApprovalDto, SendMessageDto, UpdateThreadDto } from './dto/thread.dto';
import { PlanThreadDto, RunThreadDto } from './dto/thread-handoff.dto';
import { DiscardThreadDto } from './dto/discard-thread.dto';
import { PublishThreadDto } from './dto/publish-thread.dto';

export const THREAD_ROUTE_VARIANTS = {
  create: 'rest:threads.create',
  update: 'rest:threads.update',
  mode: 'rest:threads.mode',
  archive: 'rest:threads.archive',
  plan: 'rest:threads.plan',
  run: 'rest:threads.run',
  stop: 'rest:threads.stop',
  endSession: 'rest:threads.end-session',
  move: 'rest:threads.move',
  answer: 'rest:threads.answer',
  approve: 'rest:threads.approve',
  publish: 'rest:threads.publish',
  discard: 'rest:threads.discard',
  message: 'rest:threads.message',
  messageDiscard: 'rest:threads.message-discard',
} as const;

@Injectable()
export class ThreadRouteCommands implements OnModuleInit {
  constructor(
    private readonly commands: ApprovalCommandRegistry,
    private readonly threads: ThreadsService,
    private readonly permissions: PermissionService,
    private readonly loader: ActorPrincipalLoader,
  ) {}

  onModuleInit(): void {
    for (const key of ['thread.mode.ask', 'thread.mode.full', 'thread.cap.update']) {
      this.commands.register(routeCommand<{ slug: string; projectId: string; id: string; mode: ThreadMode }, Awaited<ReturnType<ThreadsService['changeMode']>>>({
        key, variant: THREAD_ROUTE_VARIANTS.mode,
        parse: (input) => {
          const route = parseRouteInput(input, ['slug', 'projectId', 'id']);
          const value = input as Record<string, unknown>;
          return { ...route, mode: validateThreadMode(value.mode) };
        },
        // Rebuild the requester and re-evaluate both target and any-row authority on replay.
        run: (principal, input) => this.threads.changeMode(input.projectId, input.id, principal, input.mode),
        toResult: (result) => result,
      }, this.loader));
    }
    this.commands.register(routeCommand<{ slug: string; projectId: string; id: string; message: SendMessageDto }, Awaited<ReturnType<ThreadsService['sendMessage']>>>({
      key: 'thread.message.send', variant: THREAD_ROUTE_VARIANTS.message,
      parse: (input) => {
        const route = parseRouteInput(input, ['slug', 'projectId', 'id']);
        const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
        return { ...route, message: parseBody(SendMessageDto, value.message ?? {}) };
      },
      prepare: async (principal, input) => {
        const canOperate = (await this.permissions.can(principal, 'thread.message.send', { projectId: input.projectId })).allowed;
        return this.threads.prepareSendMessage(input.projectId, input.id, principal.id, input.message, canOperate);
      },
      run: async (principal, input) => {
        const canOperate = (await this.permissions.can(principal, 'thread.message.send', { projectId: input.projectId })).allowed;
        return this.threads.sendMessage(input.projectId, input.id, principal.id, input.message, canOperate);
      },
      toResult: ({ message, jobId }) => ({ message, jobId }),
    }, this.loader));

    // thread-steer US-005: a discard is the same key's write at its own variant, so an approval replay re-checks the
    // caller's any-row send key and the repository re-checks the message's author under the send's locks.
    this.commands.register(routeCommand<{ slug: string; projectId: string; id: string; messageId: string }, Awaited<ReturnType<ThreadsService['discardMessage']>>>({
      key: 'thread.message.send', variant: THREAD_ROUTE_VARIANTS.messageDiscard,
      parse: (input) => parseRouteInput(input, ['slug', 'projectId', 'id', 'messageId']),
      run: async (principal, input) => {
        const canOperate = (await this.permissions.can(principal, 'thread.message.send', { projectId: input.projectId })).allowed;
        return this.threads.discardMessage(input.projectId, input.id, input.messageId, principal.id, canOperate);
      },
      toResult: (result) => result,
    }, this.loader));

    this.commands.register(routeCommand<{ slug: string; projectId: string; thread: CreateThreadDto }, Awaited<ReturnType<ThreadsService['create']>>>({
      key: 'thread.create', variant: THREAD_ROUTE_VARIANTS.create,
      parse: (input) => {
        const route = parseRouteInput(input, ['slug', 'projectId']);
        const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
        return { ...route, thread: parseBody(CreateThreadDto, value.thread ?? {}) };
      },
      run: (principal, input) => this.threads.create(input.projectId, principal, input.thread),
      toResult: (result) => result,
    }, this.loader));

    this.commands.register(routeCommand<{ slug: string; projectId: string; id: string; patch: UpdateThreadDto }, Awaited<ReturnType<ThreadsService['updateCap']>>>({
      key: 'thread.cap.update', variant: THREAD_ROUTE_VARIANTS.update,
      parse: (input) => {
        const route = parseRouteInput(input, ['slug', 'projectId', 'id']);
        const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
        return { ...route, patch: parseBody(UpdateThreadDto, value.patch ?? {}) };
      },
      run: async (principal, input) => {
        const canOperate = (await this.permissions.can(principal, 'thread.cap.update', { projectId: input.projectId })).allowed;
        return this.threads.updateCap(input.projectId, input.id, principal.id, input.patch.maxCostUsd, canOperate);
      },
      toResult: (result) => result,
    }, this.loader));

    this.commands.register(routeCommand<{ slug: string; projectId: string; id: string; force: boolean }, Awaited<ReturnType<ThreadsService['get']>>>({
      key: 'thread.archive', variant: THREAD_ROUTE_VARIANTS.archive,
      // worktree-cleanup US-005: `force` rides the frozen input beside the route ids, so a held request keeps the
      // caller's acknowledgement of the archive warning until it executes. Only an explicit `true` is one.
      parse: (input) => {
        const route = parseRouteInput(input, ['slug', 'projectId', 'id']);
        const value = input as Record<string, unknown>;
        return { ...route, force: value.force === true };
      },
      run: async (principal, input) => {
        const canOperate = (await this.permissions.can(principal, 'thread.archive', { projectId: input.projectId })).allowed;
        await this.threads.archive(input.projectId, input.id, principal.id, canOperate, input.force);
        return this.threads.get(input.projectId, input.id);
      },
      toResult: (result) => result,
    }, this.loader));

    this.commands.register(routeCommand<{ slug: string; projectId: string; id: string; plan: PlanThreadDto }, Awaited<ReturnType<ThreadsService['plan']>>>({
      key: 'thread.plan', variant: THREAD_ROUTE_VARIANTS.plan,
      parse: (input) => {
        const route = parseRouteInput(input, ['slug', 'projectId', 'id']);
        const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
        return { ...route, plan: parseBody(PlanThreadDto, value.plan ?? {}) };
      },
      run: async (principal, input) => {
        // Dispatch is an execution prerequisite, not an additional approval-policy key.
        if (!(await this.permissions.can(principal, 'fleet.job.dispatch', { projectId: input.projectId })).allowed) {
          throw new ForbiddenAppException({}, 'permissions');
        }
        const canOperate = (await this.permissions.can(principal, 'thread.plan', { projectId: input.projectId })).allowed;
        return this.threads.plan(input.projectId, input.id, principal.id, input.plan, canOperate, { principal, projectSlug: input.slug });
      },
      toResult: (result) => result,
    }, this.loader));

    this.commands.register(routeCommand<{ slug: string; projectId: string; id: string; run: RunThreadDto }, Awaited<ReturnType<ThreadsService['run']>>>({
      key: 'thread.run', variant: THREAD_ROUTE_VARIANTS.run,
      parse: (input) => {
        const route = parseRouteInput(input, ['slug', 'projectId', 'id']);
        const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
        return { ...route, run: parseBody(RunThreadDto, value.run ?? {}) };
      },
      run: async (principal, input) => {
        // Dispatch is an execution prerequisite, not an additional approval-policy key.
        if (!(await this.permissions.can(principal, 'fleet.job.dispatch', { projectId: input.projectId })).allowed) {
          throw new ForbiddenAppException({}, 'permissions');
        }
        const canOperate = (await this.permissions.can(principal, 'thread.run', { projectId: input.projectId })).allowed;
        return this.threads.run(input.projectId, input.id, principal.id, input.run, canOperate, { principal, projectSlug: input.slug });
      },
      toResult: (result) => result,
    }, this.loader));

    this.commands.register(routeCommand<{ slug: string; projectId: string; id: string; expectedJobId?: string; expectedTurnId?: string }, Record<string, never>>({
      key: 'thread.stop', variant: THREAD_ROUTE_VARIANTS.stop,
      parse: (input) => typeof input === 'object' && input !== null && Object.hasOwn(input, 'expectedJobId')
        ? parseRouteInput(input, ['slug', 'projectId', 'id', 'expectedJobId', 'expectedTurnId'])
        : parseRouteInput(input, ['slug', 'projectId', 'id']),
      run: async (principal, input) => {
        const canOperate = (await this.permissions.can(principal, 'thread.stop', { projectId: input.projectId })).allowed;
        await this.threads.stop(input.projectId, input.id, principal.id, canOperate, input.expectedJobId, input.expectedTurnId);
        return {};
      },
      toResult: (result) => result,
    }, this.loader));

    this.commands.register(routeCommand<{ slug: string; projectId: string; id: string }, Record<string, never>>({
      key: 'thread.end-session', variant: THREAD_ROUTE_VARIANTS.endSession,
      parse: (input) => parseRouteInput(input, ['slug', 'projectId', 'id']),
      run: async (principal, input) => {
        const canOperate = (await this.permissions.can(principal, 'thread.end-session', { projectId: input.projectId })).allowed;
        await this.threads.endSession(input.projectId, input.id, principal.id, canOperate);
        return {};
      },
      toResult: (result) => result,
    }, this.loader));

    this.commands.register(routeCommand<{ slug: string; projectId: string; id: string }, Record<string, never>>({
      key: 'thread.end-session', variant: THREAD_ROUTE_VARIANTS.move,
      parse: (input) => parseRouteInput(input, ['slug', 'projectId', 'id']),
      run: async (principal, input) => {
        const thread = await this.threads.get(input.projectId, input.id);
        const scope = { projectId: input.projectId };
        const [row, anyRow] = await Promise.all([
          this.permissions.can(principal, 'thread.end-session', { ...scope,
            resource: { createdBy: { id: thread.createdById, type: thread.createdByType ?? 'USER' } } }),
          this.permissions.can(principal, 'thread.end-session', scope),
        ]);
        if (!row.allowed) throw new ForbiddenAppException({}, 'permissions');
        await this.threads.move(input.projectId, input.id, principal.id, anyRow.allowed);
        return {};
      },
      toResult: (result) => result,
    }, this.loader));

    this.commands.register(routeCommand<{ slug: string; projectId: string; id: string; repoId?: string; openPr?: boolean }, Awaited<ReturnType<ThreadsService['publish']>>>({
      key: 'thread.publish', variant: THREAD_ROUTE_VARIANTS.publish,
      parse: (input) => {
        const route = parseRouteInput(input, ['slug', 'projectId', 'id']);
        const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
        const body = parseBody(PublishThreadDto, { openPr: value.openPr, repoId: value.repoId });
        return { ...route, ...(body.repoId !== undefined ? { repoId: body.repoId } : {}), ...(body.openPr === true ? { openPr: true } : {}) };
      },
      run: async (principal, input) => {
        const canOperate = (await this.permissions.can(principal, 'thread.publish', { projectId: input.projectId })).allowed;
        return this.threads.publish(input.projectId, input.id, principal.id, canOperate, input.openPr === true, input.repoId);
      },
      toResult: (result) => result,
    }, this.loader));

    this.commands.register(routeCommand<{ slug: string; projectId: string; id: string; repoId?: string }, Awaited<ReturnType<ThreadsService['discard']>>>({
      key: 'thread.discard', variant: THREAD_ROUTE_VARIANTS.discard,
      parse: (input) => {
        const route = parseRouteInput(input, ['slug', 'projectId', 'id']);
        const value = input as Record<string, unknown>;
        const body = parseBody(DiscardThreadDto, { repoId: value.repoId });
        return { ...route, ...(body.repoId !== undefined ? { repoId: body.repoId } : {}) };
      },
      run: async (principal, input) => {
        const canOperate = (await this.permissions.can(principal, 'thread.discard', { projectId: input.projectId })).allowed;
        return this.threads.discard(input.projectId, input.id, principal.id, canOperate, input.repoId);
      },
      toResult: (result) => result,
    }, this.loader));

    this.commands.register(routeCommand<{ slug: string; projectId: string; id: string; answer: AnswerQuestionDto }, Record<string, never>>({
      key: 'thread.answer', variant: THREAD_ROUTE_VARIANTS.answer,
      parse: (input) => {
        const route = parseRouteInput(input, ['slug', 'projectId', 'id']);
        const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
        return { ...route, answer: parseBody(AnswerQuestionDto, value.answer ?? {}) };
      },
      run: async (principal, input) => {
        const canOperate = (await this.permissions.can(principal, 'thread.answer', { projectId: input.projectId })).allowed;
        await this.threads.answer(input.projectId, input.id, principal.id, input.answer, canOperate);
        return {};
      },
      toResult: (result) => result,
    }, this.loader));

    this.commands.register(routeCommand<{ slug: string; projectId: string; id: string; requestId: string; approval: DecideThreadApprovalDto }, Record<string, never>>({
      key: 'thread.answer', variant: THREAD_ROUTE_VARIANTS.approve,
      parse: (input) => {
        const route = parseRouteInput(input, ['slug', 'projectId', 'id', 'requestId']);
        const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
        // The raw nested grant is validated before parseBody's transformation can strip or interpret its keys.
        // Refused before any policy hold and again on replay (the engine re-runs parse on the frozen input).
        const isPlain = typeof value.approval === 'object' && value.approval !== null && !Array.isArray(value.approval);
        const rawApproval = isPlain ? value.approval as Record<string, unknown> : {};
        const rawTrust = Object.hasOwn(rawApproval, 'webTrust') ? rawApproval.webTrust : undefined;
        const trust = rawTrust === undefined ? undefined : validateWebTrust(validateApprovalDecision(rawApproval.decision), rawTrust);
        const approval = parseBody(DecideThreadApprovalDto, isPlain ? { ...rawApproval, webTrust: undefined } : value.approval ?? {});
        if (trust !== undefined) approval.webTrust = trust;
        return { ...route, approval };
      },
      // The same key and authority as the text answer: an approval decision steers the live turn too.
      run: async (principal, input) => {
        const canOperate = (await this.permissions.can(principal, 'thread.answer', { projectId: input.projectId })).allowed;
        await this.threads.decide(input.projectId, input.id, principal.id, input.requestId, input.approval.decision, canOperate, input.approval.webTrust);
        return {};
      },
      toResult: (result) => result,
    }, this.loader));
  }
}
