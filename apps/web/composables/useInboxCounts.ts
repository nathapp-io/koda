import type { ApprovalRequestCounts } from '~/lib/approval-requests'

/** Only the layout badge polls. Inbox navigation reads the last authorized answer. */
export function useInboxCounts() {
  const owner = useAuth().user.value?.id ?? 'anonymous'
  return useState<ApprovalRequestCounts | null>(`inbox-approvals:${owner}`, () => null)
}
