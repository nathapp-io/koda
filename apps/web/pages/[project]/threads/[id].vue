<script setup lang="ts">
import { projectMockApi } from '~/lib/mock-api'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { draftWorktrees, panelWorktrees, type SpecPanelTab } from '~/lib/thread-spec-panel'
import { extractApiError } from '~/composables/useApi'
import { useStartNow } from '~/composables/useStartNow'
import { createThreadNeedsYouState } from '~/composables/useThreadNeedsYouState'
import { useThreadReviewCoordinator } from '~/composables/useThreadReviewCoordinator'
import { apiPath } from '~/lib/api-path'
import type { ThreadActionResult } from '~/lib/thread-controller'
import { isArchiveConflict } from '~/lib/thread-controller'
import type { ThreadHandoffBody } from '~/lib/thread-handoff-form'
import { moveConfirmCopy } from '~/lib/thread-move'
import { allowedThreadModes } from '~/lib/thread-mode-access'
import { needsYouItems } from '~/lib/thread-needs-you'
import { todoProgress } from '~/lib/thread-todo'
import type { ThreadApprovalDecision, ThreadMode, ThreadSlotHolder, ThreadWebTrust } from '~/lib/thread-types'
import { composerState, hasWaitingMessage, isTurnRunning, sessionLabel } from '~/lib/thread-view'

/**
 * Fleet S5a §4.62 (US-007): the thread detail page — the live header and transcript, the
 * session controls and the composer.
 *
 * The runner summaries (for the header's runner name and online dot) load with the page;
 * the dot follows those summaries and does not live-update. The tab title gains a `• `
 * prefix while a turn runs (`isTurnRunning`). Every action emit binds to the matching
 * `useThread()` method and toasts `extractApiError(error)` for each `{ ok: false, error }`
 * result; state reloads on the next event.
 *
 * thread-agents-modes US-012: a REPO thread also shows its mode control (the execution profile
 * its turns run with) and one approval card per pending session approval. The mode control is
 * limited to the modes the caller holds the key for — own-row grants included, and another
 * creator's thread needs the any-row `thread.cap.update` authority (`allowedThreadModes`) — and the
 * cards decide through the same controller, so both land on the project-scoped routes.
 * thread-grow-in-place US-015: a PROJECT thread takes the same modes, so it shows the control as
 * soon as the viewer holds a key for one of them; a WORKSPACE thread never does.
 *
 * thread-grow-in-place US-014: the per-checkout panels — PR status, stale banner and Publish, Discard, Plan and Run —
 * belong to each worktree, so the page renders `ThreadWorktreeStrip` (one row per worktree) in their place and takes
 * the row's repository from every action it forwards. A PROJECT thread therefore offers them once its agent has
 * opened a worktree; a thread with none renders no row and nothing to act on.
 *
 * thread-responsive-layout US-003: the page is full-width (`fillHeight`) and owns the only scroll area. The root is a
 * flex column that takes the height the layout hands it and scrolls itself; the transcript's first root is the one
 * flexible item (`flex-1` with a `min-h-64` floor) and every fixed panel around it keeps its natural height
 * (`shrink-0`), so the transcript scrolls on its own until those panels exceed the viewport.
 */
definePageMeta({ layout: 'default', fillHeight: true })

const route = useRoute()
const { t } = useI18n()
const slug = route.params.project as string
const threadId = route.params.id as string
const needsYouState = createThreadNeedsYouState()
const controller = useThread(slug, threadId)
const { mocks } = useThreadMocks(projectMockApi(slug, threadId))
const specSheetOpen = ref(false)
const { collapsed: specPanelCollapsed } = useThreadPanelState(threadId)
/**
 * #702 W-M2: the side panel mounts only on a wide screen (`lg`, 1024 px). On a phone it would be hidden by CSS yet
 * still read the spec history; there the sheet holds the one panel. Decided after mount so the server and the client
 * render the same markup; without `matchMedia` (tests) the screen counts as wide.
 */
