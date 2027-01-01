<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useApprovalCountdown } from '~/composables/useApprovalCountdown'
import ThreadMcpStatus from './ThreadMcpStatus.vue'
import type { HandoffJobs } from '~/lib/thread-timeline'
import type { ChatMessageDto, ThreadDetailDto } from '~/lib/thread-types'
import { buildThreadTimeline } from '~/lib/thread-timeline'
import type { MockLinks } from '~/lib/mock-api'
import type { MockDto } from '~/lib/mock-types'
import { canDiscardMessage, turnActivity, type DiscardAuthority } from '~/lib/thread-view'

/**
 * Fleet S5a §4.62 (US-006, US-004): the transcript — the pending-question card, the context-reset
 * marker, then the messages with the thread's latest write marker and PLAN/RUN cards placed among
 * them by their timestamps (`buildThreadTimeline`).
 *
 * Fleet S5b §2aw-D11 (US-005): the thread's pending assistant actions render as cards between the
 * question card and the entries, decided by the creator alone (2a-R2). A payload written before the
 * feature has no `pendingActions` and renders none.
 */
const props = withDefaults(defineProps<{
  thread: ThreadDetailDto
  messages: ChatMessageDto[]
  separateReview?: boolean
  questionElsewhere?: boolean
  isCreator: boolean
  canAnswer: boolean
  /** The loaded PLAN and RUN job details; a detail for another job is ignored by the builder. */
  jobs?: HandoffJobs
  /** The project slug, for the links on the job cards. */
  slug?: string
  /** Scoped authenticated image endpoint for this thread. */
  imageBasePath?: string
  /**
   * branch fix B5: the viewer's resolved discard authority — the scope's send key in its any-row and own-row forms plus
   * the viewer's id. The page resolves it (from the permission sets, which fail closed); a waiting message shows its
   * Discard control only where `canDiscardMessage` allows it.
   */
  discardAuthority?: DiscardAuthority
  /** The thread's mocks, for the cards under the messages. */
  mocks?: MockDto[]
  /** Where those mocks open where that is not the project of `slug`. */
  mockLinks?: MockLinks
}>(), {
  mocks: () => [],
  jobs: () => ({ plan: null, run: null }),
  slug: '',
  discardAuthority: () => ({ userId: null, anyRow: false, ownRow: false }),
})
const emit = defineEmits<{
  (event: 'answer', requestId: string, text: string): void
  /** thread-steer US-007: the page takes this waiting message back (the scope-aware discard route). */
  (event: 'discard', messageId: string): void
}>()
const { t } = useI18n()

const entries = computed(() => buildThreadTimeline(props.messages, props.thread, props.jobs))
const activity = computed(() => turnActivity(props.messages))
/** D292: the action cards count their expiry down on the thread's own clock. */
const { now } = useApprovalCountdown()
const pendingActions = computed(() => props.separateReview ? [] : props.thread.pendingActions ?? [])

function onAnswer(requestId: string, text: string): void {
  emit('answer', requestId, text)
}

function onDiscard(messageId: string): void {
  emit('discard', messageId)
}
// Track the reader's intent separately from the current scroll height. Streaming
// Markdown can resize an existing row without adding a new message.
const viewport = ref<HTMLElement | null>(null)
const transcript = ref<HTMLElement | null>(null)
const following = ref(true)
function latest() {
  const node = viewport.value
  if (!node) return
  following.value = true
  node.scrollTop = node.scrollHeight
}
/**
 * US-004: only the Latest control moves focus to the transcript. Content that streams in while the
 * reader is anywhere else (the composer, say) is followed by `latest` alone — a background arrival
 * must never pull the keyboard off what the reader is typing into.
 */
function follow(): void {
  latest()
}
function onLatest() {
  latest()
  viewport.value?.focus()
}
defineExpose({ follow })
function trackPosition() {
  const node = viewport.value
  if (node) following.value = node.scrollHeight - node.clientHeight - node.scrollTop <= 48
}
watch([viewport, transcript, () => props.thread.id], ([node, content], _, cleanup) => {
  if (!node || !content || typeof ResizeObserver === 'undefined') return
  if (window.location.hash) trackPosition()
  else latest()
  const observer = new ResizeObserver(() => {
    if (following.value) latest()
  })
  observer.observe(node)
  observer.observe(content)
  cleanup(() => observer.disconnect())
}, { flush: 'post' })
</script>

<template>
  <div class="relative min-w-0 flex-1 min-h-64">
    <div ref="viewport" class="h-full overflow-y-auto p-1 [scrollbar-width:thin] [scrollbar-color:hsl(var(--border))_transparent] dark:[color-scheme:dark]" tabindex="0" :aria-label="t('fleet.threads.timeline.transcriptLabel')" data-testid="thread-timeline" @scroll="trackPosition">
      <div ref="transcript" class="space-y-3">
        <FleetThreadsThreadQuestionCard
          v-if="!separateReview && !props.questionElsewhere && props.thread.pendingQuestion"
          :question="props.thread.pendingQuestion"
          :can-answer="props.canAnswer"
          @answer="onAnswer"
        />
        <FleetThreadsThreadActionCard
          v-for="action in pendingActions"
          :key="action.id"
          :action="action"
          :can-decide="props.isCreator"
          :now="now"
        />
        <div v-if="props.thread.session && props.thread.session.contextReset" class="rounded-md border border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground" data-testid="thread-context-reset">
          {{ t('fleet.threads.detail.contextReset') }}
        </div>
        <ThreadMcpStatus v-if="props.thread.session?.mcp" :mcp="props.thread.session.mcp" :slug="props.slug" />
        <template v-for="entry in entries" :key="entry.key">
          <FleetThreadsThreadMessage
            v-if="entry.kind === 'message'"
            :message="entry.message"
            :steered="entry.steered"
            :slug="props.slug"
            :mocks="props.mocks"
            :mock-links="props.mockLinks"
            :image-base-path="props.imageBasePath"
            :can-discard="canDiscardMessage(entry.message, props.discardAuthority)"
            @discard="onDiscard"
          />
          <FleetThreadsThreadWriteMarker v-else-if="entry.kind === 'write'" :write="entry.write" :commit-href="entry.commitHref" />
          <div v-else-if="entry.kind === 'move'" class="rounded-md border border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground" data-testid="thread-move-marker">
            {{ t('fleet.threads.detail.moved') }}
          </div>
          <FleetThreadsThreadJobCard
            v-else
            :command="entry.command"
            :handoff="entry.handoff"
            :job="entry.job"
            :slug="props.slug"
          />
        </template>
        <div v-if="activity" class="text-sm text-muted-foreground" role="status" data-testid="thread-activity">
          {{ t(`fleet.threads.activity.${activity}`) }}
        </div>
      </div>
    </div>
    <Button v-if="!following" variant="outline" size="sm" class="absolute bottom-2 left-1/2 -translate-x-1/2 shadow" data-testid="thread-latest" @click="onLatest">
      ↓ {{ t('threadReview.latest') }}
    </Button>
  </div>
  <FleetThreadsThreadQuestionCard
    v-if="separateReview && !props.questionElsewhere && props.thread.pendingQuestion"
    :question="props.thread.pendingQuestion"
    :can-answer="props.canAnswer"
    @answer="onAnswer"
  />
</template>
