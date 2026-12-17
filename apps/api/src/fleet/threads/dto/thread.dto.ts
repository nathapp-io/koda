import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Allow } from 'class-validator';
import type { ThreadSkillSource } from '../../../skills/skill-catalog.domain';
import type { ChatThreadKind, ThreadMode, ThreadBackend } from '../../common/thread-jobs';
import { THREAD_IMAGE_LIMITS } from '../../common/thread-jobs';
import type { ChatMessageInputExpansion, ChatThreadTicket, ThreadSession, ThreadTodos, ThreadWriteResult } from '../domain/chat-thread.domain';
import type { ThreadSendRefusal } from '../thread-send-rules';
import type { ChatThreadHandoff } from '../domain/chat-thread.domain';
import { UNPLACEABLE_VERDICTS } from '../../jobs/unplaceable-verdict';
import type { MisfitReason } from '../../jobs/placement-rules';
import { ThreadWorktreeDto } from './thread-worktree.dto';

/**
 * B3: the runner's outcome for the last decision sent for one pending request. The decision route answers `200` as soon
 * as the command is queued, so this is the only place the page learns whether the session actually took the decision.
 */
export class ThreadApprovalDeliveryDto {
  @ApiProperty({ enum: ['allow', 'deny'], description: 'Which way the last decision went' }) decision: 'allow' | 'deny';
  @ApiProperty({ enum: ['ok', 'rejected'], description: 'ok = the session accepted it; rejected = the runner refused it and the request is still pending' }) result: 'ok' | 'rejected';
  @ApiProperty({ nullable: true, type: String, description: "The runner's own reason for a rejection" }) detail: string | null;
  @ApiProperty({ description: 'When the runner acknowledged the decision' }) at: string;
}

export class ThreadWebReviewReadDto {
  @ApiProperty({ description: 'The read this result belongs to; several results may share one' }) seq: number;
  @ApiProperty() title: string;
  @ApiProperty() url: string;
}

export class ThreadWebReviewDto {
  @ApiProperty({ description: 'Number of web reads the review covers, including omitted results' }) readCount: number;
  @ApiProperty({ description: 'True when the listed reads do not cover every read' }) incomplete: boolean;
  @ApiProperty({ type: [ThreadWebReviewReadDto] }) reads: ThreadWebReviewReadDto[];
}

/**
 * thread-agents-modes US-007: one answerable session approval the thread waits on. `command` and `unsandboxed` are
 * absent when the request did not carry them; `reason` is the runner's own explanation of why it asks; `delivery` is
 * absent until a decision for it has been acknowledged (B3).
 */
export class ThreadPendingApprovalDto {
  @ApiProperty({ description: 'The request id the decision route takes' }) requestId: string;
  @ApiProperty({ description: 'The tool that needs the decision' }) tool: string;
  @ApiProperty({ description: 'What the tool would do, in the runner\'s own words' }) summary: string;
  @ApiProperty({ required: false, description: 'The command the tool would run, when it runs one' }) command?: string;
  @ApiProperty({ required: false, description: 'Why the runner is asking' }) reason?: string;
  @ApiProperty({ description: 'When the runner stops waiting for the decision' }) expiresAt: string;
  @ApiProperty({ required: false, description: 'Set when the request would leave the session sandbox' }) unsandboxed?: true;
  @ApiProperty({ required: false, description: 'Set when the request is for a web-exposure guard action' }) webExposure?: true;
  @ApiProperty({ required: false, type: ThreadWebReviewDto, description: 'The web reads the person reviews before trusting; only with webExposure' }) webReview?: ThreadWebReviewDto;
  @ApiProperty({ required: false, type: ThreadApprovalDeliveryDto, description: 'The runner\'s outcome for the last decision sent for this request' }) delivery?: ThreadApprovalDeliveryDto;
}

