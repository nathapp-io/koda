<script setup lang="ts">
import { computed, onBeforeUnmount, watch } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useStartNow } from '~/composables/useStartNow'
import FleetThreadsThreadMocksPanel from '~/components/fleet/threads/ThreadMocksPanel.vue'
import { workspaceMockApi } from '~/lib/mock-api'
import type { ThreadActionResult } from '~/lib/thread-controller'
import { moveConfirmCopy } from '~/lib/thread-move'
import type { ThreadApprovalDecision, ThreadWebTrust } from '~/lib/thread-types'
import { composerState, hasWaitingMessage, isTurnRunning, sessionLabel } from '~/lib/thread-view'

/**
 * Fleet S5b 1d (US-006, 1d2-D12): the personal WORKSPACE thread page — the live header, the session
 * controls, the koda tools notice, the transcript and the composer.
 *
 * A WORKSPACE thread is not project-scoped: the thread and its messages live on the top-level
 * `/threads/:id` routes (`useWorkspaceThread`, US-004), which owns the load, the live stream and the
 * actions. The page therefore has no project slug, no handoff (no Publish, Plan, Run or Discard), no
 * stale banner and no project-code notice — none of them exist for a WORKSPACE thread — and its
 * creator is the only possible viewer, so a loaded thread is the viewer's own.
 *
 * The header's runner summaries come from the thread's home project (`GET
 * /projects/<homeProject.slug>/fleet/runners`), read only once the thread is in hand: the slug is
 * what addresses the read, and a pending or 404 thread must not send it. Job cards in the transcript
 * link into that same home project, which is why `ThreadTimeline` receives its slug.
 *
 * Every `{ ok: false, error }` action result is toasted with `extractApiError(error)`, and the tab
 * title gains a `• ` prefix while a turn runs (`isTurnRunning`).
 *
 * thread-responsive-layout US-003: like the project page, this page is full-width (`fillHeight`) and owns the only
 * scroll area — a flex column that takes the height the layout hands it, whose one flexible item is the transcript
 * (`flex-1` with a `min-h-64` floor) and whose fixed panels keep their natural height (`shrink-0`).
 */
definePageMeta({ layout: 'default', fillHeight: true })

const route = useRoute()
const threadId = route.params.id as string
const { t } = useI18n()
const controller = useWorkspaceThread(threadId)
const runnerSummaries = useProjectRunnerSummaries()
const toast = useAppToast()
const auth = useAuth()
// pr-commands US-017: the move action asks before it acts (the repo-wide no-native-confirm() rule).
const { confirm } = useConfirm()

/** The creator is the only possible viewer of a WORKSPACE thread, so a loaded thread is theirs. */
const isCreator = computed(() => controller.thread.value !== null)
/** thread-steer US-007: true while a message already waits for the running turn to end (the composer's hint reads it). */
const hasWaiting = computed(() => hasWaitingMessage(controller.messages.value))
/** thread-steer US-007: a running turn drives Stop, the tab title and the composer's hint from the same predicate. */
const turnRunning = computed(() => isTurnRunning(controller.messages.value))
/**
 * thread-agents-modes US-012: the session approvals the thread waits on. A WORKSPACE thread has no mode control — it
 * has no worktree to publish, so it is always `read`, and the API has no workspace mode route — but the same approval
 * cards apply, decided through the same controller over the personal `/threads/:id/approvals/:requestId` route.
 */
const pendingApprovals = computed(() => controller.thread.value?.pendingApprovals ?? [])
/**
 * US-012 (F2): deciding needs `thread.answer` in the thread's home project, checked with the thread as the resource, so
 * the own-row grant counts and the any-row grant counts. That scope is only named once the thread has loaded, hence
 * `useProjectPermissionsFor`: it fails closed until the read answers, so the buttons appear only when the key is held.
 */
const homePermissions = useProjectPermissionsFor(() => controller.thread.value?.homeProject?.slug ?? null)
const canDecideApprovals = computed(() => isCreator.value && homePermissions.permissions.value.hasOwn('thread.answer'))
/**
 * pr-commands US-017: the move action shows while the API reports the thread movable AND the caller holds the
 * home-project `thread.end-session` key. A WORKSPACE thread's only possible viewer is its creator, so this is the
 * own-row grant (`hasOwn`); the API also refuses a non-creator's move outright, which this gate never contradicts.
 */
const canMove = computed(() =>
  controller.thread.value?.movable === true && homePermissions.permissions.value.hasOwn('thread.end-session'))
/**
 * US-008: workspace holders are the viewer's own, so the home project's own-or-any-row stop grant is the UI gate.
 * The API remains authoritative and refusals are surfaced by the shared `useStartNow` flow.
 */
