import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import type { MockRecord } from './mock.repository';
import type { MockScope } from './mock-scope';

/**
 * The owner rule of the ownable mock keys: a mock is the caller's own when they created its thread. A thread without a
 * creator type is a user's. The workspace door reaches only the caller's own threads, so there the answer is always
 * yes; the caller has checked the mock against the scope first.
 */
export async function ownsMockThread(
  threads: Pick<ChatThreadRepository, 'get'>,
  actor: { type: string; id: string },
  mock: Pick<MockRecord, 'projectId' | 'threadId'>,
  scope: MockScope,
): Promise<boolean> {
  if (scope.kind === 'workspace') return true;
  const thread = await threads.get({ kind: 'project', projectId: mock.projectId }, mock.threadId);
  return !!thread && thread.createdById === actor.id && (thread.createdByType ?? 'USER') === actor.type;
}
