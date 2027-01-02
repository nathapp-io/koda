<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { extractApiError, useApi } from '~/composables/useApi'
import { useThreadFlows } from '~/composables/useThreadFlows'
import { pendingApproval } from '~/lib/approval-requests'
import { apiPath } from '~/lib/api-path'
import {
  bundleBarState,
  bundleBody,
  BUNDLE_MAX_CAP_USD,
  bundleTotal,
  isValidBundleCap,
  publishJobActive,
  publishOutcomeCheck,
  publishOutcomeKey,
  PUBLISH_CONFIRM_TIMEOUT_MS,
  worktreeNeedsPublish,
  type PublishDispatch,
} from '~/lib/thread-flow-bundle'
import { threadTicketRefs } from '~/lib/fleet-ticket-links'
import { mockSkipMessageKey, mockSkipOffersRetry } from '~/lib/mock-skip'
import { knownUiMockGap } from '~/lib/ui-mock-gap'
import { draftWorktrees } from '~/lib/thread-spec-panel'
import { defaultFlowRoles } from '~/lib/fleet-flow-start-defaults'
import { isLiveFlow, type FleetFlowDto } from '~/lib/fleet-flows'
import { flowStatusShortKey } from '~/lib/thread-flow-status'
import type { ThreadFlowStatus } from '~/lib/thread-flow-status'
import type { ThreadDetailDto, ThreadWorktreeDto } from '~/lib/thread-types'

const props = defineProps<{
  slug: string
  thread: ThreadDetailDto
  publish: (repoId: string, openPr?: boolean) => Promise<unknown>
  /** How long one publish may wait for its confirmed outcome; defaults to PUBLISH_CONFIRM_TIMEOUT_MS (branch fix B4). */
  publishTimeoutMs?: number
  /** US-013: the page-owned flow status; its short line replaces the start control while a started flow is live. */
  flowStatus?: ThreadFlowStatus | null
}>()
const emit = defineEmits<{ (event: 'started', flowIds: string[]): void }>()
const { t } = useI18n()
const { $api } = useApi()
const { permissions } = useProjectPermissions(props.slug)
const auth = useAuth()
// The shared flow list of this thread (the Flow tab and Start flow read the same state); the bar never loads it on mount.
const { records: flowRecords, load: loadFlows, recordCreated } = useThreadFlows(props.slug, props.thread.id)
const caps = reactive<Record<string, number>>({})
/** #849: what each repository's flow will deliver, and a reference typed but not added yet. */
const tickets = reactive<Record<string, string[]>>({})
const pendingTickets = reactive<Record<string, string>>({})
const busy = ref(false)
const error = ref('')
const waiting = ref(false)
/** W-M4: the bundle was started (not held): the flows exist and the shared list has been refreshed. */
const started = ref(false)
const worktrees = computed(() => draftWorktrees(props.thread))
const step = computed(() => bundleBarState(worktrees.value))
const total = computed(() => bundleTotal(worktrees.value.map(worktree => caps[worktree.repoId] ?? 10)))

// Branch fix B8: each step needs the keys its route requires, with the creator/any-row ownership rule the publish
// route applies. The publish route additionally steers a live session's publish into that turn and takes only its
// requester's word for it (`threads.sessionOtherPrincipal` otherwise), so an otherwise authorized viewer who is not
// that requester still gets a disabled control. That rule compares the principal's type too: the DTO answers a
// non-USER requester (an agent's own session) with a null `requesterUserId`, which is not this viewer's either.
// No live session leaves the control to the permission and ownership rules. A gate only hides or disables the
// control; every API refusal still renders through extractApiError.
const isCreator = computed(() => props.thread.createdById === auth.user.value?.id)
/** The requester of the RUNNING session on this thread (null when the API maps one away, e.g. an agent's own), or undefined when no session is live. */
const liveSessionRequester = computed<string | null | undefined>(() => {
  const job = props.thread.activeJob
  return job?.state === 'RUNNING' ? job.requesterUserId ?? null : undefined
})
const ownsLiveSession = computed(() => {
  const requester = liveSessionRequester.value
  if (requester === undefined) return true
  return requester !== null && requester === auth.user.value?.id
})
const canPublish = computed(() => ownsLiveSession.value && (isCreator.value
  ? permissions.value.hasOwn('thread.publish')
  : permissions.value.has('thread.publish')))
