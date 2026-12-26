<script setup lang="ts">
import { computed, ref } from 'vue'
import { Dialog, DialogContent, DialogTitle } from '~/components/ui/dialog'
import type { ChatMessageDto, ChatMessageImage } from '~/lib/thread-types'
import { renderThreadMarkdown } from '~/lib/thread-markdown'
import { parseSystemNote } from '~/lib/thread-system-note'
import { formatTurnSeconds, turnTiming } from '~/lib/thread-view'
import { useLocalDates } from '~/lib/local-dates'
import { mockForEntry } from '~/lib/mock-frame'
import { projectMockLinks, type MockLinks } from '~/lib/mock-api'
import type { MockDto } from '~/lib/mock-types'
import FleetThreadsThreadMockCard from '~/components/fleet/threads/ThreadMockCard.vue'
import FleetThreadsThreadToolChip from '~/components/fleet/threads/ThreadToolChip.vue'

/**
 * Fleet S5a §4.62 (US-006): one transcript row.
 *
 * B4-D1: an assistant `content` is the ONE runner/agent string rendered as HTML, through
 * `renderThreadMarkdown` (sanitized, images removed, koda ticket/job paths linked). Everything
 * else — user messages, `errorReason`, tool text — stays `{{ }}` interpolation only, never `v-html`.
 *
 * fleet S5b (US-006): the project `slug` is what turns `/<slug>/tickets/<ref>` and
 * `/<slug>/fleet/jobs/<id>` inside that content into links.
 *
 * thread-steer US-007: a sent message is no longer simply "sent" — during a turn it is `steering` (the running turn
 * will take it), `steered` (it did), `waiting` (it starts the next turn, and the author may still take it back with
 * Discard) or `discarded`. Each is rendered as a label from `fleet.threads.message.state`; only `waiting` offers the
 * Discard control, it asks the page to run the action rather than calling the API itself, and the page's resolved
 * `canDiscard` decides whether this viewer sees it at all (branch fix B5).
 */
const TERMINAL_STATUSES: readonly string[] = ['errored', 'cancelled', 'timed_out', 'interrupted']

/** thread-steer US-007: the statuses that carry a label of their own, and the key each one renders. */
const STATE_KEYS: Record<string, string> = {
  steering: 'fleet.threads.message.state.steering',
  steered: 'fleet.threads.message.state.steered',
  waiting: 'fleet.threads.message.state.waiting',
  discarded: 'fleet.threads.message.state.discarded',
}

/** A message the author may still take back: the turn that will run it has not started. */
const WAITING = 'waiting'
const REFUSAL_KEYS: Record<string, string> = {
  disabled: 'disabled', archived: 'archived', costCap: 'costCap', budgetPaused: 'budgetPaused',
  runnerOffline: 'runnerOffline', runnerOutdated: 'runnerOutdated', closing: 'closing',
  turnRunning: 'turnRunning', inputQueueFull: 'inputQueueFull', permissions: 'permissions',
}
const GENERIC_SEND_ERROR = 'fleet.threads.refusal.couldNotSend'
/** The `errorReason` codes of a turn that never ran, each with a sentence of its own. */
const FAILURE_KEYS: Readonly<Record<string, string>> = {
  model_not_found: 'fleet.threads.message.modelUnavailable',
  secret_store_unavailable: 'fleet.threads.message.variables.storeUnavailable',
  variables_limit: 'fleet.threads.message.variables.limit',
  variables_timeout: 'fleet.threads.message.variables.timeout',
}

const props = withDefaults(defineProps<{
  message: ChatMessageDto
  slug?: string
  imageBasePath?: string
  /**
   * branch fix B5: whether this viewer may take this waiting message back. The transcript passes the page's resolved
   * answer (`canDiscardMessage` over the viewer's send grants and the message's author); `undefined` keeps the control
   * for a mount that names no viewer — a component test — because the gate itself is the page's and it fails closed
   * while the caller's keys are unknown.
   */
  canDiscard?: boolean
  /** True only when the timeline positioned this steered message inside its assistant turn. */
  steered?: boolean
  /** The thread's mocks. */
  mocks?: MockDto[]
  /** Where those mocks open; without it the project of `slug`. */
  mockLinks?: MockLinks
}>(), { canDiscard: true, steered: false, mocks: () => [] })
const emit = defineEmits<{
  /** thread-steer US-007: take back this waiting message (the page runs the discard route). */
  (event: 'discard', messageId: string): void
}>()
const i18n = useI18n()
const { t } = i18n
const dates = useLocalDates(i18n)

/** R3-25: a user message sits right in a primary tint; an assistant message keeps the card tint on the left. */
const isUser = computed(() => props.message.role === 'user')
const authorKey = computed(() => isUser.value && props.message.origin === 'wake'
  ? 'fleet.threads.message.wake'
  : isUser.value ? 'fleet.threads.message.you' : 'fleet.threads.message.assistant')
