<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { extractApiError } from '~/composables/useApi'
import { repoChoices } from '~/lib/fleet-repo-choices'
import { inboxHref } from '~/lib/approval-requests'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'
import {
  buildMissionStartSchema, missionModels, suggestMissionName, toMissionStartBody,
  MISSION_MAX_PHASES, MISSION_PHASE_MINUTES,
} from '~/lib/mission-start'
import type { MissionStartValues } from '~/lib/mission-start'
import type { FleetRepo } from '~/lib/fleet-types'

/** The budget the form opens with (the mock's 10 USD); the API has no default: it is required. */
const DEFAULT_BUDGET_USD = 10
/** The plan picker's own value for "the file is not in the list" (DispatchSpecPicker's convention). */
const OTHER_PATH = '__other__'

/**
 * The start-mission form (missions-from-web US-006): a plan file in a GitHub repository of the
 * project. The rules of the values and their limits are `~/lib/mission-start`'s (US-005); the API
 * stays the authority, and its refusal reaches the person through `extractApiError`.
 *
 * The page hands the form the repository list it read: a viewer who cannot read the repositories
 * gets the page's own sentence instead of this form.
 */
const props = defineProps<{
  slug: string
  /** The project's GitHub repositories, already filtered by the page. */
  repos: FleetRepo[]
  threadPlan?: { threadId: string; version: number; title: string; feature: string; content: string; repoId: string; repoName: string }
}>()

const { t } = useI18n()
const toast = useAppToast()
const missions = useFleetMissions(props.slug)
const choices = computed(() => repoChoices(props.repos))

const { handleSubmit, values, errors, setFieldValue } = useForm({
  validationSchema: computed(() => toTypedSchema(buildMissionStartSchema(t, props.threadPlan !== undefined))),
  initialValues: {
    repoId: props.threadPlan?.repoId ?? '', planPath: '', name: props.threadPlan ? suggestMissionName(props.threadPlan.feature) : '', model: '', reviewModel: '',
    costCapUsd: DEFAULT_BUDGET_USD, maxPhases: MISSION_MAX_PHASES.default,
    minutesPerPhase: MISSION_PHASE_MINUTES.default, protectedPaths: '',
  },
})

// ── the plan files of the chosen repository ─────────────────────────────────
const plans = ref<string[]>([])
const plansRef = ref('')
const plansTruncated = ref(false)
const plansStatus = ref<'idle' | 'loading' | 'ready' | 'failed'>('idle')
const planQuery = ref('')
const otherChosen = ref(false)
/** The read of the repository now chosen; an older answer is dropped (US-006 AC-7). */
let plansRequest = 0

watch(() => values.repoId, (repoId) => {
  plans.value = []
  plansRef.value = ''
  plansTruncated.value = false
  planQuery.value = ''
  otherChosen.value = false
  const request = ++plansRequest
  if (!repoId) {
    plansStatus.value = 'idle'
    return
  }
  plansStatus.value = 'loading'
  void missions.planFiles(repoId).then(
    (answer) => {
      if (request !== plansRequest) return
      plans.value = answer.files ?? []
      plansRef.value = answer.ref ?? ''
      plansTruncated.value = answer.truncated === true
      plansStatus.value = 'ready'
    },
    () => {
      if (request !== plansRequest) return
      // A forge that does not answer is the API's 503: the form falls back to its path field.
      plansStatus.value = 'failed'
    },
  )
})

const hasPlanList = computed(() => plansStatus.value === 'ready' && plans.value.length > 0)
const planPath = computed(() => values.planPath ?? '')
const offered = computed(() => {
  const needle = planQuery.value.trim().toLowerCase()
  return plans.value.filter(path => path.toLowerCase().includes(needle))
})
const planChoices = computed(() => [
  ...offered.value.map(path => ({ value: path, label: path })),
  { value: OTHER_PATH, label: t('fleet.missions.start.planOther') },
])
/** The picker's value: a path it does not offer is the person's own ("another path"). */
const pickValue = computed(() => {
  if (otherChosen.value) return OTHER_PATH
  return planPath.value !== '' && !plans.value.includes(planPath.value) ? OTHER_PATH : planPath.value
})
function onPickPlan(value: string): void {
  if (value === OTHER_PATH) {
    otherChosen.value = true
    return
  }
  otherChosen.value = false
  planQuery.value = ''
  setFieldValue('planPath', value)
}
const plansMessage = computed(() => {
  if (plansStatus.value === 'failed') return t('fleet.missions.start.plansUnavailable')
  if (plansStatus.value !== 'ready') return ''
  if (plans.value.length === 0) return t('fleet.missions.start.plansNone')
  return t('fleet.missions.start.planHint', { ref: plansRef.value })
})