const canStart = computed(() => permissions.value.has('fleet.flow.create') && permissions.value.has('fleet.flow.start'))
// #700: the API refuses both steps on an archived thread (409 threads.archived), so the bar never offers them there.
const archived = computed(() => props.thread.archivedAt !== null)
const canAct = computed(() => !archived.value && (step.value === 'publish' ? canPublish.value : canStart.value))
// W-M4: a live flow of any of the bar's repositories makes another start a 409 (one live flow per thread and
// repository), so Start waits until the shared flow records show none. Publishing is not affected.
const liveFlow = computed(() => worktrees.value.some(worktree => flowRecords.value.some(flow => flow.repoId === worktree.repoId && isLiveFlow(flow.state))))
// W-L3: the caps the API would refuse (empty, zero, negative, over 1000, more than four decimals).
const invalidCapRepos = computed(() => new Set(worktrees.value.filter(worktree => !isValidBundleCap(caps[worktree.repoId] ?? 10)).map(worktree => worktree.repoId)))
const startBlocked = computed(() => step.value === 'start' && (liveFlow.value || invalidCapRepos.value.size > 0))
const blockedReason = computed<null | 'archived' | 'sessionOther' | 'sessionAgent' | 'permission' | 'liveFlow' | 'capInvalid'>(() => {
  if (busy.value || worktrees.value.length === 0 || showStarted.value) return null
  if (archived.value) return 'archived'
  // #702 W-L7: a null requester is an agent's own session (the API maps a non-USER requester away), not a person's.
  if (step.value === 'publish' && !ownsLiveSession.value) return liveSessionRequester.value === null ? 'sessionAgent' : 'sessionOther'
  if (!canAct.value) return 'permission'
  if (step.value === 'start' && liveFlow.value) return 'liveFlow'
  if (step.value === 'start' && invalidCapRepos.value.size > 0) return 'capInvalid'
  return null
})

// mock-publish: a skipped mock set never holds the bar on Publish, so trying it again is its own secondary action,
// gated exactly like Publish. On either step it covers only the skipped worktrees the primary Publish does not.
const retryable = computed(() => worktrees.value.filter(worktree => mockSkipOffersRetry(worktree.mockSkipReason) && !worktreeNeedsPublish(worktree)))
const republishRefusal = computed<null | 'archived' | 'sessionOther' | 'sessionAgent' | 'permission'>(() => {
  if (archived.value) return 'archived'
  if (!ownsLiveSession.value) return liveSessionRequester.value === null ? 'sessionAgent' : 'sessionOther'
  return canPublish.value ? null : 'permission'
})
/** The element that words the refusal: the primary action's line when it says the same, else this button's own. */
const republishReasonId = computed(() => {
  if (republishRefusal.value === null) return undefined
  return republishRefusal.value === blockedReason.value ? 'bundle-action-reason' : 'bundle-publish-again-reason'
})

// Branch fix B5: native threads inherit their model for both roles; an ACP-backed thread names them explicitly.
const roleDefaults = computed(() => defaultFlowRoles(props.thread))
const needsRoles = computed(() => roleDefaults.value.reviewer === '' || roleDefaults.value.supervisor === '')
const roles = reactive({ reviewer: roleDefaults.value.reviewer, supervisor: roleDefaults.value.supervisor })
const roleDefaultsKey = computed(() => `${props.thread.id}\u0000${roleDefaults.value.reviewer}\u0000${roleDefaults.value.supervisor}`)
watch(roleDefaultsKey, () => {
  roles.reviewer = roleDefaults.value.reviewer
  roles.supervisor = roleDefaults.value.supervisor
}, { immediate: true })
/** The bundle route's role pattern (apps/api `flow-input.ts` `ROLE_RE`). */
const ROLE_PATTERN = /^[A-Za-z0-9._:/\x5b\x5d=,-]{1,200}$/