export class ThreadDto {
  @ApiProperty({ enum: ['read', 'ask', 'full'] }) mode: ThreadMode;
  @ApiProperty() id: string;
  @ApiProperty({ enum: ['REPO', 'PROJECT', 'WORKSPACE'] }) kind: ChatThreadKind;
  @ApiProperty({ description: "The thread's project; for a WORKSPACE thread, its home project" }) projectId: string;
  @ApiProperty({ nullable: true }) repoId: string | null;
  @ApiProperty({ nullable: true }) baseRef: string | null;
  @ApiProperty({ nullable: true }) feature: string | null;
  @ApiProperty() title: string;
  @ApiProperty({
    nullable: true,
    type: 'object',
    description: 'The ticket this thread was created for (ticket-spec-step US-001); null for a thread created without one, a non-REPO thread, and a soft-deleted ticket',
    properties: {
      id: { type: 'string' }, ref: { type: 'string', description: 'Project key and ticket number, e.g. WEB-3' },
      title: { type: 'string' }, status: { type: 'string' },
    },
  }) ticket: ChatThreadTicket | null;
  @ApiProperty() createdById: string;
  @ApiProperty({ nullable: true, required: false, description: 'Display name of the creator on list rows; null when the user or agent no longer exists' }) createdByName?: string | null;
  @ApiProperty({ nullable: true }) runnerId: string | null;
  @ApiProperty({ nullable: true, type: Date }) movedAt: Date | null;
  @ApiProperty({ nullable: true, type: Number }) movedAfterSeq: number | null;
  @ApiProperty() backend: ThreadBackend;
  @ApiProperty() status: string;
  @ApiProperty({ nullable: true }) archivedAt: Date | null;
  @ApiProperty({ type: 'array', items: { type: 'object' } }) skills: ThreadSkillSource[];
  @ApiProperty() maxCostUsd: string;
  @ApiProperty() costUsd: string;
  @ApiProperty({ nullable: true, description: 'API-price estimate of usage the agent did not price (thread-cost-estimate); never counted as cost' }) estimatedCostUsd: string | null;
  @ApiProperty({ nullable: true }) tokens: unknown;
  @ApiProperty({ nullable: true }) specPath: string | null;
  @ApiProperty({ nullable: true }) pendingQuestion: unknown;
  @ApiProperty({ type: [ThreadPendingApprovalDto], description: 'The answerable session approvals the thread waits on, oldest first (US-007)' }) pendingApprovals: ThreadPendingApprovalDto[];
  @ApiProperty({ nullable: true, type: 'object', properties: {
    jobId: { type: 'string' }, state: { type: 'string', enum: ['live', 'closed', 'failed'] }, resumed: { type: 'boolean' },
    contextReset: { type: 'boolean' }, reason: { type: 'string', nullable: true }, at: { type: 'string' }, stale: { type: 'boolean' },
    kodaToolsUnavailableOn: { type: 'string', description: 'Set when the hosting runner does not advertise kodaTools (S5b 1b-D4)' },
    projectCodeUnavailableOn: { type: 'string', description: 'Set when the hosting runner does not advertise projectCode on a PROJECT thread (S5b 1c-b-D8)' },
    // thread-mcp US-008: the MCP status the session opened with, kept when the same job closes it.
    mcp: {
      type: 'object',
      description: 'The MCP servers the session opened with, and the tools it could not offer (thread-mcp US-008)',
      properties: {
        servers: { type: 'array', items: { type: 'object', properties: {
          id: { type: 'string' },
          source: { type: 'string', enum: ['repo', 'project'] },
          transport: { type: 'string', enum: ['stdio', 'http', 'sse'] },
          state: { type: 'string', enum: ['attached', 'dropped'] },
          reason: { type: 'string', description: 'Why the server was dropped; absent on one that attached' },
          signInRequired: { type: 'boolean', enum: [true], description: 'The project MCP server needs a new OAuth sign-in' },
        } } },
        withheld: { type: 'array', items: { type: 'object', properties: {
          serverId: { type: 'string' },
          source: { type: 'string', enum: ['repo', 'project'] },
          name: { type: 'string' },
          reason: { type: 'string', enum: ['absent-from-lock', 'schema-changed'] },
          schemaHash: { type: 'string' },
          description: { type: 'string' },
        } } },
        withheldOmitted: { type: 'number', description: 'Withheld entries the runner dropped to fit the line (US-015)' },
      },
    },
    mcpCatalog: {
      type: 'object', description: 'Advisory MCP resource and prompt catalogs captured for this session (US-005)',
      additionalProperties: { type: 'object', properties: {
        at: { type: 'string', format: 'date-time' },
        resources: { type: 'array', items: { type: 'object', properties: {
          uri: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' }, mimeType: { type: 'string' },
        } } },
        prompts: { type: 'array', items: { type: 'object', properties: {
          name: { type: 'string' }, description: { type: 'string' },
          arguments: { type: 'array', items: { type: 'object', properties: {
            name: { type: 'string' }, description: { type: 'string' }, required: { type: 'boolean' },
          } } },
        } } },
        truncated: { type: 'boolean' },
      } },
    },
  } }) session: ThreadSession | null;
  @ApiProperty({ nullable: true, type: 'object', description: "The agent's current todo list (thread-todo)", properties: {
    items: { type: 'array', items: { type: 'object', properties: {
      text: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
    } } },
    source: { type: 'string', enum: ['tool', 'acp'] },
    updatedAt: { type: 'string' },
  } }) todos: ThreadTodos | null;
  @ApiProperty() lastActivityAt: Date;
  @ApiProperty() createdAt: Date;
  @ApiProperty({ nullable: true, type: 'object', properties: { id: { type: 'string' }, state: { type: 'string' }, requesterUserId: { type: 'string', nullable: true } } }) activeJob: { id: string; state: string; requesterUserId: string | null } | null;
  @ApiProperty({ type: [String] }) writtenPaths: string[];
  @ApiProperty({ nullable: true, type: String }) publishedSha: string | null;
  @ApiProperty() specPublished: boolean;
  @ApiProperty({ nullable: true, type: 'object', properties: { userId: { type: 'string' }, at: { type: 'string', format: 'date-time' }, costCapUsd: { type: 'string' } } }) preApproval: { userId: string; at: string; costCapUsd: string } | null;
  @ApiProperty({ nullable: true, type: 'object', additionalProperties: true }) lastWrite: ThreadWriteResult | null;
  @ApiProperty({ nullable: true, type: String }) prUrl: string | null;
  @ApiProperty({ nullable: true, type: Number }) prNumber: number | null;
  @ApiProperty({ nullable: true, type: String }) prError: string | null;
  @ApiProperty({ nullable: true, type: String }) prReviewJobId: string | null;
  @ApiProperty({ nullable: true, type: String }) prReviewError: string | null;
  @ApiProperty({
    type: [ThreadWorktreeDto],
    description: 'The thread\'s worktrees, oldest first: one for a REPO thread, none to many for a PROJECT thread, never any for a WORKSPACE thread (thread-grow-in-place US-002)',
  }) worktrees: ThreadWorktreeDto[];
}