const specSideWide = ref(false)
let stopSpecSideWatch: (() => void) | null = null
/**
 * #702 W-M2: the worktree and tab the spec panel shows, kept across the sheet's remounts. No tab means nobody has
 * chosen one yet, so the panel picks its own.
 */
const specRepoId = ref<string | null>(null)
const specTab = ref<SpecPanelTab | undefined>(undefined)
/** Branch fix B5: "+N more" lists every flow of the thread, not only the selected worktree's repository. */
const specAllRepos = ref(false)
const composerHandle = ref<{ insertQuote: (text: string) => void } | null>(null)
const timelineHandle = ref<{ follow: () => void } | null>(null)
const pageScroller = ref<HTMLElement | null>(null)
const followPage = async (): Promise<void> => {
  await nextTick()
  if (pageScroller.value) pageScroller.value.scrollTop = pageScroller.value.scrollHeight
}
watch(controller.transcriptLoading, (loading, wasLoading) => {
  if (!loading && wasLoading && controller.messages.value.length > 0 && pageScroller.value) {
    pageScroller.value.scrollTop = pageScroller.value.scrollHeight
  }
}, { flush: 'post' })
/** US-013: the mounted approval bar, whose exposed `focusStart()` start-again reaches once the Flow tab is shown. */
const specApprovalBar = ref<{ focusStart: () => boolean } | null>(null)
/**
 * worktree-cleanup US-009: bumped after an archive refusal so the controls' archive dialog opens again over the
 * freshly reloaded detail (the controls own the dialog and watch this token).
 */
const archiveReopen = ref(0)
/** W-M5: Escape or the overlay closing the sheet arrives as `open = false`; the page owns the state. */
const onSpecSheetOpenChange = (open: boolean): void => { specSheetOpen.value = open }
/**
 * W-M2: on a narrow screen the composer sits behind the full-screen sheet, so Ask closes the sheet first and inserts
 * the quote once it is gone (after the dialog's own focus return), instead of quoting into a hidden composer.
 */
const onSheetAsk = async (quote: string): Promise<void> => {
  specSheetOpen.value = false
  await nextTick()
  composerHandle.value?.insertQuote(quote)
}
/** US-015: focuses an element by id (used by the header jump and strip's needs-you event). */
const focusElement = (id: string): boolean => {
  const target = document.getElementById(id)
  if (target === null || target === undefined) return false
  target.scrollIntoView?.({ block: 'start' })
  target.focus?.({ preventScroll: true })
  return true
}
/**
 * US-013: a start from the panel's approval bar. The flows now exist, so show the Flow tab, re-read the shared flow
 * status the strip and the bar's started line read, and follow the transcript (the API writes a flow-start note).
 */
const onFlowStarted = (): void => {
  specAllRepos.value = false
  specTab.value = 'flow'
  void flowStatusState.refresh()
  timelineHandle.value?.follow()
  void followPage()
}
/**
 * US-013: reveal the Flow pane. A wide screen expands the side panel; a phone opens the spec sheet, whose panel
 * mounts on the tab it is handed.
 *
 * Branch fix B4: a thread without a spec panel has no Flow tab, approval bar or sheet. Act on the page-column
 * targets instead: the existing flow list for "+N more", or the existing start-flow control (which explains why it
 * cannot start) for "Start again", falling back to the flow list when the control is absent.
 */
const revealFlowTarget = async (target: 'flow' | 'start'): Promise<void> => {
  // A panel that is there for its mocks alone is given no approval bar (`#bar` needs a spec), so start from the page.
  if (target === 'start' && !hasSpec.value && focusElement('thread-start-flow')) return
  if (!specAvailable.value) {
    focusElement('thread-flows-panel')
    return
  }
  specTab.value = 'flow'
  if (specSideWide.value) {
    specPanelCollapsed.value = false
    await nextTick()
    return
  }
  specSheetOpen.value = true
}
/**
 * US-013: "Start again" on the strip: a new flow, unlike "Retry step", which resumes this one. The page reveals the approval bar's
 * "Approve & start flow" and focuses it — the bar's one-approval bundle request is the start, as it was the first
 * time. When focusStart() finds no enabled start control the panel stays expanded on the Flow tab.
 */