const canStopQueuedHolder = (): boolean => homePermissions.permissions.value.hasOwn('thread.stop')
const { startNow, freeingSlot } = useStartNow(controller, canStopQueuedHolder)

/**
 * thread-images US-014: a WORKSPACE thread's images upload to the top-level `/thread-images` route, which declares the
 * GLOBAL `thread.workspace.image.upload` key — not a project one, because a workspace thread has no project.
 */
const globalPermissions = useGlobalPermissions()
const canUploadImages = computed(() => globalPermissions.permissions.value.has('thread.workspace.image.upload'))
/**
 * branch fix B5: who may take a waiting message back. The workspace discard route declares the GLOBAL
 * `thread.workspace.message.send` key, and the repository re-checks the message's author, so the same two grants plus the
 * viewer's id decide it. Both fail closed while the keys are unknown, which hides the control.
 */
const discardAuthority = computed(() => ({
  userId: auth.user.value?.id ?? null,
  anyRow: globalPermissions.permissions.value.has('thread.workspace.message.send'),
  ownRow: globalPermissions.permissions.value.hasOwn('thread.workspace.message.send'),
}))
/** The thread's mocks, read with the global key and followed on the controller's stream. */
const mockApi = workspaceMockApi(threadId)
const { mocks } = useThreadMocks(mockApi, {
  allowed: () => globalPermissions.permissions.value.has('mock.workspace.read'),
  subscribe: controller.onThreadChange,
})
const uploadPath = '/thread-images'
const imageBasePath = `/threads/${encodeURIComponent(threadId)}/images`

let queuedRefreshTimer: ReturnType<typeof setInterval> | null = null
watch(() => controller.thread.value?.activeJob?.state === 'QUEUED', (queued) => {
  if (queuedRefreshTimer !== null) clearInterval(queuedRefreshTimer)
  queuedRefreshTimer = queued ? setInterval(() => { void controller.reloadThread() }, 30_000) : null
}, { immediate: true })
onBeforeUnmount(() => {
  if (queuedRefreshTimer !== null) clearInterval(queuedRefreshTimer)
  queuedRefreshTimer = null
})

useHead(() => ({
  title: turnRunning.value ? `• ${controller.thread.value?.title ?? ''}` : controller.thread.value?.title ?? '',
}))

watch(() => controller.thread.value?.homeProject?.slug ?? null, (slug) => {
  if (slug === null) return
  // A failed summaries load degrades gracefully: the header omits the runner line and its dot, and
  // the turn state is untouched (the stream and the polling fallback are the controller's).
  void runnerSummaries.load(slug).catch(() => undefined)
})

/** Run one controller action; every `{ ok: false, error }` result is toasted with extractApiError. */
async function runAction(action: () => Promise<ThreadActionResult>): Promise<void> {
  const result = await action()
  if (!result.ok) toast.error(extractApiError(result.error))
}

/**
 * US-001: the send route is approval-gated, so `{ ok: false, pendingApproval }` means nothing was written
 * and nothing failed — the composer names the returned request itself, so no error is toasted here.
 *
 * thread-images US-014: the composer's image ids travel with the text; the controller adds them to the body only
 * when there is at least one.
 */
const onSend = async (text: string, imageIds: string[]): Promise<ThreadActionResult> => {
  const result = await controller.send(text, imageIds)
  if (!result.ok && result.pendingApproval === undefined) toast.error(extractApiError(result.error))
  return result
}
const onStop = (): Promise<void> => runAction(() => controller.stopTurn())
const onEndSession = (): Promise<void> => runAction(() => controller.endSession())
/**
 * pr-commands US-017: confirm, then move the thread off its unavailable runner. A WORKSPACE thread never edits a
 * worktree, so `moveConfirmCopy` words the plain body (no unpublished-changes warning). A held move answers the
 * approval request, and the page names it instead of claiming the thread moved.
 */
const onMove = async (): Promise<void> => {
  const thread = controller.thread.value
  if (thread === null) return
  if (!(await confirm(moveConfirmCopy(thread, t)))) return
  const result = await controller.move()
  if (result.pendingApproval !== undefined) {
    toast.success(t('fleet.threads.controls.movePendingApproval', { id: result.pendingApproval }))
    return
  }
  if (!result.ok) toast.error(extractApiError(result.error))
}
const onAnswer = (requestId: string, text: string): Promise<void> => runAction(() => controller.answer(requestId, text))
const onDecideApproval = (requestId: string, decision: ThreadApprovalDecision, webTrust?: ThreadWebTrust): Promise<ThreadActionResult> =>
  webTrust === undefined ? controller.decideApproval(requestId, decision) : controller.decideApproval(requestId, decision, webTrust)
const onRaiseCap = (value: number): Promise<void> => runAction(() => controller.raiseCap(value))
/**
 * A WORKSPACE thread has no worktree, so nothing of it can be unpublished: the archive never forces, keeps its
 * existing `/threads/:id/archive` route and posts the empty body that route has always received.
 */