// ── the name ───────────────────────────────────────────────────────────────
/** The name the form last suggested; a name that differs from it is the person's own. */
const suggestedName = ref('')
let nameEdited = false
watch(() => values.planPath, (path) => {
  if (props.threadPlan || nameEdited) return
  suggestedName.value = suggestMissionName(path ?? '')
  setFieldValue('name', suggestedName.value)
})
watch(() => values.name, (name) => {
  if ((name ?? '') !== suggestedName.value) nameEdited = true
}, { flush: 'sync' })

// ── the model suggestions ───────────────────────────────────────────────────
const runners = useProjectRunnerSummaries()
onMounted(() => {
  // A runner list that cannot be read, which includes a viewer without fleet.runner.read, costs
  // the suggestions and nothing else: both fields take any text.
  void runners.load(props.slug).catch(() => undefined)
})
const modelSuggestions = computed(() => missionModels(runners.runners.value))

// ── what the person should know before starting ─────────────────────────────
const selectedRepo = computed(() => props.repos.find(repo => repo.id === values.repoId) ?? null)
/** A repository that never set `missionMerge` is one koda does not merge in. */
const kodaMerges = computed(() => selectedRepo.value?.missionMerge === true)

// ── starting the mission ────────────────────────────────────────────────────
const submitting = ref(false)
const refusal = ref('')
const pendingRequest = ref<ApprovalRequestSummary | null>(null)

const onSubmit = handleSubmit(async (formValues) => {
  // One click starts one mission: a second submit while a request runs sends nothing.
  if (submitting.value) return
  submitting.value = true
  refusal.value = ''
  pendingRequest.value = null
  try {
    const result = await missions.start(toMissionStartBody(formValues as MissionStartValues, props.threadPlan ? { threadId: props.threadPlan.threadId, version: props.threadPlan.version } : null))
    if (result.kind === 'pending') {
      pendingRequest.value = result.request
      return
    }
    await navigateTo(`/${props.slug}/missions/${result.value.id}`)
  }
  catch (err: unknown) {
    // A refusal keeps what was typed, so the person corrects one field and sends again.
    refusal.value = extractApiError(err)
    toast.error(refusal.value)
  }
  finally {
    submitting.value = false
  }
})
</script>

