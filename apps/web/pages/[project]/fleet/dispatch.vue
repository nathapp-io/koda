<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '@vee-validate/zod'
import { ApiError, extractApiError } from '~/composables/useApi'
import { buildDispatchSchema, DISPATCH_DEFAULTS, dispatchFeatureOf, dispatchPrefillFromQuery, prefillNotice, toDispatchBody } from '~/lib/fleet-dispatch'
import type { DispatchFormValues } from '~/lib/fleet-dispatch'
import { BASH_MODES } from '~/lib/fleet-bash-mode'
import { repoChoices } from '~/lib/fleet-repo-choices'
import type { FleetJobDto, FleetRunnerSummary } from '~/lib/fleet-types'
import type { DispatchResponse } from '~/composables/useFleetJobs'
import { inboxHref } from '~/lib/approval-requests'
import FleetPlacementResult from '~/components/fleet/FleetPlacementResult.vue'
import FleetTokenListInput from '~/components/fleet/FleetTokenListInput.vue'
import FleetTicketPicker from '~/components/fleet/TicketPicker.vue'
import DispatchSpecPicker from '~/components/fleet/DispatchSpecPicker.vue'
import { useDispatchSpecs } from '~/composables/useDispatchSpecs'
import { useProjectDispatchDefaults } from '~/composables/useProjectDispatchDefaults'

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
/** P7: which prefill notice to show, if any. */
const prefilled = ref<'ticket' | 'plan' | 'review' | null>(null)
onMounted(async () => {
  try {
    await options.load()
  }
  catch (err: unknown) {
    loadFailed.value = true
    toast.error(extractApiError(err))
  }
  const prefill = dispatchPrefillFromQuery((route.query ?? {}) as Record<string, unknown>)
  let applied = false
  if (prefill.command !== undefined) { setFieldValue('command', prefill.command); applied = true }
  const repoPrefilled = prefill.repoId !== undefined && options.repos.value.some((r) => r.id === prefill.repoId)
  if (repoPrefilled) { setFieldValue('repoId', prefill.repoId); applied = true }
  if (!repoPrefilled && options.repos.value.length === 1) setFieldValue('repoId', options.repos.value[0].id)
  if (prefill.feature !== undefined) { setFieldValue('feature', prefill.feature); applied = true }
  if (prefill.prNumber !== undefined) { setFieldValue('prNumber', prefill.prNumber); applied = true }
  if (prefill.profiles !== undefined) { setFieldValue('profiles', prefill.profiles); applied = true }
  if (prefill.ref !== undefined) { setFieldValue('ref', prefill.ref); applied = true }
  if (prefill.ticketRefs !== undefined) { setFieldValue('ticketRefs', prefill.ticketRefs); applied = true }
  prefilled.value = applied ? prefillNotice(prefill) : null
  await defaults.load()
  if (prefill.profiles === undefined && (values.profiles?.length ?? 0) === 0 && defaults.recommendedProfiles.value.length > 0) {
    setFieldValue('profiles', [...defaults.recommendedProfiles.value])
  }
})

async function retry(): Promise<void> {
  try {
    await options.load()
    loadFailed.value = false
  }
  catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}

const { handleSubmit, isSubmitting, values, setFieldValue, errors } = useForm({
  validationSchema: toTypedSchema(buildDispatchSchema(t)),
  initialValues: { ...DISPATCH_DEFAULTS },
  keepValuesOnUnmount: true,
})

const specs = useDispatchSpecs(slug)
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
    if (!values.planFrom && trimmedFeature && files.some(file => file.path === featureSpec)) {
      setFieldValue('planFrom', featureSpec)
    }
  },
)
onBeforeUnmount(() => { if (specsTimer) clearTimeout(specsTimer) })
function pickSpec(entry: { feature?: string | null }): void {
  if (entry.feature && !(values.feature ?? '').trim()) setFieldValue('feature', entry.feature)
}

/** Placement is one of: any fitting runner, runners with all of some labels, or one pinned runner (S1 spec §4). */
type PlacementMode = 'auto' | 'labels' | 'pin'
const placementMode = ref<PlacementMode>('auto')
function setPlacementMode(mode: string): void {
  placementMode.value = mode as PlacementMode
  if (mode !== 'labels') setFieldValue('selectorLabels', [])
  if (mode !== 'pin') setFieldValue('pinnedRunnerId', '')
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
])
const bashOptions = computed(() => BASH_MODES.map(mode => ({ value: mode, label: t(`fleet.bash.mode.${mode}`) })))
function runnerOptionLabel(runner: FleetRunnerSummary): string {
  if (!runner.enabled) return `${runner.name} (${t('fleet.dispatch.runnerDisabled')})`
  return runner.online ? runner.name : `${runner.name} (${t('fleet.dispatch.runnerOffline')})`
}
const pinOptions = computed(() => options.runners.value.map(r => ({ value: r.id, label: runnerOptionLabel(r) })))
const result = ref<DispatchResponse | null>(null)
const activeJob = ref<FleetJobDto | null>(null)
/** #231: a 409 that is not an active-job conflict means a target ticket already has an open PR. */
const prConflict = ref<{ values: DispatchFormValues; tickets: string[] } | null>(null)

async function submitDispatch(formValues: DispatchFormValues, opts: { acknowledgeOpenPr?: boolean } = {}): Promise<void> {
  result.value = null
  activeJob.value = null
  prConflict.value = null
  try {
    result.value = await jobsApi.dispatch(toDispatchBody(formValues, opts))
  }
  catch (err: unknown) {
    // D121: a 409 means an active job already runs this (repo, feature); link to it.
    if (err instanceof ApiError && err.code === 409) {
      const active = await jobsApi.findActiveJob(formValues.repoId, dispatchFeatureOf(formValues)).catch(() => null)
      if (active) {
        activeJob.value = active
      }
      else if (formValues.command === 'RUN' && (formValues.ticketRefs?.length ?? 0) > 0) {
        // #231: the target ticket(s) already have an open VCS PR; confirm before adding a second.
        prConflict.value = { values: formValues, tickets: [...formValues.ticketRefs] }
        return
      }
      toast.error(extractApiError(err))
      return
    }
    toast.error(extractApiError(err))
  }
}

