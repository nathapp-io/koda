<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { focusFirstInvalid } from '~/lib/focus-target'
import { useForm } from 'vee-validate'
import type { Path } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { ApiError, extractApiError } from '~/composables/useApi'
import { buildDispatchSchema, DISPATCH_DEFAULTS, FEATURE_RE, dispatchFeatureOf, dispatchPrefillFromQuery, dispatchSnapshot, liveDispatchValues, prefillNotice, toDispatchBody } from '~/lib/fleet-dispatch'
import type { DispatchFormValues } from '~/lib/fleet-dispatch'
import { BASH_MODES } from '~/lib/fleet-bash-mode'
import { repoChoices } from '~/lib/fleet-repo-choices'
import type { FleetJobDto, FleetRunnerSummary } from '~/lib/fleet-types'
import type { DispatchResponse } from '~/composables/useFleetJobs'
import { inboxHref, pendingApproval } from '~/lib/approval-requests'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'
import FleetPlacementResult from '~/components/fleet/FleetPlacementResult.vue'
import type { PlacementMode, ScheduleSeed } from '~/lib/fleet-schedules'
import WorkProfiles from '~/components/fleet/WorkProfiles.vue'
import FleetTokenListInput from '~/components/fleet/FleetTokenListInput.vue'
import FleetTicketPicker from '~/components/fleet/TicketPicker.vue'
import DispatchSpecPicker from '~/components/fleet/DispatchSpecPicker.vue'
import { useDispatchSpecs } from '~/composables/useDispatchSpecs'
import { useProjectDispatchDefaults } from '~/composables/useProjectDispatchDefaults'
import { ticketThreadStartLink } from '~/lib/ticket-thread-start'
import { useThreadsEnabled } from '~/composables/useThreadsEnabled'

definePageMeta({ layout: 'default' })

const route = useRoute()
const slug = route.params.project as string
const { t } = useI18n()
const toast = useAppToast()
const jobsApi = useFleetJobs(slug)
const options = useFleetDispatchOptions(slug)
const defaults = useProjectDispatchDefaults(slug)
// Permissions P1 US-008: the form follows the key the dispatch route requires.
const { permissions, pending: permissionsPending } = useProjectPermissions(slug)
const canDispatch = computed(() => permissions.value.has('fleet.job.dispatch'))

const loadFailed = ref(false)
let profilesEdited = false
const loadingOptions = ref(options.repos.value.length === 0)
/** P7: which prefill notice to show, if any. */
const prefilled = ref<'ticket' | 'plan' | 'review' | null>(null)
async function loadOptions() {
  try {
    await options.load()
  }
  catch (err: unknown) {
    loadingOptions.value = false
    loadFailed.value = true
    toast.error(extractApiError(err))
    return
  }
  loadingOptions.value = false
  loadFailed.value = false
  const prefill = dispatchPrefillFromQuery((route.query ?? {}) as Record<string, unknown>)
  let applied = false
  if (prefill.command !== undefined) { setFieldValue('command', prefill.command); applied = true }
  const repoPrefilled = prefill.repoId !== undefined && options.repos.value.some((r) => r.id === prefill.repoId)
  if (prefill.repoId !== undefined && repoPrefilled) { setFieldValue('repoId', prefill.repoId); applied = true }
  if (!prefill.repoId && !options.moreRepos?.value && options.repos.value.length === 1) setFieldValue('repoId', options.repos.value[0].id)
  if (prefill.feature !== undefined) { setFieldValue('feature', prefill.feature); applied = true }
  if (prefill.prNumber !== undefined) { setFieldValue('prNumber', prefill.prNumber); applied = true }
  if (prefill.profiles !== undefined) { setFieldValue('profiles', prefill.profiles); applied = true }
  if (prefill.ref !== undefined) { setFieldValue('ref', prefill.ref); applied = true }
  if (prefill.ticketRefs !== undefined) { setFieldValue('ticketRefs', prefill.ticketRefs); applied = true }
  prefilled.value = applied ? prefillNotice(prefill) : null
  await defaults.load()
  if (!profilesEdited && prefill.profiles === undefined && (values.profiles?.length ?? 0) === 0 && defaults.recommendedProfiles.value.length > 0) {
    setFieldValue('profiles', [...defaults.recommendedProfiles.value])
  }
}
onMounted(loadOptions)

const formRef = ref<HTMLFormElement | null>(null)
/**
 * US-011 (05-07): an explicit submit validates one immutable snapshot of the form (see `onSubmit`),
 * so the form keeps no live validation schema — a per-field schema would validate the live values
 * while the request is being prepared.
 */
const dispatchSchema = toTypedSchema(buildDispatchSchema(t))
/** A field name the dispatch schema can report an issue under. */
type DispatchIssuePath = Path<DispatchFormValues>
const { values, setFieldValue, setFieldError, errors } = useForm({
  initialValues: { ...DISPATCH_DEFAULTS },
  keepValuesOnUnmount: true,
})

