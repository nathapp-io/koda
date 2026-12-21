<script setup lang="ts">
import { withThreadSuggestions, isPlainSummary, suggestedTitle, suggestedFeature } from '~/lib/thread-suggestions'
import { useThreadStartDraft } from '~/composables/useThreadStartDraft'
import { useThreadOpening } from '~/composables/useThreadOpening'
import { pendingApproval } from '~/lib/approval-requests'
import { computed, onMounted, ref, watch } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { extractApiError } from '~/composables/useApi'
import type { ProjectSkillDto } from '~/composables/useProjectSkills'
import { buildThreadCreateSchema, backendSelectionAvailable, eligibleAgents, isAgentChoiceKey, threadModeChoices, toCreateThreadBody } from '~/lib/thread-create'
import type { AgentChoiceKey, ThreadCreateFormValues } from '~/lib/thread-create'
import type { ChatThreadKind } from '~/lib/thread-types'
import { repoChoices } from '~/lib/fleet-repo-choices'
import { apiPath } from '~/lib/api-path'
import AgentReadinessNotice from '~/components/fleet/threads/AgentReadinessNotice.vue'
import ThreadStartFields from './ThreadStartFields.vue'
import ThreadModeHints from '~/components/fleet/threads/ThreadModeHints.vue'
import { useAgentRecheck } from '~/composables/useAgentRecheck'
import { isLinkableTicket, normalizeTicketRef, ticketFeatureSlug } from '~/lib/fleet-ticket-links'
import { ticketFirstMessage, ticketThreadTitle } from '~/lib/ticket-thread-start'
import type { TicketForThread } from '~/lib/ticket-thread-start'

const emit = defineEmits<{ busy: [value: boolean] }>()
const props = defineProps<{ project?: string }>()

const route = useRoute()
const slug = props.project ?? route.params.project as string
const { t } = useI18n()
const { $api } = useApi()
const toast = useAppToast()
const options = useFleetDispatchOptions(slug)
const skillsApi = useProjectSkills()
// Permissions P1 US-007: the create form needs `thread.create` in this project. A pending or failed
// permissions fetch leaves the key absent, so the form stays closed.
const { permissions } = useProjectPermissions(slug)
const canCreate = computed(() => permissions.value.has('thread.create'))
const canUploadImages = computed(() => permissions.value.has('thread.image.upload'))
const draft = useThreadStartDraft(slug, route.query?.ticket)
const firstMessageImageIds = ref(draft.images.value.map(image => image.id))
const firstMessageImageBusy = ref(false)
const skills = ref<ProjectSkillDto[]>([])
const loadFailed = ref(false)
const submitError = ref('')
const skillsError = ref('')
/** A PROJECT thread offers PROJECT-capable runners only; a REPO thread any of them (S5b). */
const scopeKind = computed<ChatThreadKind>(() => (values.kind === 'PROJECT' ? 'PROJECT' : 'REPO'))
/**
 * US-011: the agent select's options, each with the models and efforts it offers. An agent no
 * eligible runner can start stays in the list but is disabled with its reason.
 */
const agents = computed(() => eligibleAgents(options.runners.value, scopeKind.value))
/** The chosen agent's entry; the first available one stands in until the form has picked. */
const chosenAgent = computed(() => agents.value.find(choice => choice.agent === values.agent)
  ?? agents.value.find(choice => choice.available)
  ?? agents.value[0])
/**
 * US-009: every not-ready agent the form can offer, with the probe detail that explains it. One
 * notice each, shown under the picker whichever agent is chosen — a native-chosen form still tells
 * the person that Codex timed out and can be re-checked.
 */
const readinessNotices = computed(() => agents.value.filter(choice => choice.probe !== undefined))
/** The global Re-check gate: it is the key `POST /fleet/runners/:id/reprobe` requires. */
const { permissions: globalPermissions } = useGlobalPermissions()
const canRecheck = computed(() => globalPermissions.value.has('fleet.runner.update'))
/**
 * US-009: the Re-check reads the form's own agent list back, and `options.load` re-reads both fleet
 * lists in place (it never blanks them, so `watch(agents)` keeps the chosen agent where it is).
 */
const { recheck, rechecking } = useAgentRecheck(
  options.load,
  agent => agents.value.find(choice => choice.agent === agent),
)
/**
 * Create needs a ready agent, not a model: a native backend always has one (readiness means a runner
 * offers a native model), while a ready ACP agent may advertise none and run on its own default.
 */
