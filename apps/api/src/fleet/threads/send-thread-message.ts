import { ApprovalPending } from '../../approvals/route/approval-pending';
import type { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import type { SendMessageDto } from './dto/thread.dto';
import { THREAD_ROUTE_VARIANTS } from './thread-route.commands';
import type { ThreadsService } from './threads.service';
import { WORKSPACE_THREAD_ROUTE_VARIANTS } from './workspace-thread-route.commands';
import type { WorkspaceThreadsService } from './workspace-threads.service';

/**
 * One person's or agent's message into a project thread, as the current actor: the `thread.message.send` route gate
 * and its registered command. Every caller that sends on a principal's behalf goes through here, so the authority,
 * the refusals and the approval hold are the message route's. A held send is thrown as `ApprovalPending`, which the
 * calling handler's `@ApprovalGated()` answers.
 */
export async function sendThreadMessage(
  routeGate: Pick<ApprovalRouteGate, 'run'>,
  project: { id: string; slug: string },
  threadId: string,
  message: SendMessageDto,
): Promise<Awaited<ReturnType<ThreadsService['sendMessage']>>> {
  const outcome = await routeGate.run<Awaited<ReturnType<ThreadsService['sendMessage']>>>({
    key: 'thread.message.send', variant: THREAD_ROUTE_VARIANTS.message, projectId: project.id,
    input: { slug: project.slug, projectId: project.id, id: threadId, message },
  });
  if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
  return outcome.result;
}

/**
 * The same for a WORKSPACE thread of the current actor: the `thread.workspace.message.send` route gate, which belongs
 * to no project, and its registered command.
 */
export async function sendWorkspaceThreadMessage(
  routeGate: Pick<ApprovalRouteGate, 'run'>,
  threadId: string,
  message: SendMessageDto,
): Promise<Awaited<ReturnType<WorkspaceThreadsService['sendMessage']>>> {
  const outcome = await routeGate.run<Awaited<ReturnType<WorkspaceThreadsService['sendMessage']>>>({
    key: 'thread.workspace.message.send', variant: WORKSPACE_THREAD_ROUTE_VARIANTS.message, projectId: null,
    input: { id: threadId, message },
  });
  if (outcome.status === 'pending') throw new ApprovalPending(outcome.request);
  return outcome.result;
}