watch(() => values.profiles, () => { profilesEdited = true }, { deep: true, flush: 'sync' })

const specs = useDispatchSpecs(slug)
// A manual name or a deep link wins. Track provenance so changing specs can replace
// generated names without rewriting an edit, even if the same spec arrives twice.
let suggestedFeature = ''
let automaticPath = ''
function suggestFeature(name: string) {
  if (values.feature && values.feature !== suggestedFeature) return
  suggestedFeature = name
  setFieldValue('feature', name)
}
function setSpecPath(path: string) {
  automaticPath = ''
  const segment = /^\.nax\/features\/([^/]+)\/spec\.md$/.exec(path.trim())?.[1]
  const feature = segment && FEATURE_RE.test(segment) && !segment.includes('..') ? segment : undefined
  if (feature || suggestedFeature) suggestFeature(feature ?? values.ticketRefs?.[0]?.toLowerCase() ?? '')
  setFieldValue('planFrom', path)
}
watch([() => values.repoId, () => values.ref], () => {
  if (values.planFrom) setSpecPath('')
  else if (suggestedFeature) suggestFeature(values.ticketRefs?.[0]?.toLowerCase() ?? '')
})
watch(() => values.ticketRefs?.[0], ticket => {
  if (!values.planFrom && (ticket || suggestedFeature)) suggestFeature(ticket?.toLowerCase() ?? '')
})

let specsTimer: ReturnType<typeof setTimeout> | undefined
watch(
  [() => values.command, () => values.repoId, () => values.ref],
  ([command, repoId, refName]) => {
    specs.reset()
    if (specsTimer) clearTimeout(specsTimer)
    if (command === 'PLAN' && repoId) {
      specsTimer = setTimeout(() => { void specs.load(repoId, refName ?? '') }, 500)
    }
  },
)
watch(
  [() => specs.files.value, () => values.feature],
  ([files, feature]) => {
    const trimmedFeature = (feature ?? '').trim()
    const featureSpec = `.nax/features/${trimmedFeature}/spec.md`
    if (automaticPath && values.planFrom === automaticPath && featureSpec !== automaticPath) setSpecPath('')
    if (!values.planFrom && trimmedFeature && files.some(file => file.path === featureSpec)) {
      automaticPath = featureSpec
      setFieldValue('planFrom', featureSpec)
    }
  },
)
onBeforeUnmount(() => { if (specsTimer) clearTimeout(specsTimer) })
function pickSpec(entry: { feature?: string | null }): void {
  suggestFeature(entry.feature ?? values.ticketRefs?.[0]?.toLowerCase() ?? '')
}

/**
 * US-007: a PLAN for a ticket that has no spec yet offers the new-thread page, which already fills
 * in the ticket's title and description. Only with `thread.create`; a chosen spec wins. With chat threads switched
 * off the API refuses a new one, so there is no link then. Somebody who cannot read threads cannot be told.
 */
const threads = useThreadsEnabled(slug)
const firstTicketRef = computed(() => values.ticketRefs?.[0] ?? '')
const wantsSpecLink = computed(() => {
  if (values.command !== 'PLAN' || !firstTicketRef.value || (values.planFrom ?? '').trim()) return false
  return permissions.value.has('thread.create')
})
const readsThreads = computed(() => permissions.value.has('thread.read'))
watch([wantsSpecLink, readsThreads], ([wants, reads]) => { if (wants && reads) void threads.ask() }, { immediate: true })
const writeSpecHref = computed(() => {
  if (!wantsSpecLink.value || (readsThreads.value && threads.enabled.value !== true)) return null
  return ticketThreadStartLink(slug, firstTicketRef.value)
})

/** Placement is one of: any fitting runner, runners with all of some labels, or one pinned runner (S1 spec §4). */
const advanced = ref(false)
const placementMode = ref<PlacementMode>('auto')
function setPlacementMode(mode: string): void {
  placementMode.value = mode as PlacementMode
  if (mode !== 'labels') setFieldValue('selectorLabels', [])
  if (mode !== 'pin') setFieldValue('pinnedRunnerId', '')
}

/**
 * US-011 (05-04): the ticket picker reports its uncommitted text. Submitting while it is non-empty
 * would silently drop the reference a person typed, so the submission is refused instead.
 */
