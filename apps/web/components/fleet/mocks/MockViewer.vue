<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import MockApprovalBar from '~/components/fleet/mocks/MockApprovalBar.vue'
import MockCommentColumn from '~/components/fleet/mocks/MockCommentColumn.vue'
import MockLiveSwitch from '~/components/fleet/mocks/MockLiveSwitch.vue'
import MockManageMenu from '~/components/fleet/mocks/MockManageMenu.vue'
import MockSendNotice from '~/components/fleet/mocks/MockSendNotice.vue'
import { useMock } from '~/composables/useMock'
import { useMockComments } from '~/composables/useMockComments'
import { useMockLiveEdit } from '~/composables/useMockLiveEdit'
import { useMockReview } from '~/composables/useMockReview'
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
const { mock, version, html, state, newVersion, follow, followHeld, followWaiting, selectVersion, refresh } = useMock(api, mockId, {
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
const { userId, canComment, canSend, canApprove, canManage, liveRepos, reloadRepos, cost, readCost } = props.rights(threadId, targeted)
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

// Focus goes back to the Comment button when the composer closes.
const commentButton = ref<{ $el?: { focus?: () => void } } | null>(null)
watch(() => composer.value === null, async (closed) => {
  if (!closed) return
  await nextTick()
  commentButton.value?.$el?.focus?.()
})

/** Escape leaves comment mode, or else closes the composer. The text boxes stop the key themselves. */
const onEscape = (): void => {
  if (commenting.value || composer.value) review.escape()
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
</script>

<template>
  <div data-testid="mock-viewer" class="space-y-3" @keydown.esc="onEscape">
    <template v-if="state === 'notFound'">
      <p data-testid="mock-not-found" class="py-12 text-center text-muted-foreground">
        {{ t('fleet.mocks.notFound') }}
      </p>
      <!-- A workspace mock is reached only from its thread, which is known without the mock. -->
      <div v-if="api.kind === 'workspace'" class="text-center">
        <NuxtLink :to="api.threadLink" class="inline-flex min-h-11 items-center text-sm text-muted-foreground hover:underline sm:min-h-0">
          {{ t('fleet.mocks.backToThread') }}
        </NuxtLink>
      </div>
    </template>
    <template v-else>
      <template v-if="mock">
        <NuxtLink v-if="threadLink" :to="threadLink" class="inline-flex min-h-11 items-center text-sm text-muted-foreground hover:underline sm:min-h-0">
          {{ t('fleet.mocks.backToThread') }}
        </NuxtLink>
        <div class="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          <h1 class="min-w-0 break-words text-xl font-semibold">{{ mock.title }}</h1>
          <div class="w-full sm:w-72">
            <FleetNativeSelect
              :model-value="version === null ? '' : String(version)"
              :options="versionOptions"
              :aria-label="t('fleet.mocks.version')"
              testid="mock-version-select"
              @update:model-value="(value: string) => selectVersion(Number(value))"
            />
          </div>
          <Button v-if="newVersion !== null" data-testid="mock-new-version" size="sm" @click="selectVersion(newVersion)">
            {{ t('fleet.mocks.newVersion', { n: newVersion }) }}
          </Button>
          <div class="flex flex-wrap items-center gap-2 sm:ml-auto">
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
            <Button v-if="canWrite" data-testid="mock-send" type="button" size="sm" :disabled="sendDisabled" @click="review.send()">
              {{ allPending ? t('fleet.mocks.send.again') : t('fleet.mocks.send.button', { n: unsent.length }) }}
            </Button>
            <Button data-testid="mock-comments-toggle" type="button" variant="outline" size="sm" class="sm:hidden" :aria-expanded="sheetOpen" @click="sheetOpen = !sheetOpen">
              {{ t('fleet.mocks.comments.button', { n: openCount }) }}
            </Button>
            <MockManageMenu
              :api="api"
              :mock="mock"
              :can-manage="canManage"
              :comment-count="commentCount"
              :repos="liveRepos"
              :reload="refresh"
              :reload-repos="reloadRepos"
            />
          </div>
        </div>
        <MockLiveSwitch
          :available="live.available.value"
          :on="live.on.value"
          :status="live.status.value"
          :refusal="live.refusal.value"
          :cost-usd="cost?.costUsd ?? null"
          :max-cost-usd="cost?.maxCostUsd ?? null"
          :turned-off="live.turnedOff.value"
          :follow="follow"
          :waiting-version="followWaiting"
          @toggle="live.toggle"
          @follow="(value: boolean) => (follow = value)"
        />
        <p v-if="targetNames" data-testid="mock-targets-line" class="break-words text-sm text-muted-foreground">
          {{ t('fleet.mocks.targets.publishedTo', { names: targetNames }) }}
        </p>
        <p v-if="archived" data-testid="mock-archived" class="rounded-md border border-border bg-muted p-3 text-sm">
          {{ t('fleet.mocks.manage.archivedBanner') }}
        </p>
        <MockApprovalBar
          v-if="api.features.approval"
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
          <p v-else-if="state === 'error'" data-testid="mock-error" role="alert" class="py-12 text-center text-muted-foreground">
            {{ t('fleet.mocks.error') }}
          </p>
          <template v-else-if="mock">
            <FleetMocksMockFrame
              :html="html"
              :width="width"
              :title="mock.title"
              :commenting="commenting"
              :pins="pinned.pins"
              :restore-scroll="restoreScroll"
              @pick="review.onPick"
              @pin="review.onPin"
              @placed="review.onPlaced"
              @scrolled="onScrolled"
            />
            <div role="group" :aria-label="t('fleet.mocks.width')" class="flex flex-wrap items-center justify-center gap-1 text-sm text-muted-foreground">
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
