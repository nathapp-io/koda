<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useApprovalCountdown } from '~/composables/useApprovalCountdown'
import { revealInvisible } from '~/lib/reveal-invisible'
import type { ThreadActionResult } from '~/lib/thread-controller'
import type { PendingActionDto, ThreadApprovalDecision, ThreadPendingApprovalDto, ThreadWebTrust } from '~/lib/thread-types'

const props = defineProps<{
  actions: PendingActionDto[]
  approvals: ThreadPendingApprovalDto[]
  isCreator: boolean
  canAnswer: boolean
  decide: (id: string, decision: ThreadApprovalDecision, webTrust?: ThreadWebTrust) => Promise<ThreadActionResult>
}>()
const { t } = useI18n()
const { now } = useApprovalCountdown()
const selected = ref('')
const panel = ref<HTMLElement | null>(null)
const heading = ref<HTMLElement | null>(null)
const held = ref(new Set<string>())
const queued = ref(new Set<string>())
const completed = ref(new Set<string>())
const sending = ref(false)
const failed = ref(false)
const confirmation = ref<string[] | null>(null)

// Keep each permission card mounted across navigation so delivery acknowledgements and retries survive.
interface Card { approve: () => Promise<boolean>; available: boolean }
const cards = new Map<string, Card>()
function register(key: string, instance: unknown) {
  if (instance) cards.set(key, instance as Card)
  else cards.delete(key)
}
function markQueued(key: string, value: boolean) {
  if (!value) {
    queued.value.delete(key)
    return
  }
  queued.value.add(key)
  if (!sending.value && selected.value === key) selected.value = eligible.value[0]?.key ?? key
}

const requests = computed(() => [
  ...props.actions.map(action => ({
    kind: 'action' as const, key: 'action:' + action.id, item: action,
    title: action.projectSlug + ' · ' + action.tool,
    allowed: props.isCreator && action.approvalId !== null,
  })),
  ...props.approvals.map(approval => ({
    kind: 'runner' as const, key: 'runner:' + approval.requestId, item: approval,
    title: approval.tool, allowed: props.canAnswer && !approval.delivery,
  })),
].filter(row => !completed.value.has(row.key)))
const rejected = computed(() => requests.value.filter(row => row.kind === 'runner'
  && row.item.delivery?.result === 'rejected' && !queued.value.has(row.key)))
/** One row of the review: a thread action, or a runner's own pending approval. */
type RequestRow = (typeof requests)['value'][number]
const current = computed(() => Math.max(0, requests.value.findIndex(row => row.key === selected.value)))
const eligible = computed(() => requests.value.filter(row =>
  row.allowed && !held.value.has(row.key) && !queued.value.has(row.key) && Date.parse(row.item.expiresAt) > now.value.getTime(),
))
// Only one-time requests are supplied here. Standing flow pre-approval is a separate setting.
const snapshot = computed(() => eligible.value.map(row => JSON.stringify([row.key, row.item])))
const valid = computed(() => confirmation.value?.length === snapshot.value.length
  && snapshot.value.every((item, index) => item === confirmation.value?.[index]))
watch(requests, rows => {
  if (!rows.some(row => row.key === selected.value)) selected.value = rows[0]?.key ?? ''
}, { immediate: true })

function finish(key: string) {
  const index = requests.value.findIndex(row => row.key === key)
  completed.value.add(key)
  selected.value = requests.value[index]?.key ?? requests.value[0]?.key ?? ''
}

/**
 * US-006: which request a reader is on. Every card stays mounted inside a hidden wrapper, so the parent says
 * explicitly whether a card is active: the selected one during a normal review, and — once a bulk confirmation
 * is open — every eligible card the confirmation shows, each inspectable on its own.
 */
function isActive(row: RequestRow, index: number): boolean {
  return confirmation.value !== null ? eligible.value.includes(row) : index === current.value
}

async function beginReview() {
  confirmation.value = snapshot.value.slice()
  failed.value = false
  await nextTick()
  heading.value?.focus?.()
}

async function cancelReview() {
  confirmation.value = null
  await nextTick()
  const target = panel.value?.querySelector?.<HTMLElement>('[data-review-trigger]') ?? panel.value
  target?.focus?.()
}

async function approveAll() {
  if (!valid.value || sending.value || !confirmation.value) return
  // Branch fix B3: capture each request's card before the loop so leaving the review (or moving it to the other
  // placement) does not abort the batch when the old component tree unmounts.
  const batch = eligible.value.map(row => ({ row, card: cards.get(row.key) }))
  const frozen = confirmation.value
  sending.value = true
  failed.value = false
  try {
    for (const [index, entry] of batch.entries()) {
      const { row, card } = entry
      // Never include a late arrival or send a changed, expired, or already queued request.
      if (!snapshot.value.includes(frozen[index] ?? '') || Date.parse(row.item.expiresAt) <= Date.now()
        || !card?.available || !(await card.approve())) {
        selected.value = row.key
        failed.value = true
        break
      }
    }
  } finally {
    sending.value = false
    confirmation.value = null
  }
}
</script>