// A refusal such as the 409 "already has a live flow" describes the thread as it was: once the thread's worktrees
// or live session change, or a flow of the thread changes state (a stopped flow ends a "live flow" refusal), the
// message is stale. A running submission owns the field, so it is left alone.
const threadStateKey = computed(() => JSON.stringify([
  props.thread.worktrees,
  props.thread.activeJob?.id ?? null,
  flowRecords.value.map(flow => `${flow.id}:${flow.state}`),
]))
// `errorKey` is the thread state the error was shown against; only a different state makes it stale.
let errorKey = ''
watch(threadStateKey, (key) => {
  // W-M3: a held-request note describes the thread as it was too: once the request is decided the state moves on.
  if (!busy.value && key !== errorKey) {
    error.value = ''
    waiting.value = false
  }
})

watch(worktrees, (rows) => {
  for (const worktree of rows) {
    caps[worktree.repoId] ??= 10
    tickets[worktree.repoId] ??= threadTicketRefs(props.thread)
  }
}, { immediate: true })

/** The roles a submission carries, or null when an ACP thread's role inputs are missing or malformed. */
function effectiveRoles(): { reviewer: string; supervisor: string } | null {
  if (!needsRoles.value) return roleDefaults.value
  const reviewer = roles.reviewer.trim()
  const supervisor = roles.supervisor.trim()
  if (!ROLE_PATTERN.test(reviewer) || !ROLE_PATTERN.test(supervisor)) return null
  return { reviewer, supervisor }
}

/**
 * W-M4: a bundle the API started answers its flows; put them in the shared list so the Flow tab and Start flow see them
 * at once (the list is otherwise only read on load), and fall back to a read when the answer carries none.
 *
 * US-013 (fix round 1): the bundle route answering is the start boundary. Refreshing the shared list is a convenience
 * for the other readers, so a failed read must not swallow `started` — the page and the Flow tab re-read the same list
 * through `useThreadFlowStatus().refresh()` once they hear about the start, and the bar's state must not report the
 * successful start as a failure.
 */
async function recordStarted(result: unknown): Promise<void> {
  const flows = Array.isArray(result) ? result.filter((flow): flow is FleetFlowDto => typeof (flow as { id?: unknown } | null)?.id === 'string') : []
  if (flows.length === 0) {
    try {
      await loadFlows()
    } catch {
      // The flows exist; only the shared list read failed, and the page's refresh after `started` reads it again.
    }
  }
  else for (const flow of flows) recordCreated(flow)
  started.value = true
  emit('started', flows.map(flow => flow.id))
}

/**
 * US-013: once this bar has started its flows and one of them is still live, it names the flow's state (the short
 * status line the strip shares) instead of offering a disabled start control. Without a page status it keeps its
 * own started note. Branch fix B8: the started line belongs to the start step only — new unpublished work switches
 * the bar back to Publish, which must stay available while the started flow is live.
 */
const showStarted = computed(() => started.value && liveFlow.value && step.value === 'start')
const startedLine = computed(() => {
  const status = props.flowStatus ?? null
  return t(status === null ? 'fleet.threads.specPanel.bar.started' : flowStatusShortKey(status.kind))
})

// mock-flow-checks: asked, never a gate. A listed worktree with a gap words the Start step; nothing here disables it.
const mockGaps = computed(() => new Map(step.value !== 'start' || showStarted.value
  ? []
  : worktrees.value.flatMap((worktree) => {
    const gap = knownUiMockGap(worktree.uiMockGap)
    return gap === null ? [] : [[worktree.repoId, gap] as const]
  })))
// #765: said, never a gate. A committed mock the published spec does not name, per listed worktree at the Start step.
const unnamedMocks = computed(() => new Map(step.value !== 'start' || showStarted.value
  ? []
  : worktrees.value.flatMap((worktree) => {
    const paths = worktree.mockRefsUnnamed ?? []
    return paths.length === 0 ? [] : [[worktree.repoId, paths] as const]
  })))
const actionKey = computed(() => {
  if (step.value === 'publish') return 'fleet.threads.specPanel.bar.publish'
  return mockGaps.value.size > 0 ? 'fleet.threads.bar.mockGap.startAnyway' : 'fleet.threads.specPanel.bar.start'
})

