<template>
  <Dialog :open="open" @update:open="requestClose">
    <DialogContent class="sm:max-w-[500px]">
      <DialogHeader>
        <DialogTitle>{{ t('agents.create.title') }}</DialogTitle>
        <DialogDescription>{{ t(`agents.create.steps.${step}`) }}</DialogDescription>
      </DialogHeader>

      <form v-if="!pendingOutcome && step !== 'key'" data-testid="create-agent-form" :data-step="step" class="space-y-4" @submit="onSubmit">
        <template v-if="step === 'name'">
          <FormField name="name" id="create-agent-name" v-slot="{ componentField }">
            <FormItem>
              <FormLabel>{{ t('agents.form.name') }}</FormLabel>
              <FormControl>
                <Input :placeholder="t('agents.form.namePlaceholder')" v-bind="componentField" />
              </FormControl>
              <FormMessage />
            </FormItem>
          </FormField>

          <FormField name="slug" id="create-agent-slug" v-slot="{ componentField }">
            <FormItem>
              <FormLabel>{{ t('agents.form.slug') }}</FormLabel>
              <FormControl>
                <Input :placeholder="t('agents.form.slugPlaceholder')" v-bind="componentField" />
              </FormControl>
              <FormMessage />
            </FormItem>
          </FormField>
        </template>

        <template v-else>
          <p v-if="!canGrantProjects" data-testid="create-agent-projects-later" class="text-sm text-muted-foreground">
            {{ t('agents.create.projectsLater') }}
          </p>
          <div v-else-if="projects.length > 0" data-testid="create-agent-projects" class="space-y-3">
            <div
              v-for="project in projects"
              :key="project.id"
              data-testid="create-agent-project-row"
              :data-project="project.id"
              class="space-y-2"
            >
              <div class="flex items-center justify-between gap-3">
                <span class="text-sm font-medium">{{ project.name }}</span>
                <Switch
                  data-testid="create-agent-project-switch"
                  :data-project="project.id"
                  :aria-label="project.name"
                  :checked="isSwitchedOn(project.id)"
                  :disabled="!canAssignRole"
                  @update:checked="toggleProject(project.id, $event)"
                />
              </div>
              <Select
                v-if="isSwitchedOn(project.id)"
                data-testid="create-agent-project-role"
                :model-value="roleOf(project.id)"
                @update:model-value="setGrantRole(project.id, $event as string)"
              >
                <SelectTrigger :aria-label="t('agents.create.roleLabel', { project: project.name })">
                  <SelectValue :placeholder="t('agents.create.rolePlaceholder')" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="role in projectRoles" :key="role.key" :value="role.key">
                    {{ role.name }}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
            <p v-if="!canAssignRole" data-testid="create-agent-projects-no-roles" class="text-sm text-muted-foreground">
              {{ t('agents.create.noProjectRoles') }}
            </p>
          </div>
          <p v-else-if="choicesLoaded" data-testid="create-agent-projects-empty" class="text-sm text-muted-foreground">
            {{ t('agents.create.noProjects') }}
          </p>
        </template>

        <div class="flex justify-end gap-2">
          <Button type="button" variant="outline" :disabled="creating" data-testid="create-agent-cancel" @click="requestClose(false)">
            {{ t('common.cancel') }}
          </Button>
          <Button v-if="step === 'projects'" type="button" variant="outline" data-testid="create-agent-back" @click="step = 'name'">
            {{ t('common.back') }}
          </Button>
          <Button type="submit" :disabled="isSubmitting" data-testid="create-agent-submit">
            {{ submitLabel }}
          </Button>
        </div>
      </form>

      <div v-if="pendingOutcome" class="space-y-4">
        <p data-testid="create-agent-pending" class="text-sm text-muted-foreground">
          {{ t('agents.create.pending') }}
        </p>
        <div class="flex justify-end">
          <Button @click="handleDone">{{ t('common.done') }}</Button>
        </div>
      </div>

      <div v-if="step === 'key' && apiKey" data-testid="create-agent-key-step" class="space-y-4">
        <p v-if="restoredKey" data-testid="create-agent-key-recovered" class="rounded-md border border-border bg-muted p-2 text-sm">
          {{ t('agents.create.recovered') }}
        </p>
        <div class="flex gap-2">
          <Input data-testid="create-agent-api-key" :value="apiKey" readonly class="flex-1 font-mono text-sm" />
          <Button data-testid="create-agent-copy-key" @click="copyToClipboard">{{ copyButtonText }}</Button>
        </div>
        <p class="text-sm text-muted-foreground">
          {{ t('agents.rotateKey.apiKeyReveal.message') }}
        </p>

        <div class="space-y-3">
          <p class="text-sm font-medium">{{ t('agents.connect.title') }}</p>
          <div v-for="snippet in snippetBlocks" :key="snippet.id" class="space-y-1">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-medium text-muted-foreground">{{ t(snippet.label) }}</span>
              <Button variant="outline" :data-testid="`create-agent-copy-${snippet.id}`" @click="copySnippet(snippet.id)">
                {{ copiedSnippet === snippet.id ? t('agents.connect.copied') : t('agents.connect.copy') }}
              </Button>
            </div>
            <pre :data-testid="`create-agent-snippet-${snippet.id}`" class="overflow-x-auto rounded-md border border-border bg-muted p-2 font-mono text-xs">{{ snippet.text }}</pre>
          </div>
        </div>

        <ul v-if="failedGrants.length > 0" data-testid="create-agent-grant-failed" class="space-y-1 text-sm text-status-rejected">
          <li v-for="grant in failedGrants" :key="`failed-${grant.projectId}`">
            {{ t('agents.create.grantFailed', { project: projectNameOf(grant.projectId), message: grant.message }) }}
          </li>
        </ul>
        <ul v-if="pendingGrants.length > 0" data-testid="create-agent-grant-pending" class="space-y-1 text-sm text-muted-foreground">
          <li v-for="grant in pendingGrants" :key="`pending-${grant.projectId}`">
            {{ t('agents.create.grantPending', { project: projectNameOf(grant.projectId) }) }}
          </li>
        </ul>

        <p v-if="!canCheckSignIn" data-testid="create-agent-signin-unavailable" class="text-sm text-muted-foreground">
          {{ t('agents.connect.unavailable') }}
        </p>
        <div v-else-if="signInState === 'signedIn'" data-testid="create-agent-signin-signed-in" class="flex items-center gap-2 text-sm">
          <span class="h-2 w-2 shrink-0 rounded-full bg-status-done" aria-hidden="true" />
          {{ t('agents.connect.signedIn') }}
        </div>
        <div v-else-if="signInState === 'stopped'" data-testid="create-agent-signin-stopped" class="flex items-center gap-2 text-sm text-muted-foreground">
          {{ t('agents.connect.stillWaiting') }}
          <Button variant="outline" data-testid="create-agent-signin-again" @click="restartSignIn">
            {{ t('agents.connect.checkAgain') }}
          </Button>
        </div>
        <div v-else data-testid="create-agent-signin-waiting" class="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 class="h-3.5 w-3.5 animate-spin" />
          {{ t('agents.connect.waiting') }}
        </div>

        <div class="flex justify-end">
          <Button @click="handleDone">{{ t('common.done') }}</Button>
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import * as z from 'zod'
import { Loader2 } from 'lucide-vue-next'
import { nextTick, ref, watch } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { focusById } from '~/lib/focus-target'
import { DEFAULT_AGENT_PROJECT_ROLE, useCreateAgent } from '~/composables/useCreateAgent'
import type { AgentGrant, GrantResult } from '~/composables/useCreateAgent'
import { useFirstSignIn } from '~/composables/useFirstSignIn'
import { connectSnippets } from '~/lib/agent-connect'
import type { Role } from '~/composables/useRoles'

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  (e: 'created'): void
}>()