const onStartAgain = async (): Promise<void> => {
  specAllRepos.value = false
  await revealFlowTarget('start')
  if (specAvailable.value) specApprovalBar.value?.focusStart()
}
/** US-013: the strip's "+N more" opens the Flow tab with every live flow of the thread listed. */
const onOpenFlowTab = async (): Promise<void> => {
  if (specAvailable.value) specAllRepos.value = true
  await revealFlowTarget('flow')
}
const hasSpec = computed(() => controller.thread.value !== null && panelWorktrees(controller.thread.value).length > 0)
/** The side panel (and the phone sheet) is there for a spec, and also for a thread that only has mocks. */
const specAvailable = computed(() => hasSpec.value || (controller.thread.value !== null && mocks.value.length > 0))
/**
 * mock-publish: the worktrees the approval bar lists on screen, so their rows do not repeat what it says. The bar is in
 * the side panel, which a collapse hides; in the phone sheet it covers the rows anyway.
 */
const barRepoIds = computed(() => specSideWide.value && !specPanelCollapsed.value
  ? draftWorktrees(controller.thread.value).map(worktree => worktree.repoId)
  : [])
/** A panel with no spec to show is titled after the mocks it is there for. */
const mocksOnly = computed(() => specAvailable.value && !hasSpec.value)
// A worktree choice or leaving the Flow tab restores the panel's ordinary worktree-specific flow list.
watch(specRepoId, () => { specAllRepos.value = false })
watch(specTab, (tab) => { if (tab !== 'flow') specAllRepos.value = false })
const handoffJobs = useThreadHandoffJobs(slug, controller.thread)
const flowStatusState = useThreadFlowStatus(slug, threadId)
const flowStatus = flowStatusState.status
/** flow-retry-step: the failed step of the flow on the strip, run again in that flow. */
const flowRetry = useFlowRetry(slug, () => {
  const status = flowStatus.value
  return !status?.retryJobId || !status.endedAt ? null : { flowId: status.flowId, jobId: status.retryJobId, stoppedAt: status.endedAt }
}, () => flowStatusState.refresh())
watch(flowStatus, async (status, previous) => {
  if (previous !== null || status === null) return
  const page = pageScroller.value
  if (!page || page.scrollHeight - page.clientHeight - page.scrollTop > 48) return
  await nextTick()
  if (pageScroller.value) pageScroller.value.scrollTop = pageScroller.value.scrollHeight
})
const needsYou = computed(() => controller.thread.value === null ? [] : needsYouItems(controller.thread.value, flowStatus.value))
const showNeedsYouInPanel = computed(() => specAvailable.value && specSideWide.value && !specPanelCollapsed.value && !specSheetOpen.value)
const todoRail = computed(() => {
  const items = controller.thread.value?.todos?.items
  return items === undefined ? null : todoProgress(items)
})
const focusNeedsYou = (): void => { focusElement('needs-you-first') }
const flowStatusDriver = useThreadFlowStatusDriver(slug, threadId, controller.messages)
useProjectEvents(slug, {
  onFleetJob: event => {
    flowStatusDriver.notifyFleetJob()
    if (!handoffJobs.isHandoffJob(event.jobId)) return
    void controller.reloadThread()
    void handoffJobs.refreshJob(event.jobId)
  },
  onResync: () => { flowStatusDriver.notifyResync(); void controller.reloadThread() },
})
const options = useFleetDispatchOptions(slug)
const auth = useAuth()
// Permissions P1 US-007: archiving ANY thread needs `thread.archive` in this project. `has` is the
// right question, never `hasOwn`: an `.own` binding only covers the caller's own threads, and the
// creator control (`isCreator`) is what covers those.
const { permissions } = useProjectPermissions(slug)
const toast = useAppToast()
// pr-commands US-017: the move action asks before it acts (the repo-wide no-native-confirm() rule).
const { confirm } = useConfirm()