/** The action control, as a template ref: a component ref gives its public instance, so the element is its `$el`. */
const actionButton = ref<unknown>(null)
// US-013: the one predicate the start control's `disabled` and focusStart() read, so "enabled" cannot drift.
const startDisabled = computed(() => busy.value || worktrees.value.length === 0 || !canAct.value || startBlocked.value)

/** The start control's element, or null when this render has none. */
function startElement(): { focus: () => void } | null {
  const target = actionButton.value as { $el?: unknown } | null
  if (target === null || target === undefined) return null
  const element = (target.$el ?? target) as { focus?: unknown }
  return typeof element.focus === 'function' ? element as { focus: () => void } : null
}

/**
 * US-013: focuses the start control when it is rendered and enabled, and returns whether it did. A bar on the
 * publish step, one already started, or a disabled control answers false: the page then leaves the panel expanded
 * on the Flow tab, with the bar's own reason in view.
 */
function focusStart(): boolean {
  if (step.value !== 'start' || startDisabled.value) return false
  const element = startElement()
  if (element === null) return false
  element.focus()
  return true
}

defineExpose({ focusStart })

/** Cancels any waiter still parked on a thread update when the bar disappears. */
const publishWaiters = new Set<() => void>()
onBeforeUnmount(() => {
  for (const cancel of publishWaiters) cancel()
})

/** Resolves true when the thread prop is replaced before `timeoutMs`, false on timeout, cancellation or unmount. */
function nextThreadChange(timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    let stop: (() => void) | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (changed: boolean): void => {
      if (settled) return
      settled = true
      stop?.()
      if (timer !== null) clearTimeout(timer)
      publishWaiters.delete(cancel)
      resolve(changed)
    }
    const cancel = (): void => finish(false)
    publishWaiters.add(cancel)
    stop = watch(() => props.thread, () => finish(true))
    timer = setTimeout(() => finish(false), timeoutMs)
  })
}

type PublishOutcome = { ok: true } | { ok: false; timedOut?: boolean }

/**
 * Branch fix B4: waits until the thread reports a new, confirmed publish outcome for the job the route dispatched
 * and — for a standalone publish — that job has ceased to be the thread's active job. The POST answering only means
 * a publish job was dispatched: the `published` write can land while that job is still running, and a POST sent then
 * is refused `threads.busy`, so the next repository waits for both.
 */
async function awaitPublishOutcome(repoId: string, dispatch: PublishDispatch): Promise<PublishOutcome> {
  const timeoutMs = props.publishTimeoutMs ?? PUBLISH_CONFIRM_TIMEOUT_MS
  const deadline = Date.now() + Math.max(1, timeoutMs)
  for (;;) {
    const current = worktrees.value.find(worktree => worktree.repoId === repoId)
    if (current !== undefined) {
      const check = publishOutcomeCheck(current, dispatch)
      if (check === 'failed') return { ok: false }
      if (check === 'done' && !publishJobActive(props.thread, dispatch)) return { ok: true }
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) return { ok: false, timedOut: true }
    const changed = await nextThreadChange(remaining)
    if (!changed) return { ok: false, timedOut: true }
  }
}

/** Branch fix B4: the standalone PUBLISH job the publish route answered (`{ jobId }`), when it named one. */
function dispatchedPublishJobId(result: unknown): string | null {
  const jobId = (result as { publishJobId?: unknown } | null)?.publishJobId
  return typeof jobId === 'string' && jobId.length > 0 ? jobId : null
}

function isPendingApprovalResult(result: unknown): boolean {
  return result !== null && typeof result === 'object'
    && typeof (result as { pendingApproval?: unknown }).pendingApproval === 'string'
}

function isFailedResult(result: unknown): result is { ok: false; error?: unknown } {
  return result !== null && typeof result === 'object' && 'ok' in result && (result as { ok?: unknown }).ok === false
}

/** Branch fix B4: publish each of these worktrees in turn, each only after the previous outcome is confirmed. */
async function publishEach(rows: readonly ThreadWorktreeDto[]): Promise<void> {
  for (const worktree of rows) {
    const before = publishOutcomeKey(worktree)
    const result = await props.publish(worktree.repoId)
    if (isPendingApprovalResult(result)) {
      waiting.value = true
      return
    }
    if (isFailedResult(result)) {
      throw ('error' in result && result.error !== undefined
        ? result.error
        : new Error(t('fleet.threads.specPanel.bar.publishFailed')))
    }
    const outcome = await awaitPublishOutcome(worktree.repoId, { before, jobId: dispatchedPublishJobId(result) })
    if (outcome.ok) continue
    throw new Error(t(outcome.timedOut === true
      ? 'fleet.threads.specPanel.bar.publishTimeout'
      : 'fleet.threads.specPanel.bar.publishFailed'))
  }
}