/** One project row as `GET /projects` answers it, cut down to what the step shows. */
interface ProjectChoice {
  id: string
  slug: string
  name: string
}

/** The three steps: what to call it, which projects it may reach, then its one-time key. */
type Step = 'name' | 'projects' | 'key'

/** The three connect snippets the Key step shows, one block each. */
type SnippetId = 'claude' | 'codex' | 'cli'

/** One snippet as the step renders it: the id keys its Copy button, `label` is an i18n key. */
interface SnippetBlock {
  id: SnippetId
  label: string
  text: string
}

const { t } = useI18n()
const toast = useAppToast()
const { $api } = useApi()
const { permissions } = useGlobalPermissions()
const { roles, load: loadRoles } = useRoles()
const createAgent = useCreateAgent()

const step = ref<Step>('name')
const projects = ref<ProjectChoice[]>([])
/** True once the project listing answered, so "there are none" is not claimed before it does. */
const choicesLoaded = ref(false)
/** The creation became an approval request: it has no key to show yet. */
const pendingOutcome = ref(false)

// Key-reveal state
const apiKey = ref<string | null>(null)
const copyButtonText = ref(t('agents.rotateKey.apiKeyReveal.copy'))
/** The created account: its key is revealed, so these are only set for a created answer. */
const agentSlug = ref<string | null>(null)
const grantResults = ref<GrantResult[]>([])
/** Which snippet's Copy ran last, so each block's button reports its own copy. */
const copiedSnippet = ref<SnippetId | null>(null)
/**
 * True while `create` and its role grants are outstanding. The dialog cannot be dismissed in that
 * window: the answer carries a key that is shown once, and a reset would either lose it or — worse —
 * let the old answer land on a newer attempt. `requestClose` refuses the close instead.
 */
