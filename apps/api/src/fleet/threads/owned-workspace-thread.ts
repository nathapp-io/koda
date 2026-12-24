import { NotFoundAppException } from '@nathapp/nestjs-common';
import type { ChatThreadRecord, ChatThreadRepository } from './domain/chat-thread.domain';

/**
 * The WORKSPACE thread `id` that `userId` created; anything else answers as a thread that does not exist. The one
 * ownership rule of the workspace thread routes and of the mock routes under them.
 */
export async function requireOwnedWorkspaceThread(
  threads: Pick<ChatThreadRepository, 'get'>,
  userId: string,
  id: string,
): Promise<ChatThreadRecord> {
  const thread = await threads.get({ kind: 'workspace', userId }, id);
  if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
  return thread;
}
