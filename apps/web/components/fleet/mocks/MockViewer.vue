<script setup lang="ts">
import { ChevronDown } from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import MockApprovalBar from '~/components/fleet/mocks/MockApprovalBar.vue'
import MockCommentColumn from '~/components/fleet/mocks/MockCommentColumn.vue'
import MockLiveSwitch from '~/components/fleet/mocks/MockLiveSwitch.vue'
import MockManageMenu from '~/components/fleet/mocks/MockManageMenu.vue'
import MockOptionRow from '~/components/fleet/mocks/MockOptionRow.vue'
import MockSendNotice from '~/components/fleet/mocks/MockSendNotice.vue'
import { useMock } from '~/composables/useMock'
import { useMockComments } from '~/composables/useMockComments'
import { useMockLiveEdit } from '~/composables/useMockLiveEdit'
import { useMockReview } from '~/composables/useMockReview'
import { usePhone } from '~/composables/usePhone'
import type { MockRights } from '~/composables/useMockRights'
import type { MockApi } from '~/lib/mock-api'
import { mockCrumb } from '~/lib/mock-crumb'
import { MOCK_WIDTHS } from '~/lib/mock-frame'
import type { ScrollPosition } from '~/lib/mock-frame-protocol'

/**
 * One mock: its document in a locked frame, a version switch, width presets and the comments on it. `api` says where
 * the mock lives and what it offers; `rights` says what the person may do with it.
 */
const props = defineProps<{
  api: MockApi
  mockId: string
  /** Called once, in setup. */
  rights: (threadId: Ref<string | null>, targeted: Ref<boolean>) => MockRights
}>()

/** The thread is known once the mock has been read. */
const emit = defineEmits<{ thread: [threadId: string] }>()

const { t } = useI18n()
// A page is remounted for another mock, so neither changes under it.
const { api, mockId } = props
const store = useMockComments(api, mockId)
/**
 * Where the document on screen says it is scrolled, and where the followed version is to start. The mock can forge
 * the former, so it is only ever handed back to the frame of the same mock's next version.
 */
let position: ScrollPosition | null = null
const restoreScroll = ref<ScrollPosition | null>(null)
const onScrolled = (next: ScrollPosition): void => { position = next }
const { mock, version, html, state, newVersion, follow, followHeld, followWaiting, selectVersion, refresh, retry } = useMock(api, mockId, {
  onThreadChange: () => { void store.load() },
  onSwitch: (followed) => {
    restoreScroll.value = followed ? position : null
    if (!followed) position = null
  },
})
// A newly shown document is where it is about to be restored to until it reports for itself, so a version that
// follows before then carries the position on. Between versions, while there is none, the last position stands.
watch(html, (next) => { if (next) position = restoreScroll.value })
const threadId = computed(() => mock.value?.threadId ?? null)
// Before anything else reacts to the loaded mock: the page's `api` may need the thread for the stream and the links.
watch(threadId, (id) => { if (id) emit('thread', id) }, { flush: 'sync' })
/** An older API omits the field: nothing is named, which is the default. */
const targetIds = computed(() => mock.value?.targetRepoIds ?? [])
const targeted = computed(() => api.features.targets && targetIds.value.length > 0)
const { userId, canComment, canSend, canApprove, canManage, liveRepos, closedRepos, reloadRepos, cost, readCost } = props.rights(threadId, targeted)
const live = useMockLiveEdit(mockId, { store, mock, userId, canComment, canSend, readCost, refresh })
const review = useMockReview(store, version, live.saved)
// Following the latest version starts with live edit and ends with it; a comment being written holds it back.
watch(live.on, (on) => { follow.value = on }, { immediate: true })
watch(review.unfinished, (value) => { followHeld.value = value }, { immediate: true })
/** The live repositories the mock is aimed at, by name; empty on the default. */
const targetNames = computed(() => !api.features.targets ? '' : liveRepos.value
  .filter(repo => targetIds.value.includes(repo.repoId))
  .map(repo => repo.name)
  .join(', '))
const { commenting, composer, pinned, unsent, busy, waiting, allPending, heldRequestId, openCount, sheetOpen } = review

onMounted(() => { void store.load() })