const creating = ref(false)
/**
 * The attempt the outstanding `create` belongs to. Every submission and every reset bumps it, so an
 * answer that lands after its attempt was abandoned (the parent closed the dialog, a later attempt
 * started) is dropped rather than writing a stale key, slug or step over the current attempt.
 */
let attempt = 0

/** A created account whose one-time key arrived while no attempt was on screen to show it. */
interface UnclaimedKey {
  apiKey: string
  agentSlug: string
  grants: GrantResult[]
}

/**
 * Keys nobody has seen yet. A parent can close the dialog while the create and its grants are still
 * outstanding; the account and its grants exist either way and the key is shown exactly once, so the
 * abandoned outcome is kept here — apart from the current attempt — instead of being dropped, and is
 * offered again when the dialog is open and idle. Only Done on it retires it.
 */
const unclaimedKeys = ref<UnclaimedKey[]>([])
/** The kept outcome currently shown on the Key step, so Done can retire exactly that one. */
const restoredKey = ref<UnclaimedKey | null>(null)

// Track if slug was manually edited (to preserve user changes).
//
// We derive this rather than wire a watcher to the slug ref so the flag only
// flips when the visible slug *diverges* from deriveSlug(name) — the previous
// implementation flipped after the first programmatic auto-derive, which
// permanently disabled the auto-derive watcher on subsequent name edits.
const isSlugManuallyEdited = computed(() => {
  const name = values.name
  const slug = values.slug
  if (typeof name !== 'string' || typeof slug !== 'string') return false
  if (slug.length === 0) return false
  return slug !== deriveSlug(name)
})

/**
 * The Projects step may only read the project and role listings when the caller holds both keys
 * their routes require. Roles are data, so the gate reads the key set, never a role name.
 */
const canGrantProjects = computed(() =>
  permissions.value.has('role.read') && permissions.value.has('role.binding.global'))

/** The roles a project binding may use: `GET /roles` rows that are project-scoped. */
const projectRoles = computed<Role[]>(() => (roles.value ?? []).filter((role) => role.scope === 'PROJECT'))

/**
 * Whether a project can be switched on at all. A grant needs a role the listing actually offers: the
 * API refuses a role nobody was shown, and inventing one would only fail after the account exists.
 */
const canAssignRole = computed(() => projectRoles.value.length > 0)

/** The switched-on projects and their roles travel as the form's own `grants` field. */
const grants = computed<AgentGrant[]>(() => (Array.isArray(values.grants) ? values.grants : []))