/**
 * S5b 2a-D12: one `PENDING` action of a thread, as its detail shows it. The preview is the text the creator will
 * approve; `projectSlug` is the project the action acts in, which a WORKSPACE thread's action may differ from its home.
 */
export class PendingActionDto {
  @ApiProperty({ description: 'The action id, the value `koda_get_action` and the decide route take' }) id: string;
  @ApiProperty({ nullable: true, description: 'The summary approval the action opened; null while propose links it', type: String }) approvalId: string | null;
  @ApiProperty({ description: 'The koda tool the action would run' }) tool: string;
  @ApiProperty({ description: 'The preview the creator decides on' }) preview: string;
  @ApiProperty({ description: 'Slug of the project the action acts in' }) projectSlug: string;
  @ApiProperty({ description: 'When the action expires if it is not decided' }) expiresAt: Date;
  @ApiProperty({ description: 'When the action was proposed' }) createdAt: Date;
}

export class ThreadSlotHolderDto {
  @ApiProperty({ required: false }) turnId?: string;
  @ApiProperty() createdById: string;
  @ApiProperty() id: string;
  @ApiProperty() title: string;
  @ApiProperty() jobId: string;
}

export class QueuedTurnReasonDto {
  @ApiProperty({ type: Number, required: false }) hiddenHolders?: number;
  @ApiProperty({ type: [ThreadSlotHolderDto], required: false }) holders?: ThreadSlotHolderDto[];
  @ApiProperty() runnerName: string;
  @ApiProperty() reason: MisfitReason;
}

