<script setup lang="ts">
import { withThreadSuggestions, suggestedTitle } from '~/lib/thread-suggestions'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { useThreadStartDraft } from '~/composables/useThreadStartDraft'
import { useThreadOpening } from '~/composables/useThreadOpening'
import { pendingApproval } from '~/lib/approval-requests'
import { extractApiError } from '~/composables/useApi'
import { backendSelectionAvailable, eligibleAgents, isAgentChoiceKey } from '~/lib/thread-create'
import type { AgentChoiceKey } from '~/lib/thread-create'
import { buildWorkspaceThreadCreateSchema, toCreateWorkspaceThreadBody } from '~/lib/workspace-thread-create'
import type { WorkspaceThreadCreateFormValues } from '~/lib/workspace-thread-create'
import AgentReadinessNotice from '~/components/fleet/threads/AgentReadinessNotice.vue'
import ThreadStartFields from './ThreadStartFields.vue'
import { useAgentRecheck } from '~/composables/useAgentRecheck'

const emit = defineEmits<{ busy: [value: boolean] }>()
const props = defineProps<{ projectOptions?: HomeProjectOption[] }>()

/**
 * The personal (workspace) thread create form (fleet S5b 1d, 1d2-D11). It is not project-scoped: a
 * WORKSPACE thread runs with no checkout, and its home project is bookkeeping the API resolves when
 * none is picked (`Automatic`). Models come from the runner summaries of the picked home project —
 * or of the resolved home when Automatic is selected, since the summaries are the same for
 * every project — and only from online, enabled runners advertising `workspaceThreads`.
 */
interface HomeProjectOption { slug: string; name: string }

const { t } = useI18n()
const { $api } = useApi()
const toast = useAppToast()
/**
 * Created during setup, not inside `loadRunners`: the runner read runs after `GET /projects` has
 * settled, and a composable built there would call `useApi()` — and through it `useI18n()` — with no
 * component instance left, which throws and leaves the form with no model to pick. `load(slug)` is
 * the per-project part and takes the slug the selection resolves to (1d2-D11, 1d2-D12).
 */
const runnerSummaries = useProjectRunnerSummaries()

const projects = ref<HomeProjectOption[]>([])
const automaticHome = ref<HomeProjectOption | null>(null)
const resolvingHome = ref(true)
const hostError = ref('')
const host = computed(() => values.homeProject
  ? projects.value.find(project => project.slug === values.homeProject)
  : automaticHome.value)
const loadFailed = ref(false)
const submitError = ref('')

const draft = useThreadStartDraft()
const firstMessageImageIds = ref(draft.images.value.map(image => image.id))
const firstMessageImageBusy = ref(false)
function proposeTitle(message: string) {
  return suggestedTitle(message, t('fleet.threads.start.defaultTitle')) ||
    (firstMessageImageIds.value.length ? t('fleet.threads.start.imageTitle') : '')
}
const { handleSubmit, isSubmitting, values, setFieldValue } = useForm({
  validationSchema: withThreadSuggestions(toTypedSchema(buildWorkspaceThreadCreateSchema(t)), proposeTitle),
  // R3-23: `firstMessage` is the optional message the thread gets after it is created.
  // US-003 (thread-responsive-layout): an untouched form starts with a $10 cap; a restored draft's own value wins.
  initialValues: { homeProject: '', title: '', maxCostUsd: 10, agent: 'native', model: '', effort: '', firstMessage: '', ...draft.initial },
  keepValuesOnUnmount: true,
})

/** Automatic first (it sends no `homeProject`), then the caller's projects. */
const homeProjectOptions = computed(() => [
  { value: '', label: t('fleet.threads.workspace.homeAutomatic') },
  ...projects.value.map(project => ({ value: project.slug, label: project.name })),
])

/** US-011: the agent select's options for a no-checkout thread (WORKSPACE-capable runners only). */
const runnerSlug = computed(() => host.value?.slug ?? '')
const loadedRunnerSlug = ref('')
const runnerError = ref('')
const runnersReady = computed(() => !!runnerSlug.value && loadedRunnerSlug.value === runnerSlug.value)
const agents = computed(() => runnersReady.value ? eligibleAgents(runnerSummaries.runners.value, 'WORKSPACE') : [])
/** The chosen agent's entry; the first available one stands in until the form has picked. */
const chosenAgent = computed(() => agents.value.find(choice => choice.agent === values.agent)
  ?? agents.value.find(choice => choice.available)
  ?? agents.value[0])
