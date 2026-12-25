import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { KeyedAsyncLock } from '@nathapp/nestjs-common';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { ThreadEventBus } from '../../live/thread-event-bus';
import { CHAT_THREAD_REPOSITORY, type ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import { MOCK_SEND_ID_PREFIX } from '../threads/reserved-client-message-ids';
import type { SendMessageDto } from '../threads/dto/thread.dto';
import { sendThreadMessage, sendWorkspaceThreadMessage } from '../threads/send-thread-message';
import { UNDELIVERED_MESSAGE_STATUSES } from '../threads/thread-undelivered-hooks';
import { MOCK_COMMENT_LIMITS, composeSendText } from './mock-comment-rules';
import type { CommentRead } from './mock-comment.repository';
import { MockCommentsService, type UnsentCommentView } from './mock-comments.service';
import { MockReadService } from './mock-read.service';
import { MockException } from './mock.exception';
import { auditProjectId, mockKey, type MockScope, type ProjectMockScope } from './mock-scope';
import type { Actor } from './mocks.service';

/** Messages tried for one call, each but the first replacing one that was discarded or errored. */
const SEND_ATTEMPTS = 10;
/** The name of a user or agent that no longer exists. */
const UNKNOWN_NAME = 'Unknown';

/** The door a send comes through; the project's message route also names the project by its slug. */
export type MockSendScope = (ProjectMockScope & { slug: string }) | Extract<MockScope, { kind: 'workspace' }>;
/** `changed` counts the comments the delivered message carried that changed meanwhile, and so stay unsent. */
type SendResult = { sent: number; messageId: string | null; changed: number };
type Marked = Pick<SendResult, 'sent' | 'changed'>;
/** `mine` narrows the send to the comments `actor` wrote or was the last to act on. */
type SendOptions = { mine: boolean; actor: Actor };

/**
 * Hands a mock's open comments to the thread's agent: one message, sent as the caller through the same gate and
 * command as their own message to that thread. Comments are marked sent only once that message is accepted, and never for a
 * message that was discarded or errored. One that dies later gives its comments back (`MockCommentUnsendHook`). A
 * held send is recorded on its comments, which are marked when its message is created (`MockCommentDeliveredHook`).
 * Neither mark reaches a comment a person edited, replied to or reopened after the send read it: it goes with the
 * next send.
 *
 * No `Mock` row lock is held across the send: the thread send commits its own transaction and then wakes the runner
 * and places the job, which an outer transaction would run before the commit. Instead sends of one mock run one at a
 * time in this process (the API is a single instance), and `clientMessageId` is derived from the message text and
 * each comment's `sendSeq`, so a repeat of the same send is one message however it arrives, and changed text, or a
 * comment a person has changed or that has returned to unsent since, makes a new one.
 */
@Injectable()
export class MockCommentSendService {
  private readonly logger = new Logger(MockCommentSendService.name);
  private readonly sends = new KeyedAsyncLock();

  constructor(
    private readonly reads: MockReadService,
    private readonly comments: MockCommentsService,
    private readonly routeGate: ApprovalRouteGate,
    @Inject(AuditRecorder) private readonly audit: Pick<AuditRecorder, 'audited'>,
    private readonly threadEvents: ThreadEventBus,
    @Inject(CHAT_THREAD_REPOSITORY) private readonly threads: Pick<ChatThreadRepository, 'threadGate' | 'messageStatus' | 'messageIdOf'>,
  ) {}

  async send(scope: MockSendScope, mockId: string, options?: SendOptions): Promise<SendResult> {
    const by = options?.mine ? options.actor : undefined;
    return this.sends.run(mockId, () => this.sendUnsent(scope, mockId, by));
  }

  private async sendUnsent(scope: MockSendScope, mockId: string, by?: Actor): Promise<SendResult> {
    const mock = await this.reads.get(scope, mockId);
    if (mock.status === 'ARCHIVED') throw new MockException(409, 'mocks.archived');
    if (mock.threadArchived) throw new ConflictAppException({}, 'threads.archived');
    const open = await this.comments.openUnsent(scope, mockId, MOCK_COMMENT_LIMITS.sendMax, by);
    if (open.length === 0) {
      // A `mine` caller must tell this apart from a refusal, which leaves its comments to be sent later.
      if (by) return { sent: 0, messageId: null, changed: 0 };
      throw new MockException(409, 'mocks.nothingToSend');
    }

    const text = composeSendText(mock, await this.authored(open));
    const read = open.map(({ id, sendSeq }) => ({ id, sendSeq }));
    const messageId = await this.deliver(scope, mock, read, text);
    const { sent, changed } = await this.markSent(scope, mock, read, messageId);
    if (sent > 0) this.announce(mock.threadId);
    return { sent, messageId, changed };
  }

  private announce(threadId: string): void {
    this.threadEvents.publish({ id: randomUUID(), threadId, type: 'thread', at: new Date().toISOString() });
  }

  /**
   * A request can be approved before its comments were marked as waiting, and then its message was stored with nothing
   * to mark. The caller is told about the request whatever happens here: a repeated send heals what this leaves.
   */
  private async markDecided(scope: MockSendScope, mock: { id: string; threadId: string }, read: readonly CommentRead[], clientMessageId: string): Promise<void> {
    try {
      const messageId = await this.threads.messageIdOf(mock.threadId, clientMessageId);
      if (messageId === null) return;
      const { sent } = await this.markSent(scope, mock, read, messageId);
      if (sent > 0) this.announce(mock.threadId);
    } catch (error) {
      this.logger.warn(`Left the comments of mock ${mock.id} marked as waiting: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * The thread deduplicates on `clientMessageId` whatever became of the message, so a discarded or errored one
   * comes back as it is. It will never reach the agent: the text is sent again under an id that names it.
   */
  private async deliver(
    scope: MockSendScope,
    mock: { id: string; threadId: string },
    read: readonly CommentRead[],
    text: string,
  ): Promise<string> {
    let deadId: string | undefined;
    for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt += 1) {
      const clientMessageId = clientMessageIdOf(mock.id, text, read, deadId);
      const { message } = await this.post(scope, mock.threadId, { text, clientMessageId })
        .catch(async (error: unknown) => {
          if (error instanceof ApprovalPending) {
            await this.comments.markPending(read, clientMessageId);
            await this.markDecided(scope, mock, read, clientMessageId);
          }
          throw error;
        });
      if (!UNDELIVERED_MESSAGE_STATUSES.includes(message.status)) return message.id;
      deadId = message.id;
    }
    throw new MockException(409, 'mocks.sendDiscarded');
  }

  /** The message route of the thread behind this door. */
  private post(scope: MockSendScope, threadId: string, message: SendMessageDto) {
    return scope.kind === 'project'
      ? sendThreadMessage(this.routeGate, { id: scope.projectId, slug: scope.slug }, threadId, message)
      : sendWorkspaceThreadMessage(this.routeGate, threadId, message);
  }

  private async authored(comments: readonly UnsentCommentView[]) {
    const names = await this.comments.principalNames(comments.map(({ author }) => author.id));
    return comments.map(({ id, version, anchor, body, author, replies }) => ({
      id, version, anchor, body,
      author: names.get(author.id) ?? UNKNOWN_NAME,
      authorRef: `${author.type.toLowerCase()}:${author.id}`,
      // The view holds the replies that are not deleted.
      replies: replies.length,
    }));
  }

  /**
   * The message can die between the send and here: the send's own waiting check may already have refused it. Its
   * status is read again under the thread row lock, which whatever discards or errors it takes too.
   *
   * The audit entry holds ids and a count only: a body never reaches the audit log. Nothing marked, no entry.
   */
  private markSent(
    scope: MockSendScope,
    mock: { id: string; threadId: string },
    read: readonly CommentRead[],
    messageId: string,
  ): Promise<Marked> {
    return this.audit.audited(
      async (): Promise<Marked> => {
        await this.threads.threadGate(mock.threadId, { lock: true });
        const status = await this.threads.messageStatus(messageId);
        if (status !== null && UNDELIVERED_MESSAGE_STATUSES.includes(status)) return { sent: 0, changed: 0 };
        const sent = await this.comments.markSent(read, messageId, new Date());
        // The marked rows stay locked until commit, so none of them can be counted here as well.
        return { sent, changed: await this.comments.countChanged(read) };
      },
      ({ sent }) => (sent === 0 ? [] : {
        key: mockKey(scope, 'comment'), resourceType: 'mock', resourceId: mock.id,
        projectId: auditProjectId(scope),
        summary: `sent ${sent} comments on mock ${mock.id} as message ${messageId}`,
      }),
    );
  }
}

function clientMessageIdOf(mockId: string, text: string, comments: readonly CommentRead[], deadId?: string): string {
  const seqs = comments.map(({ id, sendSeq }) => `${id}:${sendSeq}`).sort().join(',');
  const parts = [mockId, text, seqs, ...(deadId === undefined ? [] : [deadId])];
  const digest = createHash('sha256').update(parts.join('\n')).digest('hex');
  return `${MOCK_SEND_ID_PREFIX}${digest.slice(0, 32)}`;
}
