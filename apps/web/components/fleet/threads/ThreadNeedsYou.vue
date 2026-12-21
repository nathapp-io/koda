<script setup lang="ts">
import { computed, watch } from 'vue'
import { createThreadNeedsYouState, type ThreadNeedsYouState } from '~/composables/useThreadNeedsYouState'
import type { ThreadReviewCoordinator } from '~/composables/useThreadReviewCoordinator'
import type { ThreadActionResult } from '~/lib/thread-controller'
import type { NeedsYouItem } from '~/lib/thread-needs-you'
import { inboxHref } from '~/lib/approval-requests'
import type { ThreadApprovalDecision, ThreadDetailDto, ThreadWebTrust } from '~/lib/thread-types'

const props = defineProps<{
  slug: string
  thread: ThreadDetailDto
  items: NeedsYouItem[]
  mode: 'section' | 'one'
  canAnswer: boolean
  isCreator: boolean
  decide: (id: string, decision: ThreadApprovalDecision, webTrust?: ThreadWebTrust) => Promise<ThreadActionResult>
  /** Branch fix B3: page-owned state so paging and a responsive placement switch keep drafts and position. */
  state?: ThreadNeedsYouState
  /** Whole-branch review B3/B13: the page-owned review coordinator/state shared across placements and remounts. */
  reviewCoordinator?: ThreadReviewCoordinator
}>()
const emit = defineEmits<{ (event: 'answer', requestId: string, text: string): void }>()
const { t } = useI18n()
const state = props.state ?? createThreadNeedsYouState()
const index = state.index
watch(() => props.items.length, length => { index.value = length === 0 ? 0 : Math.min(index.value, length - 1) }, { immediate: true })
const visibleItems = computed(() => props.mode === 'one'
  ? props.items.slice(index.value, index.value + 1)
  : props.items)
const reviewActions = computed(() => props.thread.pendingActions ?? [])
const reviewApprovals = computed(() => props.thread.pendingApprovals ?? [])
const activeJobKey = computed(() => props.thread.activeJob?.id ?? '')
watch(activeJobKey, () => { index.value = 0 })
const draftKey = (requestId: string): string => `${activeJobKey.value}:${requestId}`
const draftFor = (requestId: string): string => state.drafts[draftKey(requestId)] ?? ''
function setDraft(requestId: string, text: string): void {
  state.drafts[draftKey(requestId)] = text
}
function itemKey(item: NeedsYouItem): string {
  const job = activeJobKey.value
  if (item.kind === 'question') return `question:${job}:${item.question.requestId}`
  if (item.kind === 'flow_questions') return `flow_questions:${job}:${item.flowId}`
  if (item.kind === 'flow_approval') return `flow_approval:${job}:${item.flowId}`
  return `review:${job}`
}
function onAnswer(requestId: string, text: string): void {
  emit('answer', requestId, text)
}
</script>

<template>
  <section v-if="props.items.length" class="min-w-0 space-y-2" data-testid="thread-needs-you">
    <div v-if="props.mode === 'section'" class="flex items-center gap-2">
      <h2 class="text-sm font-semibold">{{ t('fleet.threads.needsYou.title') }}</h2>
    </div>
    <div v-else class="flex items-center justify-between gap-2">
      <h2 class="text-sm font-semibold">{{ t('fleet.threads.needsYou.title') }}</h2>
      <div class="flex items-center gap-2 text-sm">
        <span aria-live="polite">{{ t('fleet.threads.needsYou.position', { index: index + 1, count: props.items.length }) }}</span>
        <Button size="sm" variant="outline" :disabled="index === 0" data-testid="needs-you-prev" @click="index = Math.max(0, index - 1)">{{ t('fleet.threads.needsYou.previous') }}</Button>
        <Button size="sm" variant="outline" :disabled="index >= props.items.length - 1" data-testid="needs-you-next" @click="index = Math.min(props.items.length - 1, index + 1)">{{ t('fleet.threads.needsYou.next') }}</Button>
      </div>
    </div>
    <div
      v-for="(item, itemIndex) in visibleItems"
      :key="itemKey(item)"
      :id="itemIndex === 0 ? 'needs-you-first' : undefined"
      :tabindex="itemIndex === 0 ? -1 : undefined"
      class="min-w-0"
    >
      <FleetThreadsThreadQuestionCard
        v-if="item.kind === 'question'"
        :question="item.question"
        :can-answer="props.canAnswer"
        :draft="draftFor(item.question.requestId)"
        @update:draft="text => setDraft(item.question.requestId, text)"
        @answer="onAnswer"
      />
      <FleetThreadsThreadReview
        v-else-if="item.kind === 'review'"
        :actions="reviewActions"
        :approvals="reviewApprovals"
        :is-creator="props.isCreator"
        :can-answer="props.canAnswer"
        :decide="props.decide"
        :coordinator="props.reviewCoordinator"
        :job-key="activeJobKey"
      />
      <NuxtLink
        v-else-if="item.kind === 'flow_approval'"
        :to="inboxHref(props.slug, item.approvalRequestId)"
        class="flex items-center justify-between gap-3 rounded-md border border-border bg-card p-3 text-sm hover:bg-muted"
        data-testid="needs-you-flow-approval"
      >
        <span>{{ t('fleet.threads.needsYou.flowApproval') }}</span>
        <span aria-hidden="true">→</span>
      </NuxtLink>
      <NuxtLink
        v-else-if="item.kind === 'flow_questions'"
        :to="`/${props.slug}/flows/${item.flowId}`"
        class="flex items-center justify-between gap-3 rounded-md border border-border bg-card p-3 text-sm hover:bg-muted"
        data-testid="needs-you-flow"
      >
        <span>{{ t('fleet.threads.needsYou.flowQuestions', { count: item.count }) }}</span>
        <span aria-hidden="true">→</span>
      </NuxtLink>
    </div>
  </section>
</template>