/** thread-images US-014: the project-scoped upload route the composer's attach control POSTs to. */
const uploadPath = apiPath`/projects/${slug}/thread-images`
const imageBasePath = apiPath`/projects/${slug}/threads/${threadId}/images`
/**
 * thread-images US-014: an image upload needs `thread.image.upload` in this project (the key the upload route
 * declares). It is never ownable, so `has` is the right question; the read fails closed while pending.
 */
const canUploadImages = computed(() => permissions.value.has('thread.image.upload'))

const isCreator = computed(() => controller.thread.value !== null && controller.thread.value.createdById === auth.user.value?.id)
const canManage = computed(() => permissions.value.has('thread.archive'))
const mayActOnThread = (key: string) => isCreator.value ? permissions.value.hasOwn(key) : permissions.value.has(key)
const canSend = computed(() => mayActOnThread('thread.message.send'))
const canStop = computed(() => mayActOnThread('thread.stop'))
/**
 * US-008: a holder is stoppable for a viewer with any-row authority, or with own-row authority when that holder
 * was created by the signed-in viewer. The API re-checks the confirmed stop.
 */
const canStopQueuedHolder = (holder: ThreadSlotHolder): boolean =>
  permissions.value.has('thread.stop')
  || (permissions.value.hasOwn('thread.stop') && holder.createdById === auth.user.value?.id)
/**
 * pr-commands US-017: the move action shows while the API says the thread's runner can no longer host it
 * (`thread.movable`) AND the viewer holds the key the move route takes — the same own-row-or-any-row question End
 * session asks, because a move ends the session. The API re-checks both; this only decides whether to offer it.
 */
const canMove = computed(() => controller.thread.value?.movable === true && mayActOnThread('thread.end-session'))
/** thread-steer US-007: a running turn drives Stop, the tab title and the composer's hint from the same predicate. */
const turnRunning = computed(() => isTurnRunning(controller.messages.value))
/** Preserve mode access until US-011 moves this control into the composer. */
const allowedModes = computed<ThreadMode[]>(() => allowedThreadModes(permissions.value, isCreator.value))
const showModeControl = computed(() => {
  const kind = controller.thread.value?.kind
  if (kind === 'WORKSPACE') return false
  return kind === 'REPO' || allowedModes.value.length > 0
})

/** thread-steer US-007: true while a message already waits for the running turn to end (the composer's hint reads it). */
const hasWaiting = computed(() => hasWaitingMessage(controller.messages.value))
/**
 * branch fix B5: who may take a waiting message back. The API's discard route is the send key at its discard variant —
 * an any-row holder discards anybody's message, an own-row holder only their own — so the two grants and the viewer's
 * id are resolved here. Both fail closed (EMPTY_PERMISSIONS while the keys are unknown), which hides the control.
 */
const discardAuthority = computed(() => ({
  userId: auth.user.value?.id ?? null,
  anyRow: permissions.value.has('thread.message.send'),
  ownRow: permissions.value.hasOwn('thread.message.send'),
}))
// Both questions and session approvals steer the running job on its requester's behalf.
const canAnswer = computed(() => {
  const job = controller.thread.value?.activeJob
  return job?.state === 'RUNNING' && Boolean(job.requesterUserId)
    && job.requesterUserId === auth.user.value?.id && mayActOnThread('thread.answer')
})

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

onMounted(() => {
  const query = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(min-width: 1024px)')
    : null
  specSideWide.value = query === null ? true : query.matches
  if (query !== null) {
    const onChange = (event: MediaQueryListEvent): void => { specSideWide.value = event.matches }
    query.addEventListener('change', onChange)
    stopSpecSideWatch = () => query.removeEventListener('change', onChange)
  }
})
onBeforeUnmount(() => { stopSpecSideWatch?.() })