const canSubmit = computed(() => backendSelectionAvailable(chosenAgent.value, values.model, values.effort))
const showAgentUnavailable = computed(() => options.settled.value && chosenAgent.value?.available === false && !isSubmitting.value)
/** thread-grow-in-place US-015: the mode select follows the caller's project keys for a PROJECT thread too. */
const modeOptions = computed(() => threadModeChoices(key => permissions.value.has(key))
  .map(mode => ({ value: mode, label: t(`fleet.threads.new.mode.${mode}`) })))
/** US-005: a repo name two repos share is labelled with its host. */
const repoOptions = computed(() => repoChoices(options.repos.value))
const selectedRepo = computed(() => options.repos.value.find(repo => repo.id === values.repoId) ?? null)
/** A PROJECT thread has no repository, base ref or feature; the form hides those fields. */
const isProject = computed(() => values.kind === 'PROJECT')
const suffix = ref('')
function proposeTitle(message: string) {
  return suggestedTitle(message, t('fleet.threads.start.defaultTitle')) ||
    (firstMessageImageIds.value.length ? t('fleet.threads.start.imageTitle') : '')
}
const { handleSubmit, isSubmitting, values, setFieldValue } = useForm({
  validationSchema: withThreadSuggestions(toTypedSchema(buildThreadCreateSchema(t)), proposeTitle, title => suggestedFeature(title, suffix.value)),
  initialValues: {
    kind: route.query?.ticket || route.query?.kind === 'REPO' ? 'REPO' : 'PROJECT', repoId: '', baseRef: '', feature: '', title: '', maxCostUsd: 10,
    agent: 'native', mode: 'read', model: '', effort: '', firstMessage: '', ...draft.initial,
  },
  keepValuesOnUnmount: true,
})

function suggestAlternative() {
  const prefix = (values.feature || featureSuggestion.value).slice(0, 100)
  setFieldValue('feature', prefix + '-' + Math.random().toString(36).slice(2, 8))
}
onMounted(() => { suffix.value = globalThis.crypto?.randomUUID?.().slice(0, 8) ?? Math.random().toString(36).slice(2, 10) })
const featureSuggestion = computed(() => suggestedFeature(values.title?.trim() || '', suffix.value))
watch(() => options.repos.value, repos => {
  const [repo] = repos
  if (!values.repoId && repo && repos.length === 1 && !options.moreRepos?.value) setFieldValue('repoId', repo.id)
}, { immediate: true })
/**
 * thread-grow-in-place US-015: a PROJECT thread carries a mode now, so switching scope keeps the chosen one — only a
 * mode the caller may not use (a key revoked, say) falls back to Read.
 */
function resetMode() { setFieldValue('mode', 'read') }
watch(modeOptions, available => {
  if (!available.some(option => option.value === values.mode)) resetMode()
})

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

const ticketLoading = ref(false)
const ticketPrefillStarted = ref(false)
const ticketPrefillNote = ref('')
const linkableTicketRef = ref<string | null>(null)
onMounted(() => {
  watch(canCreate, async (allowed) => {
    if (!allowed || ticketPrefillStarted.value) return
    ticketPrefillStarted.value = true
    const queryTicket = route.query?.ticket
    if (typeof queryTicket !== 'string') return
    const ticketRef = normalizeTicketRef(queryTicket)
    if (!ticketRef) {
      ticketPrefillNote.value = t('fleet.threads.new.ticketInvalid')
      return
    }
    ticketLoading.value = true
    try {
      const ticket = await $api.get<TicketForThread>(apiPath`/projects/${slug}/tickets/${ticketRef}`)
      if (isLinkableTicket(ticket.status ?? '')) linkableTicketRef.value = ticket.ref
      const summary = isPlainSummary(ticket.title) ? ticket.title : ''
      if (values.title === '') setFieldValue('title', summary ? ticketThreadTitle(ticket.ref, summary) : ticket.ref)
      if (values.firstMessage === '') {
        const ticketUrl = `${window.location.origin}/${slug}/tickets/${ticket.ref}`
        setFieldValue('firstMessage', ticketFirstMessage(ticket, ticketUrl, {
          link: url => t('fleet.threads.new.ticketLink', { url }),
          shortened: t('fleet.threads.new.ticketShortened'),
        }))
      }
      if (values.feature === '') setFieldValue('feature', ticketFeatureSlug(ticket.ref, summary))
    }
    catch {
      ticketPrefillNote.value = t('fleet.threads.new.ticketUnavailable')
    } finally {
      ticketLoading.value = false
    }
  }, { immediate: true })
})