/**
 * Create needs a ready agent, not a model: a native backend always has one (readiness means a runner
 * offers a native model), while a ready ACP agent may advertise none and run on its own default.
 */
const canSubmit = computed(() => runnersReady.value && backendSelectionAvailable(chosenAgent.value, values.model, values.effort))
/**
 * US-009: every not-ready agent the form can offer, with the probe detail that explains it. One notice
 * each, under the picker, whichever agent is chosen.
 */
const readinessNotices = computed(() => agents.value.filter(choice => choice.probe !== undefined))
/** The global Re-check gate: it is the key `POST /fleet/runners/:id/reprobe` requires. */
const { permissions: globalPermissions } = useGlobalPermissions()
const canRecheck = computed(() => globalPermissions.value.has('fleet.runner.update'))
const canUploadImages = computed(() => globalPermissions.value.has('thread.workspace.image.upload'))
/**
 * Re-check the current host without clearing the chosen agent while the request is pending.
 */
const { recheck, rechecking } = useAgentRecheck(
  () => (loadedRunnerSlug.value === '' ? Promise.resolve() : runnerSummaries.load(loadedRunnerSlug.value)),
  agent => agents.value.find(choice => choice.agent === agent),
)

/** Keeps the form on a usable agent when the eligible runners change (one goes offline, say). */
const pickedAgent = draft.picked
watch(agents, (choices) => {
  if (pickedAgent.value || values.model || values.effort) return
  if (choices.some(choice => choice.agent === values.agent && choice.available)) return
  setFieldValue('agent', choices.find(choice => choice.available)?.agent ?? 'native')
}, { immediate: true })

function chooseAgent(agent: string): void {
  if (!isAgentChoiceKey(agent)) return
  pickedAgent.value = true
  setFieldValue('agent', agent)
  setFieldValue('model', '')
  setFieldValue('effort', '')
}

/** US-009: re-check the agent whose notice was clicked — never the one the form has chosen. */
function recheckAgent(agent: AgentChoiceKey): void {
  if (!isAgentChoiceKey(agent) || agent === 'native') return
  void recheck(agent)
}

let runnerLoadRequest = 0
/** Load the selected host's summaries; ignore both success and failure after selection changes. */
async function loadRunners(slug: string): Promise<void> {
  const request = ++runnerLoadRequest
  try {
    await runnerSummaries.load(slug)
    if (request === runnerLoadRequest && slug === runnerSlug.value) {
      loadedRunnerSlug.value = slug
      runnerError.value = ''
    }
  } catch (error: unknown) {
    if (request === runnerLoadRequest && slug === runnerSlug.value) runnerError.value = extractApiError(error)
  }
}

// Only a successful read can distinguish an empty fleet from an unresolved host.
watch(runnerSlug, (slug) => {
  loadedRunnerSlug.value = ''
  runnerError.value = ''
  if (slug) void loadRunners(slug)
}, { immediate: true })

onMounted(async () => {
  if (props.projectOptions) {
    watch(() => props.projectOptions, (list) => { projects.value = list ?? [] }, { immediate: true })
  } else {
    try {
      projects.value = await $api.get<HomeProjectOption[]>('/projects')
    } catch (error: unknown) {
      loadFailed.value = true
      submitError.value = extractApiError(error)
      return
    }
  }
  try {
    automaticHome.value = await $api.get<HomeProjectOption>('/threads/default-home')
  } catch (error: unknown) {
    hostError.value = extractApiError(error)
    settingsOpen.value = true
  } finally {
    resolvingHome.value = false
  }
})

