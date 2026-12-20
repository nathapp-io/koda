import type { ThreadFlowStatus } from '~/lib/thread-flow-status'
import type { ThreadDetailDto, ThreadPendingQuestion } from '~/lib/thread-types'

export type NeedsYouItem =
  | { kind: 'question'; question: ThreadPendingQuestion }
  | { kind: 'review'; count: number }
  | { kind: 'flow_questions'; count: number; flowId: string }

export function needsYouItems(thread: ThreadDetailDto, flowStatus: ThreadFlowStatus | null): NeedsYouItem[] {
  const items: NeedsYouItem[] = []
  if (thread.pendingQuestion) items.push({ kind: 'question', question: thread.pendingQuestion })
  const count = (thread.pendingActions?.length ?? 0) + (thread.pendingApprovals?.length ?? 0)
  if (count > 0) items.push({ kind: 'review', count })
  if (flowStatus?.kind === 'needs') {
    items.push({ kind: 'flow_questions', count: flowStatus.questionCount, flowId: flowStatus.flowId })
  }
  return items
}