onMounted(async () => {
  void skillsApi.list(slug).then((result) => {
    skills.value = result.filter(skill => skill.enabled)
  }).catch((error: unknown) => {
    skillsError.value = extractApiError(error)
  })
  try {
    await options.load()
  }
  catch (error: unknown) {
    loadFailed.value = true
    submitError.value = extractApiError(error)
  }
})

const { open, retry, failed, retrying, destination } = useThreadOpening(slug, draft.failed, draft.clear)
draft.track(values, failed, firstMessageImageBusy)
const settingsOpen = ref(false)
const create = handleSubmit(async (formValues: ThreadCreateFormValues) => {
  submitError.value = ''
  try {
    const answer = await $api.post<unknown>(apiPath`/projects/${slug}/threads`, { ...toCreateThreadBody(formValues, linkableTicketRef.value) })
    // The create route is approval-gated: a 202 answers an approval request, not a thread. There is no thread
    // to message or open yet, so say so and open the inbox at that request.
    if (pendingApproval(answer, 'thread.create')) {
      toast.success(t('fleet.threads.new.createApproval', { id: answer.id }))
      draft.clear()
      await navigateTo(`/${slug}/approvals?id=${encodeURIComponent(answer.id)}`)
      return
    }
    const thread = answer as { id: string }
    await open(thread.id, formValues.firstMessage, canUploadImages.value ? firstMessageImageIds.value : [])
  }
  catch (error: unknown) {
    submitError.value = extractApiError(error)
    if (!isProject.value) settingsOpen.value = true
  }
}, () => { settingsOpen.value = true })
const titleSuggestion = computed(() => proposeTitle(values.firstMessage ?? ''))
watch(() => !draft.completed.value && (isSubmitting.value || retrying.value || firstMessageImageBusy.value),
  value => emit('busy', value), { flush: 'sync' })

async function submit(event: Event) {
  event.preventDefault()
  if (failed.value || isSubmitting.value || firstMessageImageBusy.value || ticketLoading.value || !canSubmit.value) return
  await create(event)
}
</script>