/** One submission at a time, with its refusal shown against the thread state it was made in. */
async function attempt(action: () => Promise<void>): Promise<void> {
  error.value = ''
  waiting.value = false
  busy.value = true
  try {
    await action()
  }
  catch (cause) {
    error.value = extractApiError(cause)
    // A 409 means a live flow blocked the bundle: refresh the shared list so the Flow tab shows it.
    if ((cause as { status?: unknown } | null)?.status === 409) await loadFlows()
  }
  finally {
    errorKey = threadStateKey.value
    busy.value = false
  }
}

async function startBundle(): Promise<void> {
  const roleValues = effectiveRoles()
  if (roleValues === null) {
    error.value = t('fleet.threads.specPanel.bar.rolesRequired')
    return
  }
  if (worktrees.value.some(worktree => pendingTickets[worktree.repoId])) {
    error.value = t('fleet.flows.start.ticketPending')
    return
  }
  const body = bundleBody(worktrees.value, caps, roleValues, tickets)
  const result = await $api.post<unknown>(apiPath`/projects/${props.slug}/threads/${props.thread.id}/flow-bundles`, body)
  waiting.value = pendingApproval(result, 'fleet.flow.start')
  if (!waiting.value) await recordStarted(result)
}

async function submit(): Promise<void> {
  if (busy.value || worktrees.value.length === 0 || !canAct.value || startBlocked.value) return
  started.value = false
  await attempt(() => step.value === 'publish' ? publishEach(worktrees.value.filter(worktreeNeedsPublish)) : startBundle())
}

/** mock-publish: publishes only the worktrees whose mocks were skipped for a reason worth a retry. */
async function publishAgain(): Promise<void> {
  if (busy.value || republishRefusal.value !== null) return
  await attempt(() => publishEach(retryable.value))
}
</script>