const pendingTicketText = ref('')
const pendingTicketError = ref(false)
/** US-011 (05-05): a runner pinned earlier may have been disabled since it was picked. */
const runnerDisabledError = ref(false)
/** A schema issue with no field of its own (none today), shown beside the other refusals. */
const submitAlert = ref('')
watch(pendingTicketText, (text) => { if (!text.trim()) pendingTicketError.value = false })
watch([placementMode, () => values.pinnedRunnerId], () => { runnerDisabledError.value = false })
// The picker is hidden for REVIEW/FIX: uncommitted ticket text is gone with it.
watch(() => values.command, (command) => {
  if (command !== 'RUN' && command !== 'PLAN') {
    pendingTicketText.value = ''
    pendingTicketError.value = false
  }
})
/** The pinned runner as the runner list knows it now, or undefined when it is not listed. */
function pinnedRunnerNow(runnerId: string | undefined | null): FleetRunnerSummary | undefined {
  if (!runnerId) return undefined
  return options.runners.value.find(runner => runner.id === runnerId)
}

const selectedRepo = computed(() => options.repos.value.find(r => r.id === values.repoId) ?? null)
const profilesRecommended = computed(() => {
  const chosen = values.profiles ?? []
  const recommended = defaults.recommendedProfiles.value
  return recommended.length > 0 && chosen.length === recommended.length && chosen.every((name, index) => name === recommended[index])
})

// Native select options (4b D137). US-005: a repo name two repos share is labelled with its host.
const repoOptions = computed(() => repoChoices(options.repos.value))
const commandOptions = computed(() => [
  { value: 'RUN', label: t('fleet.dispatch.commandRun') },
  { value: 'PLAN', label: t('fleet.dispatch.commandPlan') },
  { value: 'REVIEW', label: t('fleet.dispatch.commandReview') },
  { value: 'FIX', label: t('fleet.dispatch.commandFix') },
] as const)
const bashOptions = computed(() => BASH_MODES.map(mode => ({ value: mode, label: t(`fleet.bash.mode.${mode}`) })))
function runnerOptionLabel(runner: FleetRunnerSummary): string {
  if (!runner.enabled) return `${runner.name} (${t('fleet.dispatch.runnerDisabled')})`
  return runner.online ? runner.name : `${runner.name} (${t('fleet.dispatch.runnerOffline')})`
}
const pinOptions = computed(() => options.runners.value.map(r => ({ value: r.id, label: runnerOptionLabel(r), disabled: !r.enabled })))
const result = ref<DispatchResponse | null>(null)
const resultCommand = ref('')
const activeJob = ref<FleetJobDto | null>(null)
/** #231: a 409 that is not an active-job conflict means a target ticket already has an open PR. */
const prConflict = ref<{ values: DispatchFormValues; tickets: string[] } | null>(null)
const heldRequests = useHeldRequests()
const dispatchHoldKey = `fleet.job.dispatch:${slug}`
/** The render-time fingerprint reads live form state, which can be incomplete; normalize before serializing. */
const liveValues = computed(() => liveDispatchValues(values as Partial<DispatchFormValues>))
const dispatchBody = computed(() => toDispatchBody(liveValues.value))
const dispatchFingerprints = computed(() => [
  requestFingerprint(dispatchBody.value),
  requestFingerprint(toDispatchBody(liveValues.value, { acknowledgeOpenPr: true })),
])
const dispatchHeld = computed(() => dispatchFingerprints.value.some(fingerprint => heldRequests.isHeld(dispatchHoldKey, fingerprint)))
function isDispatchBodyHeld(body: ReturnType<typeof toDispatchBody>, formValues: DispatchFormValues): boolean {
  const fingerprint = requestFingerprint(body)
  const acknowledgedFingerprint = requestFingerprint(toDispatchBody(formValues, { acknowledgeOpenPr: true }))
  return heldRequests.isHeld(dispatchHoldKey, fingerprint) || heldRequests.isHeld(dispatchHoldKey, acknowledgedFingerprint)
}
const unverifiedConflict = ref<{ values: DispatchFormValues; revision: number; error: unknown } | null>(null)
const lastSubmittedCommand = computed(() => commandOptions.value.find(option => option.value === resultCommand.value)?.label ?? resultCommand.value)

let formRevision = 0
const sending = ref(false)
/** US-011 (05-07): a submission's snapshot is being validated; the form is busy until it answers. */
const validating = ref(false)
const busy = computed(() => validating.value || sending.value)
async function lookupDispatchConflict(formValues: DispatchFormValues, revision: number, error: unknown): Promise<void> {
  try {
    const active = await jobsApi.findActiveJob(formValues.repoId, dispatchFeatureOf(formValues))
    if (revision !== formRevision || !canDispatch.value) {
      toast.error(extractApiError(error))
      return
    }
    unverifiedConflict.value = null
    if (active) activeJob.value = active
    else if (formValues.command === 'RUN' && (formValues.ticketRefs?.length ?? 0) > 0) {
      prConflict.value = { values: formValues, tickets: [...formValues.ticketRefs] }
      return
    }
    toast.error(extractApiError(error))
  }
  catch {
    if (revision !== formRevision || !canDispatch.value) {
      toast.error(extractApiError(error))
      return
    }
    unverifiedConflict.value = { values: formValues, revision, error }
  }
}