const bubbleClass = computed(() => (isUser.value ? 'ml-auto w-fit border-primary/30 bg-primary/10' : 'border-border bg-card'))
const selectedImage = ref<string | null>(null)
/** The i18n key of this message's queued/steered/discarded state, or null for a settled message. */
const stateKey = computed(() => STATE_KEYS[props.message.status] ?? null)
const canDiscard = computed(() => props.message.status === WAITING && props.canDiscard)
const errorReasonKey = computed(() => {
  const reason = props.message.errorReason?.replace(/^threads\./, '')
  if (reason && Object.prototype.hasOwnProperty.call(FAILURE_KEYS, reason)) return FAILURE_KEYS[reason]
  const refusal = reason && Object.prototype.hasOwnProperty.call(REFUSAL_KEYS, reason) ? REFUSAL_KEYS[reason] : undefined
  return refusal ? `fleet.threads.refusal.${refusal}` : GENERIC_SEND_ERROR
})

function discard(): void {
  emit('discard', props.message.id)
}

/** Only construct a same-origin API URL from a clean scoped path and the server-owned id. */
function imageSrc(image: ChatMessageImage): string | null {
  const base = props.imageBasePath
  if (!base || !base.startsWith('/') || base.startsWith('//') || /[?#\\\\]/.test(base) || base.split('/').some(segment => segment === '.' || segment === '..') || image.id.length === 0) return null
  const normalizedBase = base.endsWith('/') ? base.slice(0, -1) : base
  return `/api${normalizedBase}/${encodeURIComponent(image.id)}`
}
const timing = computed(() => turnTiming(props.message))
const timingKey = computed(() => {
  if (!timing.value) return null
  if (timing.value.firstTextSeconds !== null && timing.value.totalSeconds !== null) return 'fleet.threads.message.timing.both'
  return timing.value.firstTextSeconds !== null
    ? 'fleet.threads.message.timing.firstOnly'
    : 'fleet.threads.message.timing.totalOnly'
})
const timingParams = computed(() => ({
  first: timing.value?.firstTextSeconds === null || timing.value?.firstTextSeconds === undefined ? undefined : formatTurnSeconds(timing.value.firstTextSeconds),
  total: timing.value?.totalSeconds === null || timing.value?.totalSeconds === undefined ? undefined : formatTurnSeconds(timing.value.totalSeconds),
}))
const systemNote = computed(() => props.message.role === 'system' ? parseSystemNote(props.message.content) : null)
const systemNoteFlowHref = computed(() => systemNote.value && 'flowId' in systemNote.value && props.slug
  ? `/${props.slug}/flows/${encodeURIComponent(systemNote.value.flowId)}`
  : '')
const systemNoteJobHref = computed(() => systemNote.value?.kind === 'flow_step' && props.slug
  ? `/${props.slug}/fleet/jobs/${encodeURIComponent(systemNote.value.jobId)}`
  : '')
const systemNoteReasonKey = computed(() => systemNote.value?.kind === 'flow_stopped'
  ? `fleet.flows.stopReason.${systemNote.value.reason}`
  : '')
const systemNoteDetail = computed(() => systemNote.value?.kind === 'flow_stopped' && systemNote.value.detail
  ? ` — ${systemNote.value.detail}`
  : '')
const systemNotePr = computed(() => systemNote.value && 'prNumber' in systemNote.value && systemNote.value.prNumber !== null
  ? ` (PR #${systemNote.value.prNumber})`
  : '')
const calls = computed(() => props.message.toolSummary ?? [])
/** The mock versions this message's successful calls stored; they show outside the folded activity. */
const resolvedMockLinks = computed(() => props.mockLinks ?? (props.slug ? projectMockLinks(props.slug) : null))
const mockCards = computed(() => {
  const links = resolvedMockLinks.value
  if (!links) return []
  return calls.value.flatMap((call) => {
    const found = mockForEntry(props.mocks, call)
    return found
      ? [{ callId: call.callId, to: links.viewer(found.mock.id, found.version.version), approval: links.features.approval, ...found }]
      : []
  })
})
const problems = computed(() => calls.value.filter(call => call.decision === 'deny' || call.isError
  || (call.isError === null && props.message.status !== 'streaming')).length)
</script>

<template>
  <div
    v-if="props.message.role === 'system'"
    class="rounded-md border border-border bg-muted p-3 text-sm text-muted-foreground"
    data-testid="thread-system-note"
    :title="systemNote ? props.message.content : undefined"
  >
    <div class="font-medium">{{ t('fleet.threads.message.system') }}</div>
    <div class="mt-1 whitespace-pre-wrap break-words">
      <template v-if="systemNote?.kind === 'flow_started'"><i18n-t keypath="fleet.threads.systemNote.flowStarted" tag="span"><template #flow><NuxtLink v-if="systemNoteFlowHref" :to="systemNoteFlowHref" class="text-link hover:underline">{{ t('fleet.threads.systemNote.flow') }}</NuxtLink><span v-else>{{ t('fleet.threads.systemNote.flow') }}</span></template><template #feature>{{ systemNote.feature }}</template></i18n-t></template>
      <template v-else-if="systemNote?.kind === 'flow_step'"><i18n-t keypath="fleet.threads.systemNote.flowStep" tag="span"><template #flow><NuxtLink v-if="systemNoteFlowHref" :to="systemNoteFlowHref" class="text-link hover:underline">{{ t('fleet.threads.systemNote.flow') }}</NuxtLink><span v-else>{{ t('fleet.threads.systemNote.flow') }}</span></template><template #feature>{{ systemNote.feature }}</template><template #step>{{ systemNote.step }}</template><template #job><NuxtLink v-if="systemNoteJobHref" :to="systemNoteJobHref" class="text-link hover:underline">{{ t('fleet.threads.systemNote.job') }}</NuxtLink><span v-else>{{ t('fleet.threads.systemNote.job') }}</span></template></i18n-t></template>
      <template v-else-if="systemNote?.kind === 'flow_stopped'"><i18n-t keypath="fleet.threads.systemNote.flowStopped" tag="span"><template #flow><NuxtLink v-if="systemNoteFlowHref" :to="systemNoteFlowHref" class="text-link hover:underline">{{ t('fleet.threads.systemNote.flow') }}</NuxtLink><span v-else>{{ t('fleet.threads.systemNote.flow') }}</span></template><template #feature>{{ systemNote.feature }}</template><template #reason>{{ t(systemNoteReasonKey) }}</template><template #detail>{{ systemNoteDetail }}</template></i18n-t></template>
      <template v-else-if="systemNote?.kind === 'flow_completed'"><i18n-t keypath="fleet.threads.systemNote.flowCompleted" tag="span"><template #flow><NuxtLink v-if="systemNoteFlowHref" :to="systemNoteFlowHref" class="text-link hover:underline">{{ t('fleet.threads.systemNote.flow') }}</NuxtLink><span v-else>{{ t('fleet.threads.systemNote.flow') }}</span></template><template #feature>{{ systemNote.feature }}</template><template #pr>{{ systemNotePr }}</template></i18n-t></template>
      <template v-else-if="systemNote?.kind === 'flow_feature_ready'"><i18n-t keypath="fleet.threads.systemNote.flowFeatureReady" tag="span"><template #flow><NuxtLink v-if="systemNoteFlowHref" :to="systemNoteFlowHref" class="text-link hover:underline">{{ t('fleet.threads.systemNote.flow') }}</NuxtLink><span v-else>{{ t('fleet.threads.systemNote.flow') }}</span></template><template #feature>{{ systemNote.feature }}</template><template #pr>{{ systemNotePr }}</template></i18n-t></template>
      <template v-else-if="systemNote?.kind === 'flow_waiting_merge'"><i18n-t keypath="fleet.threads.systemNote.flowWaitingMerge" tag="span"><template #flow><NuxtLink v-if="systemNoteFlowHref" :to="systemNoteFlowHref" class="text-link hover:underline">{{ t('fleet.threads.systemNote.flow') }}</NuxtLink><span v-else>{{ t('fleet.threads.systemNote.flow') }}</span></template></i18n-t></template>
      <template v-else-if="systemNote?.kind === 'flow_questions'"><i18n-t keypath="fleet.threads.systemNote.flowQuestions" tag="span"><template #flow><NuxtLink v-if="systemNoteFlowHref" :to="systemNoteFlowHref" class="text-link hover:underline">{{ t('fleet.threads.systemNote.flow') }}</NuxtLink><span v-else>{{ t('fleet.threads.systemNote.flow') }}</span></template><template #feature>{{ systemNote.feature }}</template><template #step>{{ systemNote.step }}</template><template #count>{{ systemNote.count }}</template></i18n-t></template>
      <template v-else-if="systemNote?.kind === 'request_done'"><i18n-t keypath="fleet.threads.systemNote.requestDone" tag="span"><template #tool>{{ systemNote.tool }}</template><template #result>{{ systemNote.result }}</template></i18n-t></template>
      <template v-else>{{ props.message.content }}</template>
    </div>
  </div>
  <div v-else class="min-w-0 max-w-full rounded-md border p-3 text-sm" :class="bubbleClass" data-testid="thread-message">
    <div class="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span class="font-medium text-foreground" data-testid="thread-message-author">{{ t(authorKey) }}</span>
      <time :datetime="props.message.createdAt">{{ dates.dateTime(props.message.createdAt) }}</time>
    </div>
    <div
      v-if="props.message.role === 'assistant' && props.message.content"
      class="markdown-body overflow-x-auto break-words"
      v-html="renderThreadMarkdown(props.message.content, props.slug)"
    />
    <div v-else class="whitespace-pre-wrap break-words">{{ props.message.content }}</div>

    <div v-if="timing && timingKey" class="mt-1 text-xs text-muted-foreground" data-testid="thread-turn-timing">
      {{ t(timingKey, timingParams) }}
    </div>

    <div v-if="isUser && props.message.inputExpansion" class="mt-2 space-y-1 text-xs text-muted-foreground" data-testid="thread-message-expansion">
      <div v-if="props.message.inputExpansion.prompt">/{{ props.message.inputExpansion.prompt.serverId }}:{{ props.message.inputExpansion.prompt.name }}</div>
      <div v-for="mention in props.message.inputExpansion.mentions" :key="mention.ref" class="flex flex-wrap gap-2">
        <span>{{ mention.ref }}</span><span>{{ mention.note }}</span>
      </div>
    </div>

    <div
      v-if="isUser && props.message.images?.length"
      class="mt-3 flex flex-wrap gap-2"
      data-testid="thread-message-images"
    >
      <template v-for="image in props.message.images" :key="image.id">
        <div v-if="image.expired" class="flex h-24 w-24 items-center justify-center rounded-md border border-border bg-muted p-2 text-center text-xs text-muted-foreground">
          {{ t('fleet.threads.images.expired') }}
        </div>
        <button
          v-else-if="imageSrc(image)"
          type="button"
          class="overflow-hidden rounded-md border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          :aria-label="t('fleet.threads.images.open')"
          @click="selectedImage = imageSrc(image)"
        >
          <img :src="imageSrc(image) ?? undefined" :alt="t('fleet.threads.images.open')" loading="lazy" class="h-24 w-24 object-cover" />
        </button>
      </template>
    </div>

    <Dialog :open="selectedImage !== null" @update:open="(open: boolean) => { if (!open) selectedImage = null }">
      <DialogContent v-if="selectedImage" data-testid="thread-image-dialog" class="max-w-5xl border-border bg-background p-4">
        <DialogTitle class="sr-only">{{ t('fleet.threads.images.fullSize') }}</DialogTitle>
        <img :src="selectedImage" :alt="t('fleet.threads.images.fullSize')" class="max-h-[85vh] max-w-full object-contain" />
      </DialogContent>
    </Dialog>

    <div v-if="props.message.status === 'streaming'" class="mt-1 inline-flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="thread-streaming">
      <span class="h-1.5 w-1.5 animate-pulse rounded-full bg-primary" aria-hidden="true" />
      <span>{{ t('fleet.threads.detail.streaming') }}</span>
    </div>

    <span v-if="props.steered" class="inline-flex rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground" data-testid="thread-steered-mark">{{ t('fleet.threads.message.steeredMark') }}</span>

    <div
      v-if="stateKey !== null"
      class="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
      data-testid="thread-message-state"
    >
      <span data-testid="thread-message-state-label">{{ t(stateKey) }}</span>
      <Button
        v-if="canDiscard"
        type="button"
        variant="outline"
        size="sm"
        data-testid="thread-message-discard"
        @click="discard"
      >{{ t('fleet.threads.message.discard') }}</Button>
    </div>

    <div
      v-if="TERMINAL_STATUSES.includes(props.message.status)"
      class="mt-1 text-xs text-muted-foreground"
      data-testid="thread-terminal"
    >
      {{ t(`fleet.threads.detail.status.${props.message.status}`) }}<span v-if="props.message.errorReason"> — {{ t(errorReasonKey) }}</span>
    </div>

    <div v-if="mockCards.length" class="mt-2 space-y-2">
      <FleetThreadsThreadMockCard
        v-for="card in mockCards"
        :key="card.callId"
        :to="card.to"
        :approval="card.approval"
        :mock="card.mock"
        :version="card.version"
      />
    </div>

    <details v-if="calls.length" class="mt-2 min-w-0">
      <summary class="cursor-pointer text-sm text-muted-foreground">
        {{ t('threadReview.activity', { count: calls.length }) }}
        <span v-if="problems" class="text-status-rejected"> · {{ t('threadReview.issues', { count: problems }) }}</span>
      </summary>
      <div class="mt-2 space-y-1 [overflow-wrap:anywhere]">
        <FleetThreadsThreadToolChip
          v-for="entry in calls"
          :key="entry.callId"
          :entry="entry"
          :message-status="props.message.status"
        />
      </div>
    </details>
  </div>
</template>