onMounted(() => {
  // useThread owns the thread lifecycle (load then start on mount with the EventSource guard,
  // stop on unmount); the page only loads the runner summaries the header's online dot reads.
  // A failed summaries load degrades gracefully: the header omits the runner line, and the turn
  // state is untouched (the stream and poll fallback are the controller's).
  void options.load().catch(() => undefined)
})

/**
 * Run one useThread action; every `{ ok: false, error }` result is toasted with extractApiError. W-M1: an action the
 * policy held answers `{ ok: false, pendingApproval }` — nothing failed and nothing ran, so the page names the
 * approval request the way a held move does instead of reporting an error.
 */
async function runAction(action: () => Promise<ThreadActionResult>): Promise<void> {
  const result = await action()
  if (result.pendingApproval !== undefined) {
    toast.success(t('fleet.threads.controls.actionPendingApproval', { id: result.pendingApproval }))
    return
  }
  if (!result.ok) toast.error(extractApiError(result.error))
}

/**
 * US-001: the send route is approval-gated, so `{ ok: false, pendingApproval }` means nothing was written
 * and nothing failed — the composer names the returned request itself, so no error is toasted here.
 *
 * thread-images US-014: the composer's image ids travel with the text, and the controller puts them in the body
 * only when there is at least one.
 */
const onSend = async (text: string, imageIds: string[]): Promise<ThreadActionResult> => {
  try {
    const result = await controller.send(text, imageIds)
    if (!result.ok && result.pendingApproval === undefined) toast.error(extractApiError(result.error))
    return result
  } finally {
    timelineHandle.value?.follow?.()
    void followPage()
  }
}
const { startNow, freeingSlot } = useStartNow(controller, holder =>
  permissions.value.has('thread.stop')
  || (permissions.value.hasOwn('thread.stop') && holder.createdById === auth.user.value?.id))
const onStop = (): Promise<void> => runAction(() => controller.stopTurn())
const onEndSession = (): Promise<void> => runAction(() => controller.endSession())
/**
 * pr-commands US-017: confirm, then move the thread to a runner that is available now. A REPO thread in `ask` or `full`
 * mode may hold worktree changes the move cannot carry, so `moveConfirmCopy` words the body that says they stay on the
 * old runner. A held move answers the approval request instead of moving, and the page names that request.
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
const onAnswer = async (requestId: string, text: string): Promise<void> => {
  try {
    await runAction(() => controller.answer(requestId, text))
  } finally {
    timelineHandle.value?.follow()
    void followPage()
  }
}
const onChangeMode = (mode: ThreadMode): Promise<ThreadActionResult> => controller.changeMode(mode)
const onDecideApproval = async (requestId: string, decision: ThreadApprovalDecision, webTrust?: ThreadWebTrust): Promise<ThreadActionResult> => {
  try {
    return webTrust === undefined
      ? await controller.decideApproval(requestId, decision)
      : await controller.decideApproval(requestId, decision, webTrust)
  } finally {
    timelineHandle.value?.follow()
    void followPage()
  }
}
/**
 * Whole-branch review B3/B13: one review state and batch coordinator for the page's lifetime. The review remounts
 * when Needs you pages or moves between the panel's pinned slot and the page column; the state stays keyed by the
 * active job and request, and a batch checks the live thread before every decision and stops when the page is left.
 */