<template>
  <form class="max-w-2xl space-y-5" data-testid="mission-start-form" @submit="onSubmit">
    <p v-if="choices.length === 0" data-testid="mission-start-no-repos" class="text-sm text-muted-foreground">
      {{ t('fleet.missions.start.noRepos') }}
    </p>
    <template v-else>
      <div v-if="threadPlan" class="space-y-2 text-sm">
        <p>{{ threadPlan.repoName }} · {{ t('fleet.missions.start.version', { version: threadPlan.version }) }}</p>
        <details><summary>{{ t('fleet.missions.start.spec') }}</summary><pre class="whitespace-pre-wrap">{{ threadPlan.content }}</pre></details>
        <p>{{ t('fleet.missions.start.versionNote') }}</p><p>{{ t('fleet.missions.start.noThreadCode') }}</p>
      </div>
      <template v-else>
      <FormField v-slot="{ componentField }" name="repoId">
        <FormItem>
          <FormLabel for="mission-repo">{{ t('fleet.missions.start.repo') }}</FormLabel>
          <FormControl>
            <FleetNativeSelect
              v-bind="componentField"
              id="mission-repo"
              :options="choices"
              :placeholder="t('fleet.missions.start.repoPlaceholder')"
              :aria-invalid="!!errors.repoId"
              aria-describedby="mission-repo-error"
              testid="mission-repo"
            />
          </FormControl>
          <FormMessage id="mission-repo-error" />
        </FormItem>
      </FormField>

      <FormField v-slot="{ componentField }" name="planPath">
        <FormItem>
          <FormLabel for="mission-plan">{{ t('fleet.missions.start.plan') }}</FormLabel>
          <FormControl>
            <div class="space-y-2">
              <template v-if="hasPlanList">
                <input
                  :value="planQuery"
                  type="search"
                  class="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                  :placeholder="t('fleet.missions.start.planSearch')"
                  :aria-label="t('fleet.missions.start.planSearch')"
                  data-testid="mission-plan-search"
                  @input="planQuery = ($event.target as HTMLInputElement).value"
                >
                <FleetNativeSelect
                  id="mission-plan"
                  :options="planChoices"
                  :model-value="pickValue"
                  :placeholder="t('fleet.missions.start.planPlaceholder')"
                  :aria-invalid="!!errors.planPath"
                  aria-describedby="mission-plan-error mission-plan-hint"
                  testid="mission-plan"
                  @update:model-value="onPickPlan"
                />
                <Input
                  v-if="pickValue === OTHER_PATH"
                  v-bind="componentField"
                  id="mission-plan-other"
                  :aria-label="t('fleet.missions.start.planOther')"
                  :aria-invalid="!!errors.planPath"
                  aria-describedby="mission-plan-error"
                  data-testid="mission-plan-input"
                />
              </template>
              <Input
                v-else
                v-bind="componentField"
                id="mission-plan"
                :placeholder="t('fleet.missions.start.planPlaceholder')"
                :aria-invalid="!!errors.planPath"
                aria-describedby="mission-plan-error mission-plan-hint"
                data-testid="mission-plan-input"
              />
              <p v-if="plansMessage" id="mission-plan-hint" data-testid="mission-plan-hint" class="text-sm text-muted-foreground">
                {{ plansMessage }}
              </p>
              <p v-if="plansTruncated" data-testid="mission-plan-truncated" class="text-sm text-muted-foreground">
                {{ t('fleet.missions.start.plansTruncated') }}
              </p>
            </div>
          </FormControl>
          <FormMessage id="mission-plan-error" />
        </FormItem>
      </FormField>
      </template>

      <FormField v-slot="{ componentField }" name="name">
        <FormItem>
          <FormLabel for="mission-name">{{ t('fleet.missions.start.name') }}</FormLabel>
          <FormControl>
            <Input
              v-bind="componentField"
              id="mission-name"
              :aria-invalid="!!errors.name"
              aria-describedby="mission-name-error mission-name-hint"
              data-testid="mission-name"
            />
          </FormControl>
          <p id="mission-name-hint" class="text-sm text-muted-foreground">
            {{ t('fleet.missions.start.nameHint', { name: values.name || '…' }) }}
          </p>
          <FormMessage id="mission-name-error" />
        </FormItem>
      </FormField>

      <div class="grid gap-4 sm:grid-cols-2">
        <FormField v-slot="{ componentField }" name="model">
          <FormItem>
            <FormLabel for="mission-model">{{ t('fleet.missions.start.buildsWith') }}</FormLabel>
            <FormControl>
              <Input
                v-bind="componentField"
                id="mission-model"
                list="mission-models"
                :aria-invalid="!!errors.model"
                aria-describedby="mission-model-error"
                data-testid="mission-model"
              />
            </FormControl>
            <FormMessage id="mission-model-error" />
          </FormItem>
        </FormField>
        <FormField v-slot="{ componentField }" name="reviewModel">
          <FormItem>
            <FormLabel for="mission-review-model">{{ t('fleet.missions.start.reviewsWith') }}</FormLabel>
            <FormControl>
              <Input
                v-bind="componentField"
                id="mission-review-model"
                list="mission-models"
                :aria-invalid="!!errors.reviewModel"
                aria-describedby="mission-review-model-error mission-review-model-hint"
                data-testid="mission-review-model"
              />
            </FormControl>
            <p id="mission-review-model-hint" class="text-sm text-muted-foreground">{{ t('fleet.missions.start.reviewHint') }}</p>
            <FormMessage id="mission-review-model-error" />
          </FormItem>
        </FormField>
      </div>
      <datalist id="mission-models" data-testid="mission-model-suggestions">
        <option v-for="model in modelSuggestions" :key="model" :value="model" />
      </datalist>

      <FormField v-slot="{ componentField }" name="costCapUsd">
        <FormItem>
          <FormLabel for="mission-budget">{{ t('fleet.missions.start.budget') }}</FormLabel>
          <FormControl>
            <Input
              v-bind="componentField"
              id="mission-budget"
              type="number"
              min="0.0001"
              step="0.0001"
              :aria-invalid="!!errors.costCapUsd"
              aria-describedby="mission-budget-error"
              data-testid="mission-budget"
            />
          </FormControl>
          <FormMessage id="mission-budget-error" />
        </FormItem>
      </FormField>

      <details class="rounded-md border border-border p-3" data-testid="mission-start-more">
        <summary class="cursor-pointer text-sm font-medium">{{ t('fleet.missions.start.moreOptions') }}</summary>
        <div class="mt-3 space-y-4">
          <div class="grid gap-4 sm:grid-cols-2">
            <FormField v-slot="{ componentField }" name="maxPhases">
              <FormItem>
                <FormLabel for="mission-max-phases">{{ t('fleet.missions.start.maxPhases') }}</FormLabel>
                <FormControl>
                  <Input
                    v-bind="componentField"
                    id="mission-max-phases"
                    type="number"
                    :min="MISSION_MAX_PHASES.min"
                    :max="MISSION_MAX_PHASES.max"
                    :aria-invalid="!!errors.maxPhases"
                    aria-describedby="mission-max-phases-error"
                    data-testid="mission-max-phases"
                  />
                </FormControl>
                <FormMessage id="mission-max-phases-error" />
              </FormItem>
            </FormField>
            <FormField v-slot="{ componentField }" name="minutesPerPhase">
              <FormItem>
                <FormLabel for="mission-minutes">{{ t('fleet.missions.start.minutesPerPhase') }}</FormLabel>
                <FormControl>
                  <Input
                    v-bind="componentField"
                    id="mission-minutes"
                    type="number"
                    :min="MISSION_PHASE_MINUTES.min"
                    :max="MISSION_PHASE_MINUTES.max"
                    :aria-invalid="!!errors.minutesPerPhase"
                    aria-describedby="mission-minutes-error"
                    data-testid="mission-minutes"
                  />
                </FormControl>
                <FormMessage id="mission-minutes-error" />
              </FormItem>
            </FormField>
          </div>
          <FormField v-slot="{ componentField }" name="protectedPaths">
            <FormItem>
              <FormLabel for="mission-protected">{{ t('fleet.missions.start.protectedPaths') }}</FormLabel>
              <FormControl>
                <Textarea
                  v-bind="componentField"
                  id="mission-protected"
                  :placeholder="t('fleet.missions.start.protectedPlaceholder')"
                  :aria-invalid="!!errors.protectedPaths"
                  aria-describedby="mission-protected-error mission-protected-hint"
                  data-testid="mission-protected"
                />
              </FormControl>
              <p id="mission-protected-hint" class="text-sm text-muted-foreground">{{ t('fleet.missions.start.protectedHint') }}</p>
              <FormMessage id="mission-protected-error" />
            </FormItem>
          </FormField>
        </div>
      </details>

      <div class="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-sm text-muted-foreground" data-testid="mission-start-notes">
        <p>{{ t('fleet.missions.start.noteGates') }}</p>
        <p>{{ t('fleet.missions.start.noteSpend') }}</p>
        <p v-if="selectedRepo" data-testid="mission-start-merge-note">
          {{ kodaMerges ? t('fleet.missions.start.kodaMerges') : t('fleet.missions.start.personMerges') }}
        </p>
      </div>

      <div v-if="pendingRequest" class="space-y-1 rounded-md border border-border p-3 text-sm" data-testid="mission-start-pending">
        <p>{{ t('fleet.missions.start.pendingApproval') }}</p>
        <NuxtLink :to="inboxHref(slug, pendingRequest.id)" class="text-link underline underline-offset-4" data-testid="mission-start-approval-link">
          {{ t('fleet.missions.start.approvalLink') }}
        </NuxtLink>
      </div>
      <p v-if="refusal" role="alert" class="text-sm font-medium text-status-rejected" data-testid="mission-start-refusal">{{ refusal }}</p>

      <div class="flex flex-wrap items-center justify-end gap-2">
        <NuxtLink :to="`/${slug}/missions`" class="rounded-md border border-border px-3 py-2 text-sm font-medium hover:bg-muted">
          {{ t('common.cancel') }}
        </NuxtLink>
        <Button type="submit" :disabled="submitting" data-testid="mission-start-submit">
          {{ submitting ? t('fleet.missions.start.submitting') : t('fleet.missions.start.submit') }}
        </Button>
      </div>
    </template>
  </form>
</template>