// The breadcrumb names the mock on screen.
watch(() => mock.value?.title, (title) => { if (title !== undefined) mockCrumb.value = { id: mockId, title } }, { immediate: true })
onBeforeUnmount(() => { if (mockCrumb.value?.id === mockId) mockCrumb.value = null })

// The API refuses every write on an archived mock's comments, so none is offered.
const archived = computed(() => mock.value?.status === 'ARCHIVED')
const canWrite = computed(() => canComment.value && !archived.value)
watch(archived, (value) => { if (value) commenting.value = false })

// The person may send on this thread; whether there is something to send right now is apart.
const sendAllowed = computed(() => canWrite.value && canSend.value && mock.value?.threadArchived === false)
const sendDisabled = computed(() => !unsent.value.length || !sendAllowed.value || busy.value)

// On a phone the mock comes first: the comment buttons are a bar at the bottom, and the rest is in the options sheet.
const phone = usePhone()

// Focus goes back to the button the composer was opened with when it closes.
const commentButton = ref<{ $el?: { focus?: () => void } } | null>(null)
const column = ref<{ focusWhole: () => void } | null>(null)
watch(composer, async (now, before) => {
  if (now !== null || !before) return
  await nextTick()
  // On a phone the open comments cover that button.
  if (before.anchor && !(phone.value && sheetOpen.value)) commentButton.value?.$el?.focus?.()
  else column.value?.focusWhole()
})

useHead(() => ({ title: `${mock.value?.title ?? t('fleet.mocks.list.detailTitle')} · Koda` }))

/** Leaving would lose text that is on screen: an archived or deleted mock has no box to type in. */
const wouldLose = computed(() => canWrite.value && state.value !== 'notFound' && review.hasDraft.value)
const confirmLeave = (): boolean | Promise<boolean> => !wouldLose.value || review.confirmDiscard()
onBeforeRouteLeave(to => to.path === '/login' || confirmLeave())
// Another version of the same mock is a query change, which keeps what is being typed.
onBeforeRouteUpdate((to, from) => JSON.stringify(to.params) === JSON.stringify(from.params) || confirmLeave())

const warnBeforeUnload = (event: BeforeUnloadEvent): void => {
  event.preventDefault()
  event.returnValue = true
}
watch(wouldLose, (dirty, _before, onCleanup) => {
  if (!dirty || typeof window === 'undefined') return
  window.addEventListener('beforeunload', warnBeforeUnload)
  onCleanup(() => window.removeEventListener('beforeunload', warnBeforeUnload))
})

/** Escape leaves comment mode, or else closes the composer. The text boxes stop the key themselves. */
const onEscape = (event: KeyboardEvent): void => {
  if (!commenting.value && !(composer.value && canWrite.value)) return
  // The confirm opens before this key press reaches the window, where it would close the confirm again.
  event.stopPropagation()
  void review.escape()
}

const width = ref<number | 'fit'>('fit')
const widths = [...MOCK_WIDTHS, 'fit' as const]

const versionOptions = computed(() => (mock.value?.versions ?? []).map((entry) => {
  const name = api.features.approval && entry.version === mock.value?.approvedVersion
    ? t('fleet.mocks.approval.versionMark', { n: entry.version })
    : `v${entry.version}`
  return { value: String(entry.version), label: entry.note ? `${name} - ${entry.note}` : name }
}))

// Until the comments have loaded, the mock's own count stands in: a confirm must not leave open comments out.
const approvalOpenCount = computed(() =>
  store.state.value === 'ready' ? openCount.value : mock.value?.openComments ?? 0)

/** What a delete would take with it, without the deleted placeholders; null until the comments have loaded. */
const commentCount = computed(() => store.state.value === 'ready'
  ? store.comments.value.flatMap(entry => [entry, ...entry.replies]).filter(entry => !entry.deleted).length
  : null)

const threadLink = computed(() => mock.value ? api.threadLink : null)

