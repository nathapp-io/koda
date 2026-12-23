import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { KeyedAsyncLock } from '@nathapp/nestjs-common';
import { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { ThreadEventBus } from '../../live/thread-event-bus';
import { sendThreadMessage } from '../threads/send-thread-message';
import { MOCK_COMMENT_LIMITS, composeSendText } from './mock-comment-rules';
import { MockCommentsService, type CommentView } from './mock-comments.service';
import { MockReadService } from './mock-read.service';
import { MockException } from './mock.exception';

/** The name of a user or agent that no longer exists. */
const UNKNOWN_NAME = 'Unknown';

type SendingProject = { id: string; slug: string };
type SendResult = { sent: number; messageId: string };

/**
 * Hands a mock's open comments to the thread's agent: one message, sent as the caller through the same gate and
 * command as their own message. Comments are marked sent only once that message is accepted.
 *
 * No `Mock` row lock is held across the send: the thread send commits its own transaction and then wakes the runner
 * and places the job, which an outer transaction would run before the commit. Instead sends of one mock run one at a
 * time in this process (the API is a single instance), and `clientMessageId` is derived from the comment ids, so a
 * repeat of the same set is one message however it arrives.
 */
@Injectable()
export class MockCommentSendService {
  private readonly sends = new KeyedAsyncLock();

  constructor(
    private readonly reads: MockReadService,
    private readonly comments: MockCommentsService,
    private readonly routeGate: ApprovalRouteGate,
    @Inject(AuditRecorder) private readonly audit: Pick<AuditRecorder, 'audited'>,
    private readonly threadEvents: ThreadEventBus,
  ) {}

  send(project: SendingProject, mockId: string): Promise<SendResult> {
    return this.sends.run(mockId, () => this.sendUnsent(project, mockId));
  }

  private async sendUnsent(project: SendingProject, mockId: string): Promise<SendResult> {
    const mock = await this.reads.get(project.id, mockId);
    if (mock.status === 'ARCHIVED') throw new MockException(409, 'mocks.archived');
    if (mock.threadArchived) throw new ConflictAppException({}, 'threads.archived');
    const open = await this.comments.openUnsent(project.id, mockId, MOCK_COMMENT_LIMITS.sendMax);
    if (open.length === 0) throw new MockException(409, 'mocks.nothingToSend');

    const ids = open.map((comment) => comment.id);
    const { message } = await sendThreadMessage(this.routeGate, project, mock.threadId, {
      text: composeSendText(mock, await this.authored(open)),
      clientMessageId: clientMessageIdOf(ids),
    });
    await this.markSent(project.id, mockId, ids, message.id);
    this.threadEvents.publish({ id: randomUUID(), threadId: mock.threadId, type: 'thread', at: new Date().toISOString() });
    return { sent: ids.length, messageId: message.id };
  }

  private async authored(comments: readonly CommentView[]) {
    const names = await this.comments.principalNames(comments.map(({ author }) => author.id));
    return comments.map(({ id, version, anchor, body, author }) => ({
      id, version, anchor, body, author: names.get(author.id) ?? UNKNOWN_NAME,
    }));
  }

  /** Ids and a count only: a body never reaches the audit log. */
  private markSent(projectId: string, mockId: string, ids: string[], messageId: string): Promise<void> {
    return this.audit.audited(
      () => this.comments.markSent(ids, messageId, new Date()),
      () => ({
        key: 'mock.comment', resourceType: 'mock', resourceId: mockId, projectId,
        summary: `sent ${ids.length} comments on mock ${mockId} as message ${messageId}`,
      }),
    );
  }
}

/** The thread accepts `[A-Za-z0-9_-]{1,64}` only. */
function clientMessageIdOf(commentIds: readonly string[]): string {
  const digest = createHash('sha256').update([...commentIds].sort().join(',')).digest('hex');
  return `mock-send-${digest.slice(0, 32)}`;
}