<template>
  <div class="min-w-0 space-y-3">
    <p v-if="canCreate && ticketPrefillNote" data-testid="thread-new-ticket-note" class="text-sm text-muted-foreground">{{ ticketPrefillNote }}</p>
    <p v-if="!canCreate" class="text-sm text-muted-foreground">{{ t('fleet.threads.new.noPermission') }}</p>
    <div v-else-if="loadFailed" class="space-y-3">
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
    <form v-else class="space-y-3" data-testid="thread-create-form" @submit="submit">
      <div role="group" :aria-label="t('fleet.threads.new.scope')" class="inline-flex flex-wrap gap-1 rounded-lg bg-muted p-1" data-testid="thread-new-scope">
        <button v-for="kind in (['PROJECT', 'REPO'] as const)" :key="kind" type="button" :data-testid="'thread-kind-' + kind"
          class="rounded-md px-3 py-2 text-sm font-medium" :class="values.kind === kind ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
          :aria-pressed="values.kind === kind" :disabled="isSubmitting" @click="setFieldValue('kind', kind)">
          {{ t(kind === 'PROJECT' ? 'fleet.threads.start.discuss' : 'fleet.threads.start.work') }}
        </button>
      </div>
      <p v-if="isProject && linkableTicketRef" class="text-sm text-muted-foreground">{{ t('fleet.threads.start.ticketWarning') }}</p>
      <p v-if="options.repos.value.length === 0 && options.settled.value" class="text-sm text-muted-foreground" data-testid="thread-new-no-repos">
        {{ t('fleet.threads.new.noRepos') }}
        <NuxtLink :to="`/${slug}/repos`" class="text-link underline-offset-4 hover:underline" data-testid="thread-new-no-repos-link">{{ t('fleet.threads.new.noReposLink') }}</NuxtLink>
      </p>
      <ThreadStartFields
        v-model:settings-open="settingsOpen"
        :values="values"
        :title-suggestion="titleSuggestion"
        :agents="agents"
        :is-submitting="isSubmitting"
        :disabled="firstMessageImageBusy || ticketLoading || !canSubmit"
        :has-images="firstMessageImageIds.length > 0"
        :upload-path="canUploadImages ? apiPath`/projects/${slug}/thread-images` : undefined"
        @agent="chooseAgent"
        @model="setFieldValue('model', $event)"
        @effort="setFieldValue('effort', $event)"
        @images="firstMessageImageIds = $event"
        @busy="firstMessageImageBusy = $event"
      >
        <div v-if="!isProject" class="grid items-start gap-3 border-y py-3 sm:grid-cols-2">
          <FormField v-slot="{ componentField }" name="repoId">
            <FormItem>
              <FormLabel for="thread-new-repo">{{ t('fleet.threads.new.repo') }} <span aria-hidden="true">*</span></FormLabel>
              <FormControl><FleetNativeSelect v-bind="componentField" :options="repoOptions" :placeholder="t('fleet.threads.new.repoPlaceholder')" id="thread-new-repo" testid="thread-new-repo" /></FormControl>
              <FormMessage />
            </FormItem>
          </FormField>
          <FormField v-slot="{ componentField }" name="mode">
            <FormItem>
              <FormLabel for="thread-new-mode">{{ t('fleet.threads.new.mode.label') }}</FormLabel>
              <FormControl><FleetNativeSelect v-bind="componentField" :options="modeOptions" id="thread-new-mode" testid="thread-new-mode" /></FormControl>
              <FormMessage />
            </FormItem>
          </FormField>
          <button type="button" class="min-w-0 break-all text-left font-mono text-xs text-link underline-offset-4 hover:underline sm:col-span-2" @click="settingsOpen = true">
            feat/{{ values.feature || featureSuggestion }} · {{ t('fleet.threads.start.edit') }}
          </button>
          <div class="sm:col-span-2"><ThreadModeHints /></div>
        </div>
        <!-- thread-grow-in-place US-015: a PROJECT thread runs in a mode too, so the same select and hints show for it. -->
        <div v-else class="grid items-start gap-3 border-y py-3 sm:grid-cols-2">
          <FormField v-slot="{ componentField }" name="mode">
            <FormItem>
              <FormLabel for="thread-new-mode">{{ t('fleet.threads.new.mode.label') }}</FormLabel>
              <FormControl><FleetNativeSelect v-bind="componentField" :options="modeOptions" id="thread-new-mode" testid="thread-new-mode" /></FormControl>
              <FormMessage />
            </FormItem>
          </FormField>
          <div class="sm:col-span-2"><ThreadModeHints /></div>
        </div>
        <template #settings>
          <FormField v-if="!isProject" v-slot="{ componentField }" name="baseRef">
            <FormItem>
              <FormLabel for="thread-new-baseRef">{{ t('fleet.threads.new.baseRef') }}</FormLabel>
              <FormControl><Input v-bind="componentField" id="thread-new-baseRef" :placeholder="selectedRepo?.defaultBranch ?? ''" data-testid="thread-new-baseRef" /></FormControl>
              <p v-if="selectedRepo" class="text-sm text-muted-foreground">{{ t('fleet.threads.new.baseRefHint', { branch: selectedRepo.defaultBranch }) }}</p>
              <FormMessage />
            </FormItem>
          </FormField>
          <FormField v-if="!isProject" v-slot="{ componentField }" name="feature">
            <FormItem>
              <FormLabel for="thread-new-feature">{{ t('fleet.threads.new.feature') }}</FormLabel>
              <FormControl><Input v-bind="componentField" id="thread-new-feature" :placeholder="featureSuggestion" data-testid="thread-new-feature" /></FormControl>
              <p class="text-sm text-muted-foreground">{{ t('fleet.threads.new.featureHint') }}</p>
              <button type="button" class="text-sm text-link hover:underline" @click="suggestAlternative">{{ t('fleet.threads.start.newBranch') }}</button>
              <FormMessage />
            </FormItem>
          </FormField>
          <section class="space-y-2" :aria-label="t('fleet.threads.new.skills')">
            <h2 class="text-sm font-medium">{{ t('fleet.threads.new.skills') }}</h2>
            <ul class="space-y-1 text-sm text-muted-foreground">
              <li v-for="skill in skills" :key="skill.id">{{ skill.name }}<span v-if="skill.source.resolvedSha"> · {{ skill.source.resolvedSha.slice(0, 7) }}</span></li>
            </ul>
            <p v-if="skillsError" class="text-sm" role="alert">{{ skillsError }}</p>
          </section>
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
      <p v-if="showAgentUnavailable" class="text-sm text-muted-foreground" data-testid="thread-new-unavailable">{{ t('fleet.threads.new.agentUnavailable') }}</p>
    </form>
  </div>
</template>