async function retryConflictLookup(): Promise<void> {
  const pending = unverifiedConflict.value
  if (!pending || sending.value || !canDispatch.value) return
  unverifiedConflict.value = null
  await lookupDispatchConflict(pending.values, pending.revision, pending.error)
}

async function submitDispatch(formValues: DispatchFormValues, opts: { acknowledgeOpenPr?: boolean } = {}): Promise<void> {
  const body = toDispatchBody(formValues, opts)
  if (sending.value || !canDispatch.value || isDispatchBodyHeld(body, formValues)) return
  sending.value = true
  const revision = formRevision
  activeJob.value = null
  prConflict.value = null
  unverifiedConflict.value = null
  try {
    const response = await jobsApi.dispatch(body)
    result.value = response
    resultCommand.value = formValues.command
    if (pendingApproval(response, 'fleet.job.dispatch')) {
      heldRequests.hold(dispatchHoldKey, { requestId: response.id, fingerprint: requestFingerprint(body) })
    }
  }
  catch (err: unknown) {
    if (err instanceof ApiError && err.code === 409) {
      await lookupDispatchConflict(formValues, revision, err)
      return
    }
    toast.error(extractApiError(err))
  }
  finally {
    sending.value = false
  }
}

const canSchedule = computed(() => values.command === 'RUN' && permissions.value.has('fleet.schedule.create'))
const scheduleOpen = ref(false)
const scheduleSeed = computed<ScheduleSeed>(() => ({
  repoId: values.repoId ?? '', feature: values.feature ?? '', ref: values.ref ?? '',
  profiles: values.profiles ?? [], maxCostUsd: String(values.maxCostUsd ?? ''),
  placement: placementMode.value, selectorLabels: values.selectorLabels ?? [], pinnedRunnerId: values.pinnedRunnerId ?? '',
  bashMode: values.bashMode === 'gated' || values.bashMode === 'escalate' ? values.bashMode : 'raw',
  approvalTimeoutMinutes: values.approvalTimeoutMinutes ?? '',
}))
watch([values, placementMode, canDispatch], () => {
  formRevision++
  prConflict.value = null
  activeJob.value = null
  unverifiedConflict.value = null
}, { flush: 'sync' })
const placementSummary = computed(() => {
  if (placementMode.value === 'pin') return pinOptions.value.find(option => option.value === values.pinnedRunnerId)?.label ?? t('fleet.dispatch.placementPin')
  if (placementMode.value === 'labels') return values.selectorLabels?.join(', ') || t('fleet.dispatch.placementLabels')
  return t('fleet.dispatch.placementAuto')
})
/**
 * US-011 (05-07): one explicit submit validates one immutable snapshot of the form taken here,
 * before the first await, and dispatches that same snapshot — never the live reactive values a
 * validation awaiting elsewhere could have seen. A refused submission therefore needs a second
 * explicit submit after the correction.
 */
async function onSubmit(event: Event): Promise<void> {
  event.preventDefault()
  if (busy.value) return
  const snapshot = dispatchSnapshot(values as Partial<DispatchFormValues>)
  const placement = placementMode.value
  const pendingText = pendingTicketText.value.trim()
  pendingTicketError.value = false
  runnerDisabledError.value = false
  submitAlert.value = ''
  validating.value = true
  let parsed: Awaited<ReturnType<typeof dispatchSchema.parse>>
  try {
    parsed = await dispatchSchema.parse(snapshot)
  }
  finally {
    validating.value = false
  }
  if (parsed.errors.length > 0) {
    await showSnapshotErrors(parsed.errors)
    return
  }
  const formValues = parsed.value as DispatchFormValues
  if (placement === 'pin' && !formValues.pinnedRunnerId) {
    advanced.value = true
    setFieldError('pinnedRunnerId', t('fleet.schedules.validation.pinRequired'))
    return
  }
  if (placement === 'labels' && formValues.selectorLabels.length === 0) {
    advanced.value = true
    setFieldError('selectorLabels', t('fleet.schedules.validation.labelsRequired'))
    return
  }
  // US-011 (05-05): rechecked on submit — the runner may have been disabled after it was picked.
  if (placement === 'pin' && pinnedRunnerNow(formValues.pinnedRunnerId)?.enabled === false) {
    runnerDisabledError.value = true
    return
  }
  // US-011 (05-04): the typed, uncommitted ticket ref would be silently dropped by this request.
  if (pendingText) {
    pendingTicketError.value = true
    return
  }
  return submitDispatch(formValues)
}

/**
 * US-003 (AC-10): the snapshot's issues go on the form's own error bag (a form-level issue goes
 * to the alert row), the advanced section they belong to opens, and focus lands on the first
 * invalid control once that has rendered.
 */