/**
 * The sign-in check re-reads the account through `GET /agents/:slug`, which itself needs the global
 * `agent.read` key. Without it the step says so instead of requesting a route that would refuse.
 */
const canCheckSignIn = computed(() => permissions.value.has('agent.read'))

/**
 * The account the check polls — only while its key is on screen and the dialog is open, so an
 * earlier account is never polled from a later step, a closed dialog or a reopened one, and a
 * missing key polls nothing at all.
 */
const pollSlug = computed<string | null>(() =>
  (props.open && step.value === 'key' && canCheckSignIn.value ? agentSlug.value : null))

const { state: signInState, restart: restartSignIn, stop: stopSignIn } = useFirstSignIn(pollSlug)

/**
 * The two grant outcomes the step reports. A `bound` grant is silent: it needs no fixing, so saying
 * anything about it would only add noise to the instructions the person came for.
 */
const failedGrants = computed(() => grantResults.value.filter((grant) => grant.kind === 'failed'))
const pendingGrants = computed(() => grantResults.value.filter((grant) => grant.kind === 'pending'))

/**
 * `window.location.origin` is the origin the person's own agent will reach, which is why the snippets
 * cannot be built at build time. Read lazily and never on the server: the Key step only exists after
 * a created answer, which is a client-side interaction.
 */
function clientOrigin(): string {
  return typeof window === 'undefined' ? '' : window.location.origin
}

/** The three snippets, each with the i18n key of its label. */
const snippetBlocks = computed<SnippetBlock[]>(() => {
  const snippets = connectSnippets(clientOrigin(), apiKey.value ?? '')
  return [
    { id: 'claude', label: 'agents.connect.claudeCode', text: snippets.claudeCode },
    { id: 'codex', label: 'agents.connect.codex', text: snippets.codex },
    { id: 'cli', label: 'agents.connect.cli', text: snippets.cli },
  ]
})

/** A grant names its project by name when the Projects step read the listing, by id otherwise. */
function projectNameOf(projectId: string): string {
  return projects.value.find((project) => project.id === projectId)?.name ?? projectId
}

const formSchema = toTypedSchema(
  z.object({
    name: z.string().min(1, t('agents.form.validation.nameRequired')),
    slug: z.string().min(1, t('agents.form.validation.slugRequired')).regex(/^[a-z0-9-]+$/, t('agents.form.validation.slugFormat')),
    grants: z.array(z.object({ projectId: z.string(), roleKey: z.string().min(1) })),
  })
)

const { handleSubmit, isSubmitting, resetForm, setFieldValue, values } = useForm({
  validationSchema: formSchema,
  // The Name and Projects steps unmount each other's fields; without this vee-validate drops a
  // field's value when its input goes away, so Back would lose the name and Create its slug.
  keepValuesOnUnmount: true,
  initialValues: {
    name: '',
    slug: '',
    grants: [] as AgentGrant[],
  },
})

const submitLabel = computed(() => {
  if (step.value === 'name') return t('agents.create.next')
  return isSubmitting.value ? t('agents.create.submitting') : t('agents.create.submit')
})

// Watch name to auto-derive slug, but respect manual edits
watch(() => values.name, (name) => {
  if (name !== undefined && !isSlugManuallyEdited.value) {
    setFieldValue('slug', deriveSlug(name))
  }
})

// Closing the dialog drops everything the previous attempt held — except the keys of accounts whose
// answer had not arrived yet: those are kept apart and offered again on the next opening.
watch(() => props.open, (isOpen) => {
  if (isOpen) offerUnclaimedKey()
  else resetStep()
})

function resetStep() {
  // The check belongs to one created account: closing the dialog disposes its timer as well.
  stopSignIn()
  // Any write still open belongs to an attempt that no longer exists: bumping the generation drops
  // its answer, and clearing the flag lets the next attempt run (and the dialog close).
  attempt += 1
  creating.value = false
  step.value = 'name'
  apiKey.value = null
  agentSlug.value = null
  grantResults.value = []
  restoredKey.value = null
  copiedSnippet.value = null
  pendingOutcome.value = false
  projects.value = []
  choicesLoaded.value = false
  choicesRequested = false
  resetForm()
}

