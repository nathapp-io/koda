import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import { parseBody } from '../../approvals/route/parse-body';
import { parseRouteInput } from '../../approvals/route/parse-route-input';
import { routeCommand } from '../../approvals/route/route-command';
import { ActorPrincipalLoader } from '../../auth/principal/actor-principal.loader';
import { validateApprovalDecision, validateWebTrust } from './thread-decision';
import { WorkspaceThreadsService } from './workspace-threads.service';
import { CreateWorkspaceThreadDto } from './dto/workspace-thread.dto';
import { AnswerQuestionDto, DecideThreadApprovalDto, SendMessageDto, UpdateThreadDto } from './dto/thread.dto';

export const WORKSPACE_THREAD_ROUTE_VARIANTS = {
  create: 'rest:workspace-threads.create',
  archive: 'rest:workspace-threads.archive',
  update: 'rest:workspace-threads.update',
  stop: 'rest:workspace-threads.stop',
  endSession: 'rest:workspace-threads.end-session',
  move: 'rest:workspace-threads.move',
  answer: 'rest:workspace-threads.answer',
  approve: 'rest:workspace-threads.approve',
  message: 'rest:workspace-threads.message',
  messageDiscard: 'rest:workspace-threads.message-discard',
} as const;

@Injectable()
export class WorkspaceThreadRouteCommands implements OnModuleInit {
  constructor(
    private readonly commands: ApprovalCommandRegistry,
    private readonly workspace: WorkspaceThreadsService,
    private readonly loader: ActorPrincipalLoader,
  ) {}

  onModuleInit(): void {
    this.commands.register(routeCommand<{ thread: CreateWorkspaceThreadDto }, Awaited<ReturnType<WorkspaceThreadsService['create']>>>({
      key: 'thread.workspace.create', variant: WORKSPACE_THREAD_ROUTE_VARIANTS.create,
      parse: (input) => {
        const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
        return { thread: parseBody(CreateWorkspaceThreadDto, value.thread ?? {}) };
      },
      run: (principal, input) => this.workspace.create(principal, input.thread),
      toResult: (result) => result,
    }, this.loader));

    this.commands.register(routeCommand<{ id: string; patch: UpdateThreadDto }, Awaited<ReturnType<WorkspaceThreadsService['updateCap']>>>({
      key: 'thread.cap.update', variant: WORKSPACE_THREAD_ROUTE_VARIANTS.update,
      parse: (input) => {
        const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
        return { id: parseRouteInput(value, ['id']).id, patch: parseBody(UpdateThreadDto, value.patch ?? {}) };
      },
      run: (principal, input) => this.workspace.updateCap(principal, input.id, input.patch.maxCostUsd),
      toResult: (result) => result,
      skipKeyRecheck: true,
    }, this.loader));

    this.commands.register(routeCommand<{ id: string; expectedJobId?: string; expectedTurnId?: string }, Record<string, never>>({
      key: 'thread.stop', variant: WORKSPACE_THREAD_ROUTE_VARIANTS.stop,
      // #655: a confirmed stop carries the job and streaming turn the caller saw, and both are required.
      parse: (input) => typeof input === 'object' && input !== null && Object.hasOwn(input, 'expectedJobId')
        ? parseRouteInput(input, ['id', 'expectedJobId', 'expectedTurnId'])
        : parseRouteInput(input, ['id']),
      run: async (principal, input) => { await this.workspace.stop(principal, input.id, input.expectedJobId, input.expectedTurnId); return {}; },
      toResult: (result) => result,
      skipKeyRecheck: true,
    }, this.loader));

    this.commands.register(routeCommand<{ id: string }, Record<string, never>>({
      key: 'thread.end-session', variant: WORKSPACE_THREAD_ROUTE_VARIANTS.endSession,
      parse: (input) => parseRouteInput(input, ['id']),
      run: async (principal, input) => { await this.workspace.endSession(principal, input.id); return {}; },
      toResult: (result) => result,
      skipKeyRecheck: true,
    }, this.loader));

    this.commands.register(routeCommand<{ id: string }, Record<string, never>>({
      key: 'thread.end-session', variant: WORKSPACE_THREAD_ROUTE_VARIANTS.move,
      parse: (input) => parseRouteInput(input, ['id']),
      run: async (principal, input) => { await this.workspace.move(principal, input.id); return {}; },
      toResult: (result) => result,
      skipKeyRecheck: true,
    }, this.loader));

    this.commands.register(routeCommand<{ id: string; answer: AnswerQuestionDto }, Record<string, never>>({
      key: 'thread.answer', variant: WORKSPACE_THREAD_ROUTE_VARIANTS.answer,
      parse: (input) => {
        const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
        return { id: parseRouteInput(value, ['id']).id, answer: parseBody(AnswerQuestionDto, value.answer ?? {}) };
      },
      run: async (principal, input) => { await this.workspace.answer(principal, input.id, input.answer); return {}; },
      toResult: (result) => result,
      skipKeyRecheck: true,
    }, this.loader));

    this.commands.register(routeCommand<{ id: string; requestId: string; approval: DecideThreadApprovalDto }, Record<string, never>>({
      key: 'thread.answer', variant: WORKSPACE_THREAD_ROUTE_VARIANTS.approve,
      parse: (input) => {
        const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
        const route = parseRouteInput(value, ['id', 'requestId']);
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
      run: async (principal, input) => { await this.workspace.decide(principal, input.id, input.requestId, input.approval.decision, input.approval.webTrust); return {}; },
      toResult: (result) => result,
      skipKeyRecheck: true,
    }, this.loader));

    this.commands.register(routeCommand<{ id: string; message: SendMessageDto }, Awaited<ReturnType<WorkspaceThreadsService['sendMessage']>>>({
      key: 'thread.workspace.message.send', variant: WORKSPACE_THREAD_ROUTE_VARIANTS.message,
      parse: (input) => {
        const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
        return { id: parseRouteInput(value, ['id']).id, message: parseBody(SendMessageDto, value.message ?? {}) };
      },
      run: (principal, input) => this.workspace.sendMessage(principal, input.id, input.message),
      toResult: ({ message, jobId }) => ({ message, jobId }),
    }, this.loader));

    // thread-steer US-005: the workspace discard is the workspace send key at its own variant; the service's scope
    // fence and the repository's author check decide who may take the message out.
    this.commands.register(routeCommand<{ id: string; messageId: string }, Awaited<ReturnType<WorkspaceThreadsService['discardMessage']>>>({
      key: 'thread.workspace.message.send', variant: WORKSPACE_THREAD_ROUTE_VARIANTS.messageDiscard,
      parse: (input) => parseRouteInput(input, ['id', 'messageId']),
      run: (principal, input) => this.workspace.discardMessage(principal, input.id, input.messageId),
      toResult: (result) => result,
    }, this.loader));

    this.commands.register(routeCommand<{ id: string }, Awaited<ReturnType<WorkspaceThreadsService['get']>>>({
      key: 'thread.workspace.archive', variant: WORKSPACE_THREAD_ROUTE_VARIANTS.archive,
      parse: (input) => parseRouteInput(input, ['id']),
      run: async (principal, input) => {
        await this.workspace.archive(principal, input.id);
        return this.workspace.get(principal.id, input.id);
      },
      toResult: (result) => result,
    }, this.loader));
  }
}