const onArchive = (): Promise<void> => runAction(() => controller.archive(false))
/**
 * thread-steer US-007: take back one waiting message from the transcript. The controller owns the workspace route
 * (`/threads/:id/messages/:messageId/discard`) and refreshes the transcript, so the page only surfaces the answer.
 *
 * branch fix B4: the route is approval-gated, so a held discard answers with the approval request and the message is
 * still waiting — the page names that request and toasts no error, exactly as the composer does for a held send.
 */
const onDiscardMessage = async (messageId: string): Promise<void> => {
  const result = await controller.discardMessage(messageId)
  if (result.pendingApproval !== undefined) {
    toast.success(t('fleet.threads.message.discardPendingApproval', { id: result.pendingApproval }))
    return
  }
  if (!result.ok) toast.error(extractApiError(result.error))
}
</script>

<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col space-y-4 overflow-y-auto" data-testid="thread-page">
    <template v-if="controller.thread.value">
      <FleetThreadsThreadHeader class="shrink-0" :thread="controller.thread.value" :runners="runnerSummaries.runners.value" />
      <div class="flex shrink-0 flex-wrap items-center gap-2">
        <FleetThreadsThreadControls
          :is-creator="isCreator"
          :can-manage="false"
          :session-label="sessionLabel(controller.thread.value)"
          :archived="controller.thread.value.archivedAt !== null"
          :max-cost-usd="controller.thread.value.maxCostUsd"
          @end-session="onEndSession"
          @raise-cap="onRaiseCap"
          @archive="onArchive"
        />
        <!-- pr-commands US-017: offered only while the API reports the thread movable and the home key is held. -->
        <Button
          v-if="canMove"
          type="button"
          variant="outline"
          data-testid="thread-move"
          @click="onMove"
        >{{ t('fleet.threads.controls.move') }}</Button>
      </div>
      <FleetThreadsThreadKodaToolsNotice class="shrink-0" :thread="controller.thread.value" />
      <FleetThreadsThreadQueuedNotice class="shrink-0" :thread="controller.thread.value" :busy="freeingSlot" :can-stop="canStopQueuedHolder" @start-now="startNow" />
      <FleetThreadsThreadMocksPanel class="shrink-0" :viewer="mockApi.viewer" :approval="mockApi.features.approval" :mocks="mocks" />
      <!-- R3-58: the detail can arrive before the transcript; without this the thread reads as empty. -->
      <LoadingState
        v-if="controller.transcriptLoading.value && controller.messages.value.length === 0"
        data-testid="thread-transcript-loading"
      />
      <FleetThreadsThreadTimeline
        v-else
        separate-review
        :thread="controller.thread.value"
        :messages="controller.messages.value"
        :is-creator="isCreator"
        :can-answer="canDecideApprovals"
        :slug="controller.thread.value.homeProject?.slug ?? ''"
        :image-base-path="imageBasePath"
        :discard-authority="discardAuthority"
        :mocks="mocks"
        :mock-links="mockApi"
        @answer="onAnswer"
        @discard="onDiscardMessage"
      />
      <FleetThreadsThreadReview
        v-if="pendingApprovals.length || controller.thread.value.pendingActions?.length"
        class="shrink-0"
        :key="controller.thread.value.id + ':' + (controller.thread.value.activeJob?.id ?? '')"
        :actions="controller.thread.value.pendingActions ?? []"
        :approvals="pendingApprovals"
        :is-creator="isCreator"
        :can-answer="canDecideApprovals"
        :decide="onDecideApproval"
      />
      <FleetThreadsThreadTodoPanel class="shrink-0" :todos="controller.thread.value.todos" />
      <FleetThreadsThreadComposer
        class="shrink-0"
        :session-closed="sessionLabel(controller.thread.value) === 'closed'"
        :composer-state="composerState(controller.thread.value, controller.messages.value, { canSend: isCreator })"
        :show-stop="homePermissions.permissions.value.hasOwn('thread.stop') && turnRunning"
        :hold-key="`thread.message.send:${threadId}`"
        :inbox-slug="controller.thread.value.homeProject?.slug ?? null"
        :send="onSend"
        :upload-path="uploadPath"
        :can-upload-images="canUploadImages"
        :turn-running="turnRunning"
        :backend-kind="controller.thread.value.backend.kind"
        :has-waiting-message="hasWaiting"
        :mcp-catalog="controller.thread.value.backend.kind === 'native' ? controller.thread.value.session?.mcpCatalog : undefined"
        @stop="onStop"
      />
    </template>
    <ErrorState v-else-if="controller.loadFailed.value" @retry="controller.loadThread()" />
    <LoadingState v-else />
  </div>
</template>