const { open, retry, failed, retrying, destination } = useThreadOpening(undefined, draft.failed, draft.clear)
draft.track(values, failed, firstMessageImageBusy)
const settingsOpen = ref(false)
const create = handleSubmit(async (formValues: WorkspaceThreadCreateFormValues) => {
  submitError.value = ''
  try {
    const homeProject = host.value?.slug
    if (!homeProject) return
    const answer = await $api.post<unknown>('/threads', { ...toCreateWorkspaceThreadBody({ ...formValues, homeProject }) })
    // POST /threads is approval-gated too: a 202 answers an approval request, not a thread. There is
    // no thread to message or open yet, so say so and open the inbox at that request. The request
    // names this route's own key; `thread.create` is the key the project form is gated on, and a
    // summary carrying either is the same pending answer.
    if (pendingApproval(answer, 'thread.create') || pendingApproval(answer, 'thread.workspace.create')) {
      toast.success(t('fleet.threads.new.createApproval', { id: answer.id }))
      draft.clear()
      await navigateTo(`/approvals?id=${encodeURIComponent(answer.id)}`)
      return
    }
    const thread = answer as { id: string }
    await open(thread.id, formValues.firstMessage, canUploadImages.value ? firstMessageImageIds.value : [])
  } catch (error: unknown) {
    submitError.value = extractApiError(error)
  }
}, () => { settingsOpen.value = true })
const titleSuggestion = computed(() => proposeTitle(values.firstMessage ?? ''))
watch(() => !draft.completed.value && (isSubmitting.value || retrying.value || firstMessageImageBusy.value),
  value => emit('busy', value), { flush: 'sync' })

async function submit(event: Event) {
  event.preventDefault()
  if (failed.value || isSubmitting.value || firstMessageImageBusy.value || !canSubmit.value) return
  await create(event)
}
</script>

<template>
  <div class="min-w-0 space-y-3">
    <div v-if="loadFailed" class="space-y-3">
      <ErrorState />
      <p v-if="submitError" class="text-sm" role="alert">{{ submitError }}</p>
    </div>
    <div v-else-if="failed" class="space-y-3 rounded-xl border bg-card p-4">
      <p role="alert" class="text-sm">{{ failed.error }}</p>
      <p class="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{{ failed.message.text }}</p>
      <div class="flex flex-wrap items-center gap-3">
        <Button :disabled="retrying" data-testid="thread-retry-message" @click="retry">{{ t('fleet.threads.start.retryMessage') }}</Button>
        <NuxtLink class="text-sm text-link" :to="destination(failed.path)">{{ t('fleet.threads.start.open') }}</NuxtLink>
      </div>
    </div>
    <form v-else class="space-y-3" data-testid="workspace-thread-create-form" @submit="submit">
      <ThreadStartFields
        v-model:settings-open="settingsOpen"
        :values="values"
        :title-suggestion="titleSuggestion"
        :agents="runnersReady ? agents : null"
        :is-submitting="isSubmitting"
        :disabled="firstMessageImageBusy || !canSubmit"
        :has-images="firstMessageImageIds.length > 0"
        :upload-path="canUploadImages ? '/thread-images' : undefined"
        @agent="chooseAgent"
        @model="setFieldValue('model', $event)"
        @effort="setFieldValue('effort', $event)"
        @images="firstMessageImageIds = $event"
        @busy="firstMessageImageBusy = $event"
      >
        <template #notice>
          <div v-if="runnerError" class="flex items-center gap-2">
            <p role="alert" class="text-sm text-status-rejected">{{ runnerError }}</p>
            <Button type="button" variant="outline" data-testid="workspace-runner-retry" @click="loadRunners(runnerSlug)">
              {{ t('common.retry') }}
            </Button>
          </div>
          <p v-else-if="host" class="text-xs text-muted-foreground">{{ t('fleet.threads.start.host', { name: host.name }) }}</p>
          <p v-else-if="!resolvingHome" role="alert" class="text-sm text-status-rejected">{{ hostError || t('fleet.threads.start.noHost') }}</p>
        </template>
        <template #settings>
          <FormField v-slot="{ componentField }" name="homeProject">
            <FormItem>
              <FormLabel for="thread-new-home-project">{{ t('fleet.threads.workspace.homeProject') }}</FormLabel>
              <FormControl><FleetNativeSelect v-bind="componentField" :options="homeProjectOptions" id="thread-new-home-project" testid="thread-new-home-project" /></FormControl>
              <p v-if="values.homeProject === ''" class="text-sm text-muted-foreground">{{ t('fleet.threads.workspace.homeProjectAutoHint') }}</p>
              <FormMessage />
            </FormItem>
          </FormField>
          <AgentReadinessNotice
            v-for="notice in readinessNotices"
            :key="notice.agent"
            :choice="notice"
            :can-recheck="canRecheck"
            :rechecking="rechecking === notice.agent"
            :disabled="rechecking !== null"
            @recheck="recheckAgent(notice.agent)"
          />
        </template>
      </ThreadStartFields>
      <p v-if="submitError" class="text-sm" role="alert">{{ submitError }}</p>
    </form>
  </div>
</template>