<template>
  <section v-if="requests.length" id="thread-review" ref="panel" tabindex="-1" class="min-w-0 scroll-mt-20 rounded-xl border border-border bg-card text-sm" data-testid="thread-approvals">
    <div class="flex flex-wrap items-center gap-2 border-b border-border bg-muted/30 p-3">
      <strong aria-live="polite">{{ t('threadReview.position', { index: current + 1, count: requests.length }) }}</strong>
      <div v-if="requests.length > 1 && !confirmation" class="ml-auto flex gap-2">
        <Button size="sm" variant="outline" :disabled="current === 0" data-testid="review-prev" @click="selected = requests[current - 1]?.key ?? selected">{{ t('threadReview.prev') }}</Button>
        <Button size="sm" variant="outline" :disabled="current === requests.length - 1" data-testid="review-next" @click="selected = requests[current + 1]?.key ?? selected">{{ t('threadReview.next') }}</Button>
      </div>
    </div>
    <div v-if="rejected.length" role="alert" data-testid="review-rejections" class="p-3 text-status-rejected">
      {{ t('threadReview.rejected', { count: rejected.length }) }}
      <button v-for="row in rejected" :key="row.key" type="button" class="ml-2 underline [overflow-wrap:anywhere]" :disabled="sending" @click="confirmation = null; selected = row.key">
        {{ revealInvisible(row.title).text }} · {{ requests.indexOf(row) + 1 }}
      </button>
    </div>
    <p v-if="failed" role="alert" class="p-3 text-status-rejected">{{ t('threadReview.failed') }}</p>
    <div v-if="!confirmation && requests.length > 1" class="max-h-52 divide-y divide-border overflow-y-auto">
      <button v-for="(row, index) in requests" :key="row.key" type="button" class="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left hover:bg-muted" :class="{ 'bg-primary/10 font-semibold': current === index }" :aria-current="current === index" @click="selected = row.key">
        <span>{{ index + 1 }}</span>
        <span class="shrink-0 text-muted-foreground">{{ t(row.kind === 'action' ? 'threadReview.action' : 'threadReview.runner') }}</span>
        <span v-if="queued.has(row.key)">{{ t('threadReview.queued') }}</span>
        <span class="min-w-0 truncate">{{ revealInvisible(row.title).text }} · {{ revealInvisible(row.kind === 'action' ? row.item.preview : row.item.summary).text }}</span>
      </button>
    </div>
    <h3 v-if="confirmation" ref="heading" tabindex="-1" class="scroll-mt-20 p-3 font-medium" aria-live="polite">{{ t(sending ? 'threadReview.sending' : valid ? 'threadReview.check' : 'threadReview.changed') }}</h3>
    <div v-for="(row, index) in requests" :key="row.key" :hidden="!isActive(row, index)" class="p-2 [overflow-wrap:anywhere]">
      <FleetThreadsThreadActionCard
        v-if="row.kind === 'action'"
        :ref="instance => register(row.key, instance)"
        :action="row.item"
        :now="now"
        :can-decide="isCreator"
        :preview-only="!!confirmation"
        :active="isActive(row, index)"
        @decided="finish(row.key)"
      />
      <FleetThreadsThreadApprovalCard
        v-else
        :ref="instance => register(row.key, instance)"
        :approval="row.item"
        :now="now"
        :can-decide="canAnswer"
        :decide="decide"
        :preview-only="!!confirmation"
        @queued="value => markQueued(row.key, value)"
        @held="value => value ? held.add(row.key) : held.delete(row.key)"
      />
    </div>
    <div v-if="confirmation || eligible.length > 1" class="flex flex-wrap justify-end gap-2 border-t border-border p-3">
      <template v-if="confirmation">
        <Button variant="outline" :disabled="sending" data-testid="review-cancel" @click="cancelReview">{{ t('threadReview.cancel') }}</Button>
        <Button :disabled="sending || !valid" data-testid="review-confirm" @click="approveAll">{{ t('threadReview.confirm', { count: confirmation.length }) }}</Button>
      </template>
      <Button v-else variant="outline" data-review-trigger data-testid="review-all" @click="beginReview">{{ t('threadReview.all', { count: eligible.length }) }}</Button>
    </div>
  </section>
</template>