<template>
  <section class="flex flex-col gap-2 border-t border-border pt-3" data-testid="thread-spec-approval-bar">
    <div v-for="worktree in worktrees" :key="worktree.repoId" class="flex flex-wrap items-center justify-between gap-2 text-xs">
      <div><span class="font-medium">{{ worktree.repo ?? worktree.repoId }}</span><span class="ms-2 text-muted-foreground">feat/{{ worktree.feature }}</span></div>
      <label class="flex items-center gap-2">{{ t('fleet.threads.specPanel.bar.cap') }}
        <input :value="caps[worktree.repoId] ?? 10" type="number" min="0" step="0.01" :aria-invalid="invalidCapRepos.has(worktree.repoId)" :disabled="archived" :data-testid="`bundle-cap-${worktree.repoId}`" :aria-label="t('fleet.threads.specPanel.bar.capFor', { repo: worktree.repo ?? worktree.repoId })" class="w-24 rounded border border-input bg-background px-2 py-1" @input="caps[worktree.repoId] = Number(($event.target as HTMLInputElement).value)" />
      </label>
      <p v-if="invalidCapRepos.has(worktree.repoId)" role="alert" class="w-full text-status-rejected" :data-testid="`bundle-cap-error-${worktree.repoId}`">{{ t('fleet.threads.specPanel.bar.capInvalid', { max: BUNDLE_MAX_CAP_USD }) }}</p>
      <div v-if="step === 'start' && canStart && !archived && !showStarted" class="w-full space-y-1">
        <p class="text-muted-foreground">{{ t('fleet.flows.start.tickets') }}</p>
        <FleetTicketPicker :slug="slug" :model-value="tickets[worktree.repoId] ?? []" :test-id="`bundle-tickets-${worktree.repoId}`" @update:model-value="tickets[worktree.repoId] = $event" @update:pending="pendingTickets[worktree.repoId] = $event" />
      </div>
      <p v-if="worktree.mocksAhead" class="w-full text-muted-foreground" :data-testid="`bundle-mocks-ahead-${worktree.repoId}`">{{ t('fleet.threads.bar.mocksAhead') }}</p>
      <p v-if="worktree.mockSkipReason" role="status" class="w-full text-muted-foreground" :data-testid="`bundle-mock-skip-${worktree.repoId}`">{{ t(mockSkipMessageKey(worktree.mockSkipReason)) }}</p>
      <p v-if="mockGaps.has(worktree.repoId)" role="status" class="w-full text-muted-foreground" :data-testid="`bundle-mock-gap-${worktree.repoId}`">{{ t(`fleet.threads.bar.mockGap.${mockGaps.get(worktree.repoId)}`) }}</p>
      <p v-if="unnamedMocks.has(worktree.repoId)" role="status" class="w-full text-muted-foreground" :data-testid="`bundle-mock-unnamed-${worktree.repoId}`">{{ t('fleet.threads.bar.mockUnnamed.notice') }} <span class="break-all font-mono">{{ unnamedMocks.get(worktree.repoId)?.join(', ') }}</span></p>
    </div>
    <div v-if="needsRoles" class="flex flex-wrap gap-2 text-xs">
      <label class="flex items-center gap-2">{{ t('fleet.threads.specPanel.bar.reviewer') }}
        <input :value="roles.reviewer" type="text" :disabled="archived" data-testid="bundle-reviewer" class="w-40 rounded border border-input bg-background px-2 py-1" @input="roles.reviewer = ($event.target as HTMLInputElement).value" />
      </label>
      <label class="flex items-center gap-2">{{ t('fleet.threads.specPanel.bar.supervisor') }}
        <input :value="roles.supervisor" type="text" :disabled="archived" data-testid="bundle-supervisor" class="w-40 rounded border border-input bg-background px-2 py-1" @input="roles.supervisor = ($event.target as HTMLInputElement).value" />
      </label>
    </div>
    <p v-if="unnamedMocks.size > 0" class="text-xs text-muted-foreground" data-testid="bundle-mock-unnamed-hint">{{ t('fleet.threads.bar.mockUnnamed.hint') }}</p>
    <p v-if="mockGaps.size > 0" class="text-xs text-muted-foreground" data-testid="bundle-mock-gap-hint">{{ t('fleet.threads.bar.mockGap.hint') }}</p>
    <p class="text-xs text-muted-foreground" data-testid="bundle-total">{{ t('fleet.threads.specPanel.bar.total', { total }) }}</p>
    <p v-if="error" role="alert" data-testid="bundle-error">{{ error }}</p>
    <p v-if="waiting" role="status" data-testid="bundle-waiting">{{ t('fleet.threads.specPanel.bar.waiting') }}</p>
    <p v-if="showStarted" role="status" data-testid="bundle-started">{{ startedLine }}</p>
    <p v-if="blockedReason" id="bundle-action-reason" class="text-xs text-muted-foreground" data-testid="bundle-action-reason">{{ t(`fleet.threads.specPanel.bar.blocked.${blockedReason}`) }}</p>
    <Button v-if="!showStarted" ref="actionButton" type="button" :disabled="startDisabled" :aria-describedby="blockedReason ? 'bundle-action-reason' : undefined" :title="blockedReason ? t(`fleet.threads.specPanel.bar.blocked.${blockedReason}`) : undefined" data-testid="bundle-action" @click="submit">
      {{ t(actionKey) }}
    </Button>
    <template v-if="retryable.length > 0">
      <p v-if="republishReasonId === 'bundle-publish-again-reason'" id="bundle-publish-again-reason" class="text-xs text-muted-foreground" data-testid="bundle-publish-again-reason">{{ t(`fleet.threads.specPanel.bar.blocked.${republishRefusal}`) }}</p>
      <Button type="button" variant="outline" :disabled="busy || republishRefusal !== null" :aria-describedby="republishReasonId" :title="republishRefusal ? t(`fleet.threads.specPanel.bar.blocked.${republishRefusal}`) : undefined" data-testid="bundle-publish-again" @click="publishAgain">
        {{ t('fleet.threads.bar.publishAgain') }}
      </Button>
    </template>
  </section>
</template>