async function showSnapshotErrors(issues: ReadonlyArray<{ path?: string; errors: string[] }>): Promise<void> {
  for (const issue of issues) {
    const message = issue.errors[0] ?? ''
    // A zod issue path is the field name it was added under (`buildDispatchSchema` names every one).
    if (issue.path) setFieldError(issue.path as DispatchIssuePath, message)
    else if (!submitAlert.value) submitAlert.value = message
  }
  if (issues.some(issue => issue.path === 'profiles' || issue.path === 'selectorLabels' || issue.path === 'pinnedRunnerId')) {
    advanced.value = true
  }
  await nextTick()
  focusFirstInvalid(formRef.value)
}

async function confirmPrConflict(): Promise<void> {
  const pending = prConflict.value
  if (!pending || busy.value) return
  await submitDispatch(pending.values, { acknowledgeOpenPr: true })
}
</script>

<template>
  <div class="max-w-3xl space-y-5 xl:max-w-6xl">
    <PageHeader :title="t('fleet.dispatch.title')" :subtitle="t('fleet.dispatch.subtitle')" />

    <FleetBudgetBanner :slug="slug" :repo-name="options.repoName" />

    <LoadingState v-if="permissionsPending || loadingOptions" />
    <template v-else>
      <p v-if="!canDispatch" class="text-sm text-muted-foreground" data-testid="dispatch-no-permission">{{ t('fleet.dispatch.noPermission') }}</p>
      <ErrorState v-else-if="loadFailed" @retry="loadOptions()" />
      <p v-else-if="options.repos.value.length === 0" class="text-sm text-muted-foreground" data-testid="dispatch-no-repos">
        {{ t('fleet.dispatch.noRepos') }}
        <NuxtLink :to="`/${slug}/repos`" class="text-link underline-offset-4 hover:underline" data-testid="dispatch-no-repos-link">{{ t('fleet.dispatch.addRepoLink') }}</NuxtLink>
      </p>

      <form ref="formRef" v-else class="grid items-start gap-4 xl:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)]" data-testid="dispatch-form" @submit="onSubmit">
        <p v-if="prefilled" class="xl:col-span-2 rounded-md border border-primary/40 bg-primary/5 p-3 text-sm" data-testid="dispatch-prefilled">{{ prefilled === 'review' ? t('fleet.dispatch.prefilledReview') : prefilled === 'ticket' ? t('fleet.dispatch.prefilledTicket') : t('fleet.dispatch.prefilled') }}</p>
        <section class="min-w-0 space-y-4 rounded-xl border bg-card p-4 sm:p-5">
          <FormField v-slot="{ componentField }" name="command">
            <FormItem>
              <FormLabel class="sm:sr-only" for="dispatch-command">{{ t('fleet.dispatch.command') }}</FormLabel>
              <div role="group" :aria-label="t('fleet.dispatch.command')" class="hidden gap-1 rounded-lg bg-muted p-1 sm:grid sm:grid-cols-4">
                <button
                  v-for="item in commandOptions" :key="item.value" type="button"
                  :data-testid="'dispatch-action-' + item.value" :aria-pressed="values.command === item.value"
                  class="min-h-10 rounded-md px-2 py-2 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  :class="values.command === item.value ? 'bg-card text-link shadow-sm' : 'hover:bg-card/70'"
                  @click="setFieldValue('command', item.value)"
                >{{ item.label }}</button>
              </div>
              <div class="sm:hidden">
                <FormControl>
                  <FleetNativeSelect v-bind="componentField" :options="commandOptions" id="dispatch-command" :aria-invalid="!!errors.command" aria-describedby="dispatch-command-error" testid="dispatch-command" />
                </FormControl>
              </div>
              <p v-if="values.command" class="text-sm text-muted-foreground" aria-live="polite">{{ t(`fleet.dispatch.intent.${values.command}`) }}</p>
              <FormMessage id="dispatch-command-error" />
            </FormItem>
          </FormField>
          <div class="grid gap-4 sm:grid-cols-2">
            <FormField v-slot="{ componentField }" name="repoId">
              <FormItem>
                <FormLabel for="dispatch-repo">{{ t('fleet.dispatch.repo') }}</FormLabel>
                <FormControl>
                  <FleetNativeSelect v-bind="componentField" :options="repoOptions" :placeholder="t('fleet.dispatch.repoPlaceholder')" id="dispatch-repo" :aria-invalid="!!errors.repoId" aria-describedby="dispatch-repo-error dispatch-repo-hint" testid="dispatch-repo" />
                </FormControl>
                <p id="dispatch-repo-hint" v-if="options.moreRepos.value" class="text-xs text-muted-foreground">{{ t('fleet.dispatch.moreRepos') }}</p>
                <FormMessage id="dispatch-repo-error" />
              </FormItem>
            </FormField>

            <template v-if="values.command === 'RUN' || values.command === 'PLAN'">
              <FormField v-slot="{ componentField }" name="ref">
                <FormItem>
                  <FormLabel for="dispatch-ref">{{ t('fleet.dispatch.ref') }}</FormLabel>
                  <FormControl>
                    <Input v-bind="componentField" :placeholder="selectedRepo?.defaultBranch ?? ''" id="dispatch-ref" :aria-invalid="!!errors.ref" aria-describedby="dispatch-ref-error dispatch-ref-hint" data-testid="dispatch-ref" />
                  </FormControl>
                  <p id="dispatch-ref-hint" class="text-xs text-muted-foreground">{{ t('fleet.dispatch.refHint') }}</p>
                  <FormMessage id="dispatch-ref-error" />
                </FormItem>
              </FormField>
            </template>
            <FormField v-if="values.command === 'REVIEW' || values.command === 'FIX'" v-slot="{ componentField }" name="prNumber">
              <FormItem>
                <FormLabel for="dispatch-pr-number">{{ t('fleet.dispatch.prNumber') }}</FormLabel>
                <FormControl>
                  <Input v-bind="componentField" inputmode="numeric" id="dispatch-pr-number" :aria-invalid="!!errors.prNumber" aria-describedby="dispatch-pr-number-error dispatch-pr-number-hint" data-testid="dispatch-pr-number" />
                </FormControl>
                <p id="dispatch-pr-number-hint" class="text-xs text-muted-foreground">{{ t('fleet.dispatch.prNumberHint') }}</p>
                <FormMessage id="dispatch-pr-number-error" />
              </FormItem>
            </FormField>
          </div>

          <template v-if="values.command === 'PLAN'">
            <FormField v-if="values.command === 'PLAN'" name="planFrom">
              <FormItem>
                <FormLabel for="dispatch-plan-from">{{ t('fleet.dispatch.planFrom') }}</FormLabel>
                <FormControl>
                  <DispatchSpecPicker
                    test-id="dispatch-plan-from"
                    id="dispatch-plan-from"
                    :invalid="!!errors.planFrom"
                    describedby="dispatch-plan-from-error dispatch-plan-from-hint"
                    :files="specs.files.value"
                    :status="specs.status.value"
                    :truncated="specs.truncated.value"
                    :feature="values.feature ?? ''"
                    :model-value="values.planFrom ?? ''"
                    @update:model-value="setSpecPath"
                    @pick="pickSpec"
                  />
                </FormControl>
                <p id="dispatch-plan-from-hint" class="text-xs text-muted-foreground">{{ t('fleet.dispatch.planFromHint') }}</p>
                <NuxtLink
                  v-if="writeSpecHref"
                  :to="writeSpecHref"
                  class="text-sm text-link underline underline-offset-4 hover:underline"
                  data-testid="dispatch-write-spec"
                >{{ t('fleet.dispatch.writeSpec', { ref: firstTicketRef }) }}</NuxtLink>
                <FormMessage id="dispatch-plan-from-error" />
              </FormItem>
            </FormField>
          </template>

          <template v-if="values.command === 'RUN' || values.command === 'PLAN'">
            <FormField v-slot="{ componentField }" name="feature">
              <FormItem>
                <FormLabel for="dispatch-feature">{{ t('fleet.dispatch.feature') }}</FormLabel>
                <FormControl>
                  <Input v-bind="componentField" id="dispatch-feature" :aria-invalid="!!errors.feature" aria-describedby="dispatch-feature-error" data-testid="dispatch-feature" />
                </FormControl>
                <p class="text-xs text-muted-foreground">{{ t('fleet.dispatch.featureHint') }}</p>
                <FormMessage id="dispatch-feature-error" />
              </FormItem>
            </FormField>
          </template>

          <template v-if="values.command === 'RUN' || values.command === 'PLAN'">
            <FormField name="ticketRefs">
              <FormItem>
                <FormLabel>{{ t('fleet.dispatch.tickets') }}</FormLabel>
                <FleetTicketPicker
                  :slug="slug"
                  :model-value="values.ticketRefs ?? []"
                  test-id="dispatch-tickets"
                  @update:model-value="setFieldValue('ticketRefs', $event)"
                  @update:pending="pendingTicketText = $event"
                />
                <p class="text-xs text-muted-foreground">{{ t('fleet.dispatch.ticketsHint') }}</p>
                <FormMessage />
              </FormItem>
            </FormField>
          </template>

        </section>
        <div class="min-w-0 space-y-4">
          <section class="min-w-0 space-y-4 rounded-xl border bg-card p-4 sm:p-5">
            <h2 class="font-semibold">{{ t('fleet.dispatch.execution') }}</h2>
            <div class="grid gap-4" :class="{ 'sm:grid-cols-2 xl:grid-cols-1': values.command === 'RUN' }">
              <FormField v-slot="{ componentField }" name="maxCostUsd">
                <FormItem>
                  <FormLabel for="dispatch-max-cost">{{ t('fleet.dispatch.maxCost') }}</FormLabel>
                  <FormControl>
                    <Input v-bind="componentField" type="number" min="0.0001" step="0.0001" id="dispatch-max-cost" :aria-invalid="!!errors.maxCostUsd" aria-describedby="dispatch-max-cost-error dispatch-max-cost-hint" data-testid="dispatch-max-cost" />
                  </FormControl>
                  <p id="dispatch-max-cost-hint" class="text-xs text-muted-foreground">{{ t('fleet.dispatch.maxCostHint') }}</p>
                  <FormMessage id="dispatch-max-cost-error" />
                </FormItem>
              </FormField>

              <template v-if="values.command === 'RUN'">
                <FormField v-slot="{ componentField }" name="bashMode">
                  <FormItem>
                    <FormLabel for="dispatch-bash-mode">{{ t('fleet.bash.modeLabel') }}</FormLabel>
                    <FormControl>
                      <FleetNativeSelect v-bind="componentField" :options="bashOptions" id="dispatch-bash-mode" :aria-invalid="!!errors.bashMode" aria-describedby="dispatch-bash-mode-error dispatch-bash-mode-hint" testid="dispatch-bash-mode" />
                    </FormControl>
                    <p id="dispatch-bash-mode-hint" class="text-xs text-muted-foreground">{{ t(values.bashMode === 'raw' ? 'fleet.dispatch.approvalsOff' : 'fleet.bash.modeHint') }}</p>
                    <FormMessage id="dispatch-bash-mode-error" />
                  </FormItem>
                </FormField>
                <FormField v-if="values.bashMode !== 'raw'" v-slot="{ componentField }" name="approvalTimeoutMinutes">
                  <FormItem>
                    <FormLabel for="dispatch-approval-timeout">{{ t('fleet.bash.timeout') }}</FormLabel>
                    <FormControl>
                      <Input v-bind="componentField" inputmode="decimal" id="dispatch-approval-timeout" :aria-invalid="!!errors.approvalTimeoutMinutes" aria-describedby="dispatch-approval-timeout-error dispatch-approval-timeout-hint" data-testid="dispatch-approval-timeout" />
                    </FormControl>
                    <p id="dispatch-approval-timeout-hint" class="text-xs text-muted-foreground">{{ t('fleet.bash.timeoutHint') }}</p>
                    <FormMessage id="dispatch-approval-timeout-error" />
                  </FormItem>
                </FormField>
              </template>

            </div>
            <div class="border-t pt-3">
              <button type="button" class="grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 rounded-md py-1 text-left text-sm focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="dispatch-advanced" aria-controls="dispatch-settings" :aria-expanded="advanced" @click="advanced = !advanced">
                <span class="font-medium">{{ t('fleet.dispatch.advanced') }}</span>
                <span class="col-start-1 min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {{ values.profiles?.join(' → ') || t('fleet.dispatch.defaultProfiles') }} · {{ placementSummary }}
                </span>
                <span class="col-start-2 row-start-1 row-span-2 self-center text-lg" aria-hidden="true">{{ advanced ? '−' : '+' }}</span>
              </button>
            </div>
            <div id="dispatch-settings" :hidden="!advanced" class="space-y-4">
              <WorkProfiles
                :model-value="values.profiles ?? []"
                :suggestions="options.profileOptions.value"
                :descriptions="options.profileDescriptions.value"
                :recommended="profilesRecommended"
                @update:model-value="setFieldValue('profiles', $event)"
              />
              <fieldset class="space-y-3">
                <legend class="text-sm font-medium">{{ t('fleet.dispatch.placement') }}</legend>
                <div class="flex flex-wrap gap-4">
                  <label v-for="mode in (['auto', 'labels', 'pin'] as const)" :key="mode" class="flex items-center gap-2 text-sm">
                    <input type="radio" name="dispatch-placement" :value="mode" :checked="placementMode === mode" :data-testid="`placement-${mode}`" class="h-4 w-4 accent-primary" @change="setPlacementMode(mode)">
                    {{ t(mode === 'auto' ? 'fleet.dispatch.placementAuto' : mode === 'labels' ? 'fleet.dispatch.placementLabels' : 'fleet.dispatch.placementPin') }}
                  </label>
                </div>

                <FormField v-if="placementMode === 'labels'" name="selectorLabels">
                  <FormItem>
                    <FleetTokenListInput
                      :model-value="values.selectorLabels ?? []"
                      :suggestions="options.labelOptions.value"
                      :placeholder="t('fleet.dispatch.labelPlaceholder')"
                      test-id="dispatch-labels"
                      @update:model-value="setFieldValue('selectorLabels', $event)"
                    />
                    <FormMessage />
                  </FormItem>
                </FormField>

                <FormField v-if="placementMode === 'pin'" v-slot="{ componentField }" name="pinnedRunnerId">
                  <FormItem>
                    <FormControl>
                      <FleetNativeSelect v-bind="componentField" :aria-label="t('fleet.dispatch.placementPin')" :options="pinOptions" :placeholder="t('fleet.dispatch.pinPlaceholder')" testid="dispatch-pin" />
                    </FormControl>
                    <p v-if="options.moreRunners.value" class="text-xs text-muted-foreground">{{ t('fleet.dispatch.moreRunners') }}</p>
                    <FormMessage />
                  </FormItem>
                </FormField>
              </fieldset>

            </div>
          </section>
          <div v-if="pendingTicketError || runnerDisabledError || submitAlert" class="rounded-md border border-destructive/50 bg-destructive/5 p-3 text-sm" role="alert" data-testid="dispatch-refusals">
            <p v-if="pendingTicketError" data-testid="dispatch-pending-ticket">{{ t('fleet.dispatch.pendingTicketText') }}</p>
            <p v-if="runnerDisabledError" data-testid="dispatch-runner-disabled">{{ t('fleet.dispatch.runnerDisabledError') }}</p>
            <p v-if="submitAlert" data-testid="dispatch-submit-alert">{{ submitAlert }}</p>
          </div>
          <div class="flex flex-wrap items-center justify-end gap-2">
            <template v-if="canSchedule">
              <p v-if="values.ticketRefs?.length" class="text-xs text-muted-foreground">{{ t('fleet.dispatch.scheduleTickets') }}</p>
              <Button v-else type="button" variant="outline" :disabled="busy" data-testid="dispatch-schedule" @click="scheduleOpen = true">
                {{ t('fleet.dispatch.schedule') }}
              </Button>
            </template>
            <Button type="submit" :disabled="busy || dispatchHeld" data-testid="dispatch-submit">
              {{ busy ? t('fleet.dispatch.submitting') : t(`fleet.dispatch.start.${values.command}`) }}
            </Button>
          </div>
        </div>
      </form>
      <FleetScheduleEditDialog
        v-if="scheduleOpen && canDispatch && canSchedule && !values.ticketRefs?.length"
        v-model:open="scheduleOpen" :slug="slug" :schedule="null" :seed="scheduleSeed"
        :can-preview="permissions.has('fleet.schedule.read')"
        :repo-options="repoOptions" :runner-options="pinOptions"
        :profile-suggestions="options.profileOptions.value" :profile-descriptions="options.profileDescriptions.value"
        :label-suggestions="options.labelOptions.value"
        @saved="permissions.has('fleet.schedule.read') && navigateTo('/' + slug + '/fleet/schedules')"
      />
    </template>

    <div v-if="activeJob" class="rounded-md border border-border p-4 text-sm" data-testid="dispatch-conflict">
      {{ t('fleet.dispatch.conflict') }}
      <NuxtLink :to="`/${slug}/fleet/jobs/${activeJob.id}`" class="font-medium text-link underline-offset-4 hover:underline" data-testid="dispatch-conflict-link">
        {{ t('fleet.dispatch.conflictLink') }}
      </NuxtLink>
    </div>

    <div v-if="prConflict" class="rounded-md border border-destructive/50 bg-destructive/5 p-4 text-sm" data-testid="dispatch-pr-conflict">
      <p>{{ t('fleet.dispatch.prConflict', { tickets: prConflict.tickets.join(', ') }) }}</p>
      <div class="mt-3 flex gap-2">
        <Button type="button" variant="outline" @click="prConflict = null">{{ t('common.cancel') }}</Button>
        <Button type="button" variant="destructive" :disabled="busy" data-testid="dispatch-pr-conflict-confirm" @click="confirmPrConflict">
          {{ t('fleet.dispatch.prConflictConfirm') }}
        </Button>
      </div>
    </div>

    <div v-if="unverifiedConflict" class="rounded-md border border-border p-4 text-sm" data-testid="dispatch-conflict-unverified">
      <p>{{ t('fleet.dispatch.conflictUnverified') }}</p>
      <Button type="button" variant="outline" :disabled="busy" data-testid="dispatch-conflict-retry" @click="retryConflictLookup">{{ t('common.retry') }}</Button>
    </div>

    <section v-if="result" class="space-y-2 rounded-md border border-border p-4" data-testid="dispatch-last-submitted">
      <h2 class="text-sm font-medium">{{ t('fleet.dispatch.lastSubmitted', { command: lastSubmittedCommand }) }}</h2>
      <NuxtLink v-if="'permissionKey' in result" :to="inboxHref(slug, result.id)" class="text-link underline">{{ t('fleet.dispatch.pendingApproval', { id: result.id }) }}</NuxtLink>
      <FleetPlacementResult v-if="'job' in result" :slug="slug" :result="result" :runner-name="options.runnerName" />
    </section>
  </div>
</template>