/**
 * Keeps the key of an account whose attempt nobody is looking at any more, and offers it straight
 * away if the dialog is open and free. Returning the key is the whole point: the account and its
 * grants exist whether or not the dialog stayed open.
 */
function keepUnclaimedKey(outcome: UnclaimedKey): void {
  unclaimedKeys.value = [...unclaimedKeys.value, outcome]
  offerUnclaimedKey()
}

/**
 * Shows the most recently kept key on the Key step. Refused while the dialog is closed (nothing is
 * shown or polled then), while a create is outstanding, and while a key or a pending request already
 * owns the steps: an attempt made after the abandoned one always wins the screen. It also refuses
 * while the Name step already holds text — a person typing a new account keeps the screen, and the
 * kept key waits for the next opening instead.
 */
function offerUnclaimedKey(): void {
  if (!props.open || creating.value || pendingOutcome.value || step.value === 'key') return
  if (String(values.name ?? '').length > 0) return
  const latest = unclaimedKeys.value[unclaimedKeys.value.length - 1]
  if (latest === undefined) return
  restoredKey.value = latest
  apiKey.value = latest.apiKey
  agentSlug.value = latest.agentSlug
  grantResults.value = latest.grants
  step.value = 'key'
}

/** Done on a kept key acknowledges it: it is not offered again from the next opening. */
function retireRestoredKey(): void {
  const restored = restoredKey.value
  if (restored === null) return
  restoredKey.value = null
  unclaimedKeys.value = unclaimedKeys.value.filter((key) => key !== restored)
}

function deriveSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
}

/** The role a newly switched-on project starts on: the agent default when listed, else the first. */
function defaultRoleKey(): string {
  const keys = projectRoles.value.map((role) => role.key)
  if (keys.includes(DEFAULT_AGENT_PROJECT_ROLE)) return DEFAULT_AGENT_PROJECT_ROLE
  // No listed role means no grant: the caller of this function guards on `canAssignRole`.
  return keys[0] ?? ''
}

function grantFor(projectId: string): AgentGrant | undefined {
  return grants.value.find((grant) => grant.projectId === projectId)
}

function isSwitchedOn(projectId: string): boolean {
  return grantFor(projectId) !== undefined
}

function roleOf(projectId: string): string {
  return grantFor(projectId)?.roleKey ?? ''
}

function toggleProject(projectId: string, on: boolean): void {
  // Switching on is refused outright while the roles listing offers no PROJECT role: there is no
  // role to bind, so the only grant possible would name a role the caller never saw.
  if (on && !canAssignRole.value) return
  const rest = grants.value.filter((grant) => grant.projectId !== projectId)
  setFieldValue('grants', on ? [...rest, { projectId, roleKey: defaultRoleKey() }] : rest)
}

function setGrantRole(projectId: string, roleKey: string): void {
  setFieldValue('grants', grants.value.map((grant) =>
    (grant.projectId === projectId ? { projectId, roleKey } : grant)))
}

/**
 * The two listings the step renders, read once per visit. One failure is enough to leave the step
 * with no list at all — a project cannot be offered a role that was never read — and the refusal is
 * shown as the API worded it. The account itself can still be created with no grants.
 */
let choicesRequested = false
async function ensureProjectChoices(): Promise<void> {
  if (choicesRequested || !canGrantProjects.value) return
  choicesRequested = true
  try {
    const [projectRows] = await Promise.all([$api.get<ProjectChoice[]>('/projects'), loadRoles()])
    projects.value = Array.isArray(projectRows)
      ? projectRows.filter((row) => typeof row?.id === 'string' && typeof row?.name === 'string')
      : []
    choicesLoaded.value = true
  }
  catch (err: unknown) {
    projects.value = []
    setFieldValue('grants', [])
    // A later gate change may be the caller retrying: this visit's list is gone, so ask again.
    choicesRequested = false
    toast.error(extractApiError(err))
  }
}