const onSubmit = handleSubmit((formValues) => submitDispatch(formValues))

async function confirmPrConflict(): Promise<void> {
  const pending = prConflict.value
  if (!pending) return
  await submitDispatch(pending.values, { acknowledgeOpenPr: true })
}
</script>

<template>
  <div class="max-w-3xl space-y-6">
    <PageHeader :title="t('fleet.dispatch.title')" :subtitle="t('fleet.dispatch.subtitle')" />

    <FleetBudgetBanner :slug="slug" :repo-name="options.repoName" />

    <LoadingState v-if="permissionsPending" />
    <template v-else>
    <p v-if="!canDispatch" class="text-sm text-muted-foreground" data-testid="dispatch-no-permission">{{ t('fleet.dispatch.noPermission') }}</p>
    <ErrorState v-else-if="loadFailed" @retry="retry()" />
    <p v-else-if="options.repos.value.length === 0" class="text-sm text-muted-foreground" data-testid="dispatch-no-repos">
      {{ t('fleet.dispatch.noRepos') }}
      <NuxtLink :to="`/${slug}/repos`" class="text-link underline-offset-4 hover:underline" data-testid="dispatch-no-repos-link">{{ t('fleet.dispatch.addRepoLink') }}</NuxtLink>
    </p>

    <form v-else class="space-y-5" data-testid="dispatch-form" @submit="onSubmit">
      <p v-if="prefilled" class="rounded-md border border-primary/40 bg-primary/5 p-3 text-sm" data-testid="dispatch-prefilled">{{ prefilled === 'review' ? t('fleet.dispatch.prefilledReview') : prefilled === 'ticket' ? t('fleet.dispatch.prefilledTicket') : t('fleet.dispatch.prefilled') }}</p>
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

      <div class="grid gap-4 sm:grid-cols-2">
        <FormField v-slot="{ componentField }" name="command">
          <FormItem>
            <FormLabel for="dispatch-command">{{ t('fleet.dispatch.command') }}</FormLabel>
            <FormControl>
              <FleetNativeSelect v-bind="componentField" :options="commandOptions" id="dispatch-command" :aria-invalid="!!errors.command" aria-describedby="dispatch-command-error" testid="dispatch-command" />
            </FormControl>
            <FormMessage id="dispatch-command-error" />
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

      <template v-if="values.command === 'RUN' || values.command === 'PLAN'">
        <FormField v-slot="{ componentField }" name="feature">
          <FormItem>
            <FormLabel for="dispatch-feature">{{ t('fleet.dispatch.feature') }}</FormLabel>
            <FormControl>
              <Input v-bind="componentField" id="dispatch-feature" :aria-invalid="!!errors.feature" aria-describedby="dispatch-feature-error" data-testid="dispatch-feature" />
            </FormControl>
            <FormMessage id="dispatch-feature-error" />
          </FormItem>
        </FormField>
      </template>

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
                @update:model-value="setFieldValue('planFrom', $event)"
                @pick="pickSpec"
              />
            </FormControl>
            <p id="dispatch-plan-from-hint" class="text-xs text-muted-foreground">{{ t('fleet.dispatch.planFromHint') }}</p>
            <FormMessage id="dispatch-plan-from-error" />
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
            />
            <p class="text-xs text-muted-foreground">{{ t('fleet.dispatch.ticketsHint') }}</p>
            <FormMessage />
          </FormItem>
        </FormField>
      </template>

      <FormField name="profiles">
        <FormItem>
          <FormLabel>{{ t('fleet.dispatch.profiles') }}</FormLabel>
          <FleetTokenListInput
            :model-value="values.profiles ?? []"
            :suggestions="options.profileOptions.value"
            :descriptions="options.profileDescriptions.value"
            :placeholder="t('fleet.dispatch.profilePlaceholder')"
            test-id="dispatch-profiles"
            group-by-prefix
            collapsible
            @update:model-value="setFieldValue('profiles', $event)"
          />
          <p v-if="profilesRecommended" class="text-xs text-muted-foreground" data-testid="dispatch-profiles-recommended">{{ t('fleet.dispatch.profilesRecommended') }}</p>
          <p class="text-xs text-muted-foreground">{{ t('fleet.dispatch.profilesHint') }}</p>
          <FormMessage />
        </FormItem>
      </FormField>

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
            <p id="dispatch-bash-mode-hint" class="text-xs text-muted-foreground">{{ t('fleet.bash.modeHint') }}</p>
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

      <Button type="submit" :disabled="isSubmitting" data-testid="dispatch-submit">
        {{ isSubmitting ? t('fleet.dispatch.submitting') : t('fleet.dispatch.submit') }}
      </Button>
    </form>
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
        <Button type="button" variant="destructive" :disabled="isSubmitting" data-testid="dispatch-pr-conflict-confirm" @click="confirmPrConflict">
          {{ t('fleet.dispatch.prConflictConfirm') }}
        </Button>
      </div>
    </div>

    <NuxtLink v-if="result && 'permissionKey' in result" :to="inboxHref(slug, result.id)" class="text-link underline">{{ t('fleet.dispatch.pendingApproval', { id: result.id }) }}</NuxtLink>
    <FleetPlacementResult v-if="result && 'job' in result" :slug="slug" :result="result" :runner-name="options.runnerName" />
  </div>
</template>
