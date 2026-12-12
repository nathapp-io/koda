<template>
  <Dialog :open="open" @update:open="$emit('update:open', $event)">
    <DialogContent class="sm:max-w-[500px]">
      <DialogHeader>
        <DialogTitle>{{ t('agents.create.title') }}</DialogTitle>
        <DialogDescription>{{ t(`agents.create.steps.${step}`) }}</DialogDescription>
      </DialogHeader>

      <form v-if="!pendingOutcome && step !== 'key'" data-testid="create-agent-form" :data-step="step" class="space-y-4" @submit="onSubmit">
        <template v-if="step === 'name'">
          <FormField name="name" v-slot="{ componentField }">
            <FormItem>
              <FormLabel>{{ t('agents.form.name') }}</FormLabel>
              <FormControl>
                <Input :placeholder="t('agents.form.namePlaceholder')" v-bind="componentField" />
              </FormControl>
              <FormMessage />
            </FormItem>
          </FormField>

          <FormField name="slug" v-slot="{ componentField }">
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
          <Button type="button" variant="outline" @click="$emit('update:open', false)">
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

      <div v-if="step === 'key' && apiKey" class="space-y-4">
        <div class="flex gap-2">
          <Input data-testid="create-agent-api-key" :value="apiKey" readonly class="flex-1 font-mono text-sm" />
          <Button @click="copyToClipboard">{{ copyButtonText }}</Button>
        </div>
        <p class="text-sm text-muted-foreground">
          {{ t('agents.rotateKey.apiKeyReveal.message') }}
        </p>
        <div class="flex justify-end">
          <Button @click="handleDone">{{ t('common.done') }}</Button>
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { useForm } from 'vee-validate'
import { toTypedSchema } from '@vee-validate/zod'
import * as z from 'zod'
import { ref, watch } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { DEFAULT_AGENT_PROJECT_ROLE, useCreateAgent } from '~/composables/useCreateAgent'
import type { AgentGrant } from '~/composables/useCreateAgent'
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

// Closing the dialog drops everything the previous attempt held.
watch(() => props.open, (isOpen) => {
  if (!isOpen) resetStep()
})

function resetStep() {
  step.value = 'name'
  apiKey.value = null
  pendingOutcome.value = false
  projects.value = []
  choicesLoaded.value = false
  choicesRequested = false
  resetForm()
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

async function createAccount(name: string, slug: string): Promise<void> {
  try {
    const outcome = await create({
      name,
      slug,
      grants: grants.value.map(({ projectId, roleKey }) => ({ projectId, roleKey })),
    })
    if (outcome.kind === 'pending') {
      pendingOutcome.value = true
      return
    }
    apiKey.value = outcome.apiKey
    step.value = 'key'
    toast.success(t('agents.toast.created'))
  }
  catch (err: unknown) {
    // The API owns the rules (who may create an account, slug uniqueness); the dialog stays on
    // Projects so the caller can correct it and retry.
    toast.error(extractApiError(err))
  }
}

const onSubmit = handleSubmit(async (formValues) => {
  // Next advances a step (the watch above reads the listings when Projects opens); Create is the
  // one write, and only from the Projects step.
  if (step.value === 'name') {
    step.value = 'projects'
    return
  }
  if (step.value !== 'projects') return
  await createAccount(formValues.name, formValues.slug)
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

/**
 * Done closes the dialog in both outcomes and announces the account. `created` is also how the page
 * closes the dialog, and its refresh is harmless for a pending request — nothing was created yet.
 */
function handleDone() {
  emit('created')
  emit('update:open', false)
  resetStep()
}
</script>