// The two keys are their own request, so they can land after the dialog opened: the watch, not the
// step change alone, is what reads the listings whenever both are held on the Projects step.
watch([canGrantProjects, step], ([allowed, current]) => {
  if (allowed && current === 'projects') void ensureProjectChoices()
}, { immediate: true })

const { create } = createAgent

/**
 * Closing the dialog is refused while a create is outstanding: its answer carries the one-time key,
 * and the reset that follows a close would discard it (and a later reopen would let the old answer
 * land on the new attempt). A parent that closes the dialog anyway is handled by `attempt` below.
 */
function requestClose(next: boolean): void {
  if (!next && creating.value) return
  emit('update:open', next)
}

async function createAccount(name: string, slug: string): Promise<void> {
  const current = ++attempt
  const isCurrent = (): boolean => current === attempt
  creating.value = true
  try {
    const outcome = await create({
      name,
      slug,
      grants: grants.value.map(({ projectId, roleKey }) => ({ projectId, roleKey })),
    })
    // The attempt was abandoned while the write was open: its key belongs to no visible attempt and
    // must neither fill the Key step nor restart the sign-in check by itself. It is still the only
    // copy of that account's key, so it is kept for the next time the dialog is open and idle.
    if (!isCurrent()) {
      if (outcome.kind === 'created') {
        keepUnclaimedKey({ apiKey: outcome.apiKey, agentSlug: outcome.agent.slug, grants: outcome.grants })
      }
      return
    }
    if (outcome.kind === 'pending') {
      pendingOutcome.value = true
      return
    }
    apiKey.value = outcome.apiKey
    agentSlug.value = outcome.agent.slug
    grantResults.value = outcome.grants
    step.value = 'key'
    toast.success(t('agents.toast.created'))
  }
  catch (err: unknown) {
    if (!isCurrent()) return
    // The API owns the rules (who may create an account, slug uniqueness); the dialog stays on
    // Projects so the caller can correct it and retry.
    toast.error(extractApiError(err))
  }
  finally {
    // Only the attempt that owns the flag clears it: a newer attempt has already set it again.
    if (isCurrent()) creating.value = false
  }
}

const onSubmit = handleSubmit(async (formValues) => {
  // Next advances a step (the watch above reads the listings when Projects opens); Create is the
  // one write, and only from the Projects step. A second submit while the first is outstanding
  // would create a second account, so it is ignored.
  if (step.value === 'name') {
    step.value = 'projects'
    return
  }
  if (step.value !== 'projects' || creating.value) return
  await createAccount(formValues.name, formValues.slug)
}, async () => {
  if (step.value !== 'name') return
  await nextTick()
  focusById(values.name ? 'create-agent-slug' : 'create-agent-name')
})

async function copyToClipboard() {
  if (!apiKey.value) return
  await navigator.clipboard.writeText(apiKey.value)
  copyButtonText.value = t('agents.rotateKey.apiKeyReveal.copied')
  setTimeout(revertCopyButton, 2000)
}

function revertCopyButton() {
  copyButtonText.value = t('agents.rotateKey.apiKeyReveal.copy')
}

/** Each snippet copies on its own: three commands for three different tools, pasted one at a time. */
async function copySnippet(id: SnippetId): Promise<void> {
  const block = snippetBlocks.value.find((snippet) => snippet.id === id)
  if (!block) return
  await navigator.clipboard.writeText(block.text)
  copiedSnippet.value = id
  // Only the block that was copied reports it, and only until another copy replaces it.
  setTimeout(() => {
    if (copiedSnippet.value === id) copiedSnippet.value = null
  }, 2000)
}

/**
 * Done closes the dialog in both outcomes and announces the account. `created` is also how the page
 * closes the dialog, and its refresh is harmless for a pending request — nothing was created yet.
 */
function handleDone() {
  // A key recovered from an abandoned attempt is acknowledged here, so the next opening starts a new
  // account instead of showing it again. The sign-in check watches this account only: Done ends it
  // before the step is reset.
  retireRestoredKey()
  stopSignIn()
  emit('created')
  emit('update:open', false)
  resetStep()
}
</script>