const reviewCoordinator = useThreadReviewCoordinator({
  activeJobKey: () => controller.thread.value?.activeJob?.id ?? '',
  actions: () => controller.thread.value?.pendingActions ?? [],
  approvals: () => controller.thread.value?.pendingApprovals ?? [],
  isCreator: () => isCreator.value,
  canAnswer: () => canAnswer.value,
  decideApproval: onDecideApproval,
  onActionError: error => toast.error(extractApiError(error)),
})
const onRaiseCap = (value: number): Promise<void> => runAction(() => controller.raiseCap(value))
/**
 * worktree-cleanup US-009: the archive dialog's confirmation carries `force` — true only for "Archive anyway", which
 * is what discards a worktree's unpublished work. When the route refuses with 409 `threads.archiveUnpublished` (the
 * detail the page held predates the runner's last write), read the thread again and open the dialog once more: it
 * now lists the unpublished worktrees and its confirm is the force one. A failed re-read still reopens the dialog
 * over the detail the page already holds, so the person is never left with an unexplained refusal.
 */
const onArchive = async (payload: { force: boolean } = { force: false }): Promise<void> => {
  const result = await controller.archive(payload.force)
  if (result.ok) return
  if (!isArchiveConflict(result.error)) {
    toast.error(extractApiError(result.error))
    return
  }
  try {
    await controller.reloadThread()
  } catch {
    // The dialog reopens with the worktrees the page already knows about; the refusal was a conflict, not a failure.
  }
  archiveReopen.value += 1
}
/**
 * thread-grow-in-place US-014: each worktree row posts its own repository (`repoId`, the FleetRepo id), which the
 * controller sends in the body so the API acts on that row's checkout. The strip forwards the row's payload, so the
 * page only separates the repository from the handoff body the controller takes second.
 */