export class QueuedTurnDto {
  @ApiProperty() jobId: string;
  @ApiProperty({ format: 'date-time' }) queuedAt: string;
  @ApiProperty({ enum: UNPLACEABLE_VERDICTS.filter((verdict) => verdict !== 'fits_not_placed') })
  verdict: Exclude<(typeof UNPLACEABLE_VERDICTS)[number], 'fits_not_placed'>;
  @ApiProperty({ type: [QueuedTurnReasonDto] }) reasons: QueuedTurnReasonDto[];
}

export class ThreadDetailDto extends ThreadDto {
  @ApiProperty({ description: 'The pinned runner is unavailable and no turn is active except an unstarted SESSION' }) movable: boolean;
  @ApiProperty({ enum: ['disabled', 'archived', 'costCap', 'budgetPaused', 'runnerOffline', 'runnerOutdated', 'closing', 'turnRunning', 'inputQueueFull'], nullable: true }) sendRefusal: ThreadSendRefusal | null;
  @ApiProperty({ type: 'object', properties: { plan: { type: 'object', nullable: true, additionalProperties: true }, run: { type: 'object', nullable: true, additionalProperties: true } } }) handoff: ChatThreadHandoff;
  @ApiProperty({ type: [PendingActionDto], description: 'The thread\'s PENDING actions, oldest first (2a-D12)' }) pendingActions: PendingActionDto[];
  @ApiProperty({ type: QueuedTurnDto, nullable: true }) queuedTurn: QueuedTurnDto | null;
  @ApiProperty({
    nullable: true,
    type: Boolean,
    description: 'Whether the thread\'s pinned runner can open a draft PR (threadPublishPr); null when no runner is pinned (US-011)',
  }) publishPrSupported: boolean | null;
  @ApiProperty({
    description: 'Whether the thread\'s ticket already has an open VCS pull request (#231); false for a thread without a ticket, for a WORKSPACE thread, and when the ticket has none (ticket-spec-step US-002)',
  }) ticketOpenPr: boolean;
}

export class ThreadListDto {
  @ApiProperty({ type: [ThreadDto] }) items: ThreadDto[];
  @ApiProperty() threadsEnabled: boolean;
}

/**
 * thread-images US-005: one image of a message, as every message read answers it. The bytes come from the image read
 * route (US-008) by `id`; this shape never carries them or the storage key.
 */
export class ChatMessageImageDto {
  @ApiProperty({ description: 'The image id the read route takes' }) id: string;
  @ApiProperty({ enum: [...THREAD_IMAGE_LIMITS.mimeTypes], description: 'The type the bytes sniffed as at upload' }) mime: string;
  @ApiProperty({ nullable: true, type: Number, description: 'Null for JPEG, whose header the sniffer does not read' }) width: number | null;
  @ApiProperty({ nullable: true, type: Number }) height: number | null;
  @ApiProperty({ description: 'The image bytes were removed after its window closed; the message still lists it' }) expired: boolean;
}

export class ChatMessageDto {
  @ApiProperty() id: string;
  @ApiProperty() seq: number;
  @ApiProperty({ nullable: true }) jobId: string | null;
  @ApiProperty({ nullable: true }) turnId: string | null;
  @ApiProperty() role: string;
  @ApiProperty({ nullable: true }) authorUserId: string | null;
  @ApiProperty({ nullable: true }) clientMessageId: string | null;
  @ApiProperty({
    nullable: true, type: String, enum: ['wake'],
    description: 'What wrote a user message the person did not type: `wake` for the message a thread outcome\'s wake inserted (thread-pipeline-awareness US-007); null for every message a person or an agent sent',
  }) origin: string | null;
  @ApiProperty() content: string;
  @ApiProperty({ nullable: true }) toolSummary: unknown;
  @ApiProperty() status: string;
  @ApiProperty({ nullable: true }) errorReason: string | null;
  @ApiProperty({ nullable: true }) usage: unknown;
  @ApiProperty({ nullable: true }) costUsd: string | null;
  @ApiProperty({ nullable: true }) costSource: string | null;
  @ApiProperty({ nullable: true, type: 'object', description: 'The notes the runner reported for this message\'s expanded input; null when no input_expanded line named it (thread-mcp-composer US-006)', properties: {
    prompt: { type: 'object', properties: { serverId: { type: 'string' }, name: { type: 'string' } } },
    mentions: { type: 'array', items: { type: 'object', properties: {
      ref: { type: 'string' }, status: { type: 'string' }, note: { type: 'string' },
    } } },
  } }) inputExpansion: ChatMessageInputExpansion | null;
  @ApiProperty() createdAt: Date;
  @ApiProperty({ nullable: true, type: Date, format: 'date-time' }) firstTextAt: Date | null;
  @ApiProperty({ nullable: true, type: Date, format: 'date-time' }) turnEndedAt: Date | null;
  @ApiProperty({ type: [ChatMessageImageDto], description: 'The message\'s images in send order; empty when it carries none' }) images: ChatMessageImageDto[];
}

export class ChatMessageListDto {
  @ApiProperty({ type: [ChatMessageDto] }) items: ChatMessageDto[];
}

export class SendMessageDto {
  // thread-images US-005: the minimum of 1 is only when no image is attached, which the services check.
  @Allow() @ApiProperty({ maxLength: 32768, description: 'The message text; empty only when imageIds carries at least one image' }) text: string;
  @Allow() @ApiProperty({ pattern: '^[A-Za-z0-9_-]{1,64}$' }) clientMessageId: string;
  @Allow() @ApiProperty({
    required: false, type: [String],
    description: 'Ids of the caller\'s uploaded, unattached images to attach to this message, in send order',
  }) imageIds?: string[];
}

export class SendMessageResultDto {
  @ApiProperty({ type: ChatMessageDto }) message: ChatMessageDto;
  @ApiProperty({ nullable: true }) jobId: string | null;
}

/** thread-steer US-005: the message a discard took out of the thread's queue, as it now reads (`discarded`). */
export class DiscardMessageResultDto {
  @ApiProperty({ type: ChatMessageDto }) message: ChatMessageDto;
}

export class ChangeThreadModeDto {
  @Allow() @ApiProperty({ enum: ['read', 'ask', 'full'] }) mode: ThreadMode;
}

export class UpdateThreadDto {
  @Allow() @ApiProperty() maxCostUsd: number;
}

export class AnswerQuestionDto {
  @Allow() @ApiProperty({ minLength: 1, maxLength: 128 }) requestId: string;
  @Allow() @ApiProperty({ minLength: 1, maxLength: 32768 }) text: string;
}

/**
 * thread-agents-modes US-008: the body of an approval decision. The request id comes from the route, and the
 * decision is validated by the service so an unknown value is a 400 naming `decision` rather than a whitelist 400.
 */
export class DecideThreadApprovalDto {
  @Allow() @ApiProperty({ enum: ['allow', 'deny'], description: 'allow runs the pending tool, deny refuses it' }) decision: string;
  @Allow() @ApiPropertyOptional({
    type: 'object', additionalProperties: true,
    description: 'Optional until-next-read web trust grant, allow only: {grant, throughReadCount, confirmOmitted?}',
  }) webTrust?: unknown;
}

export class CreateThreadDto {
  @Allow() @ApiProperty({ required: false, enum: ['read', 'ask', 'full'], default: 'read' }) mode?: ThreadMode;
  @Allow() @ApiProperty({ required: false, enum: ['REPO', 'PROJECT'] }) kind?: ChatThreadKind;
  @Allow() @ApiProperty({ required: false }) repoId?: string;
  @Allow() @ApiProperty({ required: false }) feature?: string;
  @Allow() @ApiProperty({ required: false }) baseRef?: string;
  @Allow() @ApiPropertyOptional({ maxLength: 16, description: 'The ticket this REPO thread is created for, as `KEY-N` (ticket-spec-step US-001); refused on a PROJECT thread' }) ticketRef?: string;
  @Allow() @ApiProperty() title: string;
  @Allow() @ApiProperty({ required: false }) maxCostUsd?: number;
  @Allow() @ApiProperty({ type: 'object', additionalProperties: true }) backend: ThreadBackend;
}
