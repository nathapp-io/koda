import { reactive, ref } from 'vue'
import type { Ref } from 'vue'

/**
 * Branch fix B3: the Needs you pager's state lives above the pager and the responsive placement. A card that is
 * replaced by navigation or by moving between the panel's pinned slot and the page column remounts, but the reader's
 * item position and question drafts stay keyed by request and active job. The page creates one state per mount and
 * hands it to both placement branches.
 */
export interface ThreadNeedsYouState {
  index: Ref<number>
  drafts: Record<string, string>
}

export function createThreadNeedsYouState(): ThreadNeedsYouState {
  return { index: ref(0), drafts: reactive<Record<string, string>>({}) }
}