const approvalBar = ref<{ withdrawable: boolean; withdraw: () => Promise<void> } | null>(null)
const manageProps = computed(() => ({
  api, mock: mock.value as NonNullable<typeof mock.value>, canManage: canManage.value, commentCount: commentCount.value,
  repos: liveRepos.value, closedRepos: closedRepos.value, reload: refresh, deleted: review.discardAll, reloadRepos,
}))
const liveProps = computed(() => ({
  available: live.available.value, on: live.on.value, status: live.status.value, refusal: live.refusal.value,
  costUsd: cost.value?.costUsd ?? null, maxCostUsd: cost.value?.maxCostUsd ?? null, turnedOff: live.turnedOff.value,
  follow: follow.value, waitingVersion: followWaiting.value,
}))
const backToThread = (): unknown => navigateTo(api.threadLink)
const setFollow = (value: boolean): void => { follow.value = value }
</script>

<template>
  <div data-testid="mock-viewer" class="space-y-3 max-sm:pb-16 max-sm:[&_button:not([role=switch])]:min-h-11 max-sm:[&_select]:min-h-11" @keydown.esc="onEscape">
    <template v-if="state === 'notFound'">
      <p data-testid="mock-not-found" class="py-12 text-center text-muted-foreground">
        {{ t('fleet.mocks.notFound') }}
      </p>
      <div v-if="api.notFoundLink" class="text-center">
        <NuxtLink :to="api.notFoundLink" class="inline-flex min-h-11 items-center text-sm text-muted-foreground hover:underline sm:min-h-0">
          {{ t('fleet.mocks.backToThread') }}
        </NuxtLink>
      </div>
    </template>
    <template v-else>
      <template v-if="mock">
        <NuxtLink v-if="threadLink && !phone" :to="threadLink" class="inline-flex min-h-11 items-center text-sm text-muted-foreground hover:underline sm:min-h-0">
          {{ t('fleet.mocks.backToThread') }}
        </NuxtLink>
        <div class="flex flex-wrap items-center gap-2">
          <h1 class="min-w-0 font-semibold max-sm:flex-1 max-sm:truncate max-sm:text-lg sm:break-words sm:text-xl">{{ mock.title }}</h1>
          <!-- On a phone only the number shows; the list still opens with the full names. -->
          <div class="relative w-20 sm:w-72">
            <FleetNativeSelect
              :model-value="version === null ? '' : String(version)"
              :options="versionOptions"
              :aria-label="t('fleet.mocks.version')"
              testid="mock-version-select"
              class="max-sm:appearance-none max-sm:text-transparent max-sm:[&>option]:text-foreground"
              @update:model-value="(value: string) => selectVersion(Number(value))"
            />
            <span v-if="phone && version !== null" aria-hidden="true" class="pointer-events-none absolute inset-0 flex items-center justify-center gap-1 text-sm font-medium">
              v{{ version }}<ChevronDown class="h-4 w-4" />
            </span>
          </div>
          <Button v-if="newVersion !== null" data-testid="mock-new-version" size="sm" class="max-sm:order-1 max-sm:w-full" @click="selectVersion(newVersion)">
            {{ t('fleet.mocks.newVersion', { n: newVersion }) }}
          </Button>
          <div
            data-testid="mock-actions"
            class="flex items-center gap-2 max-sm:fixed max-sm:inset-x-0 max-sm:bottom-0 max-sm:z-20 max-sm:border-t max-sm:border-border max-sm:bg-card max-sm:px-4 max-sm:pb-[max(0.5rem,env(safe-area-inset-bottom))] max-sm:pt-2 sm:ml-auto sm:flex-wrap max-sm:[&>button]:flex-1 max-sm:[&>button]:px-2 max-sm:[&>button]:whitespace-normal max-sm:[&>button]:leading-tight"
          >
            <Button
              v-if="canWrite"
              ref="commentButton"
              data-testid="mock-comment-mode"
              type="button"
              :variant="commenting ? 'default' : 'outline'"
              :aria-pressed="commenting"
              :disabled="state !== 'ready' || review.saving.value"
              size="sm"
              @click="review.toggleCommenting()"
            >
              {{ t('fleet.mocks.comments.comment') }}
            </Button>
            <Button data-testid="mock-comments-toggle" type="button" variant="outline" size="sm" class="sm:hidden" :aria-expanded="sheetOpen" @click="sheetOpen = !sheetOpen">
              {{ t('fleet.mocks.comments.button', { n: openCount }) }}
            </Button>
            <Button v-if="canWrite" data-testid="mock-send" type="button" size="sm" :disabled="sendDisabled" @click="review.send()">
              {{ allPending ? t('fleet.mocks.send.again') : t(phone ? 'fleet.mocks.send.short' : 'fleet.mocks.send.button', { n: unsent.length }) }}
            </Button>
          </div>
          <!-- One menu for both layouts, so that turning the screen keeps an open dialog. -->
          <MockManageMenu v-slot="{ choose }" v-bind="manageProps" :phone="phone">
            <MockLiveSwitch v-bind="liveProps" part="controls" class="border-t border-border py-3" @toggle="live.toggle" @follow="setFollow" />
            <MockOptionRow v-if="approvalBar?.withdrawable" data-testid="mock-withdraw" @click="choose(() => approvalBar?.withdraw())">
              {{ t('fleet.mocks.approval.withdraw') }}
            </MockOptionRow>
            <MockOptionRow v-if="threadLink" data-testid="mock-back-to-thread" @click="choose(backToThread)">
              {{ t('fleet.mocks.backToThread') }}
            </MockOptionRow>
          </MockManageMenu>
        </div>
        <MockLiveSwitch v-bind="liveProps" :part="phone ? 'status' : 'all'" @toggle="live.toggle" @follow="setFollow" />
        <p v-if="targetNames" data-testid="mock-targets-line" class="break-words text-sm text-muted-foreground">
          {{ t('fleet.mocks.targets.publishedTo', { names: targetNames }) }}
        </p>
        <p v-if="archived" data-testid="mock-archived" class="rounded-md border border-border bg-muted p-3 text-sm">
          {{ t('fleet.mocks.manage.archivedBanner') }}
        </p>
        <MockApprovalBar
          v-if="api.features.approval"
          ref="approvalBar"
          :phone="phone"
          :api="api"
          :mock="mock"
          :version="version"
          :can-approve="canApprove"
          :open-count="approvalOpenCount"
          :reload="refresh"
        />
        <p v-if="commenting" role="status" class="text-sm text-muted-foreground">{{ t('fleet.mocks.comments.pickHint') }}</p>
        <MockSendNotice :slug="api.inboxSlug" :notice="review.notice.value" :waiting="waiting" :all-pending="allPending" :held-request-id="heldRequestId ?? live.heldRequestId.value" :can-send="sendAllowed" />
      </template>

      <div class="gap-4 lg:grid lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div class="min-w-0 space-y-3">
          <LoadingState v-if="state === 'loading'" />
          <p v-else-if="state === 'expired'" data-testid="mock-expired" class="py-12 text-center text-muted-foreground">
            {{ t('fleet.mocks.expired') }}
          </p>
          <div v-else-if="state === 'error'" data-testid="mock-error" role="alert">
            <ErrorState :message="t('fleet.mocks.error')" @retry="retry()" />
          </div>
          <template v-else-if="mock">
            <FleetMocksMockFrame
              :html="html"
              :width="phone ? 'fit' : width"
              :title="mock.title"
              :commenting="commenting"
              :pins="pinned.pins"
              :restore-scroll="restoreScroll"
              :phone="phone"
              @pick="review.onPick"
              @pin="review.onPin"
              @placed="review.onPlaced"
              @scrolled="onScrolled"
            />
            <!-- Every preset is at least as wide as a phone, so there they would all look the same. -->
            <div v-if="!phone" role="group" :aria-label="t('fleet.mocks.width')" class="flex flex-wrap items-center justify-center gap-1 text-sm text-muted-foreground">
              <span class="mr-1">{{ t('fleet.mocks.width') }}</span>
              <Button
                v-for="option in widths"
                :key="option"
                :data-testid="`mock-width-${option}`"
                :variant="width === option ? 'default' : 'outline'"
                :aria-pressed="width === option"
                size="sm"
                @click="width = option"
              >
                {{ option === 'fit' ? t('fleet.mocks.fit') : option }}
              </Button>
            </div>
          </template>
        </div>
        <MockCommentColumn
          v-if="mock"
          ref="column"
          class="mt-3 lg:mt-0"
          :store="store"
          :review="review"
          :version="version"
          :can-comment="canWrite"
          :can-moderate="canManage && !archived"
          :turn-open="mock.threadTurnOpen ?? false"
          :user-id="userId"
          @version="selectVersion"
        />
      </div>
    </template>
  </div>
</template>