const onPublish = (payload: { repoId: string; openPr: boolean }): Promise<void> => runAction(() => controller.publish(payload.repoId, payload.openPr))
const onPlan = (payload: ThreadHandoffBody & { repoId: string }): Promise<void> => {
  const { repoId, ...body } = payload
  return runAction(() => controller.plan(repoId, body))
}
const onRun = (payload: ThreadHandoffBody & { repoId: string }): Promise<void> => {
  const { repoId, ...body } = payload
  return runAction(() => controller.run(repoId, body))
}
const onDiscard = (payload: { repoId: string }): Promise<void> => runAction(() => controller.discard(payload.repoId))
/**
 * thread-steer US-007: take back one waiting message from the transcript. The controller owns the scope-aware route and
 * refreshes the transcript, so the page only surfaces a refusal.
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
  <div ref="pageScroller" class="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:gap-4" data-testid="thread-page">
    <div class="flex min-w-0 flex-1 flex-col space-y-4">
    <template v-if="controller.thread.value">
      <FleetThreadsThreadHeader
        class="shrink-0"
        :thread="controller.thread.value"
        :runners="options.runners.value"
        :project-slug="slug"
        :spec-available="specAvailable"
        :mocks-only="mocksOnly"
        :actions="{ isCreator, canManage, canMove, archived: controller.thread.value.archivedAt !== null, maxCostUsd: controller.thread.value.maxCostUsd, worktrees: controller.thread.value.worktrees ?? [], archiveReopen, flowStatus }"
        @open-spec="specSheetOpen = true"
        @end-session="onEndSession"
        @raise-cap="onRaiseCap"
        @archive="onArchive"
        @move="onMove"
      />
      <FleetThreadsThreadKodaToolsNotice
        class="shrink-0"
        :thread="controller.thread.value"
      />
      <FleetThreadsThreadProjectCodeNotice
        class="shrink-0"
        :thread="controller.thread.value"
      />
      <!-- thread-grow-in-place US-014: one row per worktree — repository, branch, written files, PR status, stale
           banner and its own Publish, Discard, Plan and Run. A thread with no worktree renders nothing. -->
      <FleetThreadsThreadWorktreeStrip
        class="shrink-0"
        :thread="controller.thread.value"
        :messages="controller.messages.value"
        :is-creator="isCreator"
        :slug="slug"
        :flow-status="flowStatus"
        :bar-repo-ids="barRepoIds"
        @publish="onPublish"
        @discard="onDiscard"
        @plan="onPlan"
        @run="onRun"
      />
      <FleetThreadsThreadQueuedNotice class="shrink-0" :thread="controller.thread.value" :project="slug" :busy="freeingSlot"
        :can-stop="canStopQueuedHolder" @start-now="startNow" />
      <!-- R3-2: the detail can arrive before the transcript; without this the thread reads as empty. -->
      <LoadingState
        v-if="controller.transcriptLoading.value && controller.messages.value.length === 0"
        data-testid="thread-transcript-loading"
      />
      <FleetThreadsThreadTimeline
        v-else
        ref="timelineHandle"
        separate-review
        :thread="controller.thread.value"
        :messages="controller.messages.value"
        :is-creator="isCreator"
        :can-answer="canAnswer"
        :jobs="handoffJobs.jobs.value"
        :slug="slug"
        :mocks="mocks"
        :image-base-path="imageBasePath"
        :discard-authority="discardAuthority"
        :question-elsewhere="true"
        @answer="onAnswer"
        @discard="onDiscardMessage"
      />
      <FleetThreadsThreadNeedsYou
        v-if="!showNeedsYouInPanel"
        class="shrink-0"
        :slug="slug"
        :thread="controller.thread.value"
        :items="needsYou"
        :state="needsYouState"
        :review-coordinator="reviewCoordinator"
        mode="one"
        :can-answer="canAnswer"
        :is-creator="isCreator"
        :decide="onDecideApproval"
        @answer="onAnswer"
      />
      <FleetThreadsThreadTodoPanel v-if="!showNeedsYouInPanel" class="shrink-0" :todos="controller.thread.value.todos" />
      <FleetThreadsThreadFlowStrip class="shrink-0" :slug="slug" :status="flowStatus" :retry="flowRetry.view.value" @retry-step="flowRetry.retry" @start-again="onStartAgain" @open-flow-tab="onOpenFlowTab" @needs-you="focusNeedsYou" />
      <FleetThreadsThreadComposer
        ref="composerHandle"
        class="sticky bottom-0 z-10 shrink-0"
        :session-closed="sessionLabel(controller.thread.value) === 'closed'"
        :composer-state="composerState(controller.thread.value, controller.messages.value, { canSend })"
        :show-stop="canStop && turnRunning"
        :hold-key="`thread.message.send:${threadId}`"
        :inbox-slug="slug"
        :send="onSend"
        :upload-path="uploadPath"
        :can-upload-images="canUploadImages"
        :turn-running="turnRunning"
        :backend-kind="controller.thread.value.backend.kind"
        :has-waiting-message="hasWaiting"
        :mcp-catalog="controller.thread.value.backend.kind === 'native' ? controller.thread.value.session?.mcpCatalog : undefined"
        @stop="onStop"
      >
        <template v-if="showModeControl" #leading>
          <FleetThreadsThreadModeControl :thread="controller.thread.value" :allowed="allowedModes" :change-mode="onChangeMode" />
        </template>
      </FleetThreadsThreadComposer>
      <FleetThreadsThreadFlowsPanel v-if="!specAvailable" id="thread-flows-panel" tabindex="-1" class="shrink-0" :slug="slug" :thread-id="threadId" />
      <!--
        W-M5: the narrow spec sheet is a real modal dialog (role, aria-modal, labelled by its title, Escape, focus
        moved in and returned to the opener, the page behind inert for assistive tech). W-M2: Ask closes it first.
      -->
      <Dialog v-if="specSheetOpen && specAvailable" :open="true" @update:open="onSpecSheetOpenChange">
        <DialogContent
          class="left-0 top-0 flex h-dvh max-h-none w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-y-auto rounded-none p-4 data-[state=open]:slide-in-from-left-0 data-[state=open]:slide-in-from-top-0 sm:rounded-none"
          data-testid="thread-spec-sheet"
          :aria-describedby="undefined"
        >
          <div class="mb-3 flex items-center justify-between"><DialogTitle class="text-lg font-semibold">{{ t(mocksOnly ? 'fleet.mocks.tab' : 'fleet.threads.specPanel.title') }}</DialogTitle><Button type="button" variant="outline" data-testid="thread-spec-close" @click="specSheetOpen = false">{{ t('common.close') }}</Button></div>
          <FleetThreadsThreadSpecPanel v-model:repo-id="specRepoId" v-model:tab="specTab" :flow-all-repos="specAllRepos" :mocks="mocks" :slug="slug" :thread="controller.thread.value" @ask="onSheetAsk">
            <template #flow><FleetThreadsThreadPreApprovalCard class="shrink-0" :slug="slug" :thread="controller.thread.value" @changed="controller.reloadThread()" /></template>
            <template v-if="hasSpec" #bar><FleetThreadsThreadSpecApprovalBar ref="specApprovalBar" :slug="slug" :thread="controller.thread.value" :publish="(repoId) => controller.publish(repoId)" :flow-status="flowStatus" @started="onFlowStarted" /></template>
          </FleetThreadsThreadSpecPanel>
        </DialogContent>
      </Dialog>
      <FleetThreadsThreadStartFlow id="thread-start-flow" tabindex="-1" class="shrink-0" :slug="slug" :thread="controller.thread.value" />
      <FleetThreadsThreadStartMission class="shrink-0" :slug="slug" :thread="controller.thread.value" />
      <!-- US-013: with a spec the auto-approve card lives in the panel's Flow pane; without one it stays here. -->
      <FleetThreadsThreadPreApprovalCard v-if="!specAvailable" class="shrink-0" :slug="slug" :thread="controller.thread.value" @changed="controller.reloadThread()" />
    </template>
    </div>
    <FleetThreadsThreadSpecPanel v-if="specAvailable && controller.thread.value && !specSheetOpen && specSideWide" v-model:repo-id="specRepoId" v-model:tab="specTab" v-model:collapsed="specPanelCollapsed" :flow-all-repos="specAllRepos" :mocks="mocks" :rail="{ needsYou: needsYou.length, todo: todoRail, flowKind: flowStatus?.kind ?? null }" collapsible :class="['hidden min-w-0 lg:flex lg:shrink-0', specPanelCollapsed ? 'lg:w-24' : 'lg:w-[32rem]']" :slug="slug" :thread="controller.thread.value" @ask="composerHandle?.insertQuote($event)">
      <template #pinned>
        <FleetThreadsThreadNeedsYou
          v-if="showNeedsYouInPanel"
          :slug="slug"
          :thread="controller.thread.value"
          :items="needsYou"
          :state="needsYouState"
          :review-coordinator="reviewCoordinator"
          mode="section"
          :can-answer="canAnswer"
          :is-creator="isCreator"
          :decide="onDecideApproval"
          @answer="onAnswer"
        />
        <FleetThreadsThreadTodoPanel v-if="showNeedsYouInPanel" :todos="controller.thread.value.todos" />
      </template>
      <template #flow><FleetThreadsThreadPreApprovalCard class="shrink-0" :slug="slug" :thread="controller.thread.value" @changed="controller.reloadThread()" /></template>
      <template v-if="hasSpec" #bar><FleetThreadsThreadSpecApprovalBar ref="specApprovalBar" :slug="slug" :thread="controller.thread.value" :publish="(repoId) => controller.publish(repoId)" :flow-status="flowStatus" @started="onFlowStarted" /></template>
    </FleetThreadsThreadSpecPanel>
    <p v-if="!controller.thread?.value && controller.unavailable?.value" role="status" class="text-sm text-muted-foreground">
      {{ t('fleet.threads.detail.unavailable') }}
    </p>
    <ErrorState v-else-if="controller.loadFailed?.value" @retry="controller.loadThread()" />
    <LoadingState v-else-if="controller.loading?.value" />
  </div>
</template>