<template>
  <main class="mx-auto w-full max-w-3xl space-y-8 p-6">
    <PageHeader :title="projectName ?? t('projects.wizard.title')" />

    <nav aria-label="Project setup">
      <ol data-testid="project-wizard-steps" class="flex flex-wrap gap-4">
        <li v-for="step in WIZARD_STEPS" :key="step">
          <span v-if="step === 'basics'" :aria-current="step === currentStep ? 'step' : undefined">{{ t(`projects.wizard.steps.${step}`) }}</span>
          <!-- US-006: a later step needs the project that Basics creates. Until it exists the step is an
               inert item that says why, never a button that does nothing. -->
          <button v-else-if="projectSlug" type="button" :aria-current="step === currentStep ? 'step' : undefined" @click="goToStep(step)">{{ t(`projects.wizard.steps.${step}`) }}</button>
          <span
            v-else
            aria-disabled="true"
            :title="t('projects.wizard.stepLocked')"
            :aria-describedby="stepLockedReasonId"
            data-testid="project-wizard-step-locked"
          >{{ t(`projects.wizard.steps.${step}`) }}</span>
        </li>
      </ol>
      <p
        v-if="!projectSlug"
        :id="stepLockedReasonId"
        class="mt-2 text-xs text-muted-foreground"
        data-testid="project-wizard-step-locked-reason"
      >
        {{ t('projects.wizard.stepLocked') }}
      </p>
    </nav>

    <div v-if="currentStep !== 'basics' && loadFailed" data-testid="project-wizard-load-failed">
      <p>{{ t('projects.wizard.loadFailed') }}</p>
      <ErrorState @retry="loadProject" />
    </div>

    <section v-else-if="currentStep === 'repos' && projectSlug">
      <!-- The step is keyed on the slug: a project switch must not leave the previous project's dialog or rows on screen. -->
      <div :key="projectSlug">
        <p v-if="!canReadRepos" class="text-sm text-muted-foreground">{{ t('fleet.repos.project.noPermission') }}</p>
        <LoadingState v-else-if="reposPending && repos.length === 0" />
        <ErrorState v-else-if="reposLoadFailed" @retry="loadRepos" />
        <Table v-else-if="repos.length > 0">
          <TableBody>
            <TableRow v-for="repo in repos" :key="repo.id" :data-testid="`project-wizard-repo-${repo.id}`">
              <TableCell>
                {{ repo.owner }}/{{ repo.name }}
                <span v-if="repo.provider === 'gitlab'" class="ml-2 text-sm text-muted-foreground">{{ repo.host }}</span>
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
        <EmptyState v-else :message="t('fleet.repos.project.empty')" />

        <p v-if="reposHasMore" class="mt-4 text-sm text-muted-foreground">
          {{ t('fleet.repos.project.more') }}
          <NuxtLink :to="reposHref" class="text-link underline-offset-4 hover:underline">{{ t('nav.repositories') }}</NuxtLink>
        </p>
        <p v-if="reposMoreFailed" role="alert" data-testid="project-wizard-repos-load-more-failed" class="mt-2 text-sm text-muted-foreground">
          {{ t('fleet.repos.project.loadMoreFailed') }}
        </p>
        <Button v-if="reposHasMore" class="mt-2" variant="outline" data-testid="project-wizard-repos-load-more" :disabled="reposLoadingMore" @click="loadMoreRepos">
          {{ reposLoadingMore ? t('common.loading') : t('fleet.repos.project.loadMore') }}
        </Button>

        <div class="mt-4">
          <Button v-if="canCreateRepo" type="button" @click="addRepoOpen = true">{{ t('fleet.repos.project.add') }}</Button>
          <p v-else class="text-sm text-muted-foreground">{{ t('fleet.repos.project.askAdmin') }}</p>
        </div>
        <FleetAddRepoDialog v-if="canCreateRepo" v-model:open="addRepoOpen" :projects="[]" :project-slug="projectSlug" @created="appendRepo" />
      </div>
    </section>

    <section v-else-if="currentStep === 'people' && projectSlug">
      <!-- Keyed on the slug: the panels capture their slug when they build their composables, so a project
           switch remounts them instead of leaving them acting on the project the URL no longer names. -->
      <div :key="projectSlug" class="space-y-4">
        <p class="text-sm text-muted-foreground">{{ t('projects.wizard.peopleHint') }}</p>
        <ProjectMembersPanel v-if="projectId" :slug="projectSlug" :project-id="projectId" />
        <ProjectInvitesPanel :slug="projectSlug" />
        <NuxtLink v-if="canCreateAgent" to="/agents" class="text-link underline-offset-4 hover:underline">{{ t('projects.wizard.createAgent') }}</NuxtLink>
      </div>
    </section>

    <section v-else-if="currentStep === 'ready' && projectSlug">
      <!-- Keyed on the slug: the knowledge card reads its state on mount, so it has to remount for a new project. -->
      <div :key="projectSlug" class="space-y-6">
        <ul class="space-y-3">
          <li v-for="item in setupItems" :key="item.key" :data-testid="`project-ready-${item.key}`" class="flex justify-between rounded-md border border-border p-4">
            <span>{{ t(`projects.setup.items.${item.key}`) }}</span>
            <span>{{ t(item.done ? 'projects.setup.done' : 'projects.setup.todo') }}</span>
          </li>
        </ul>
        <SettingsKnowledgeCard :slug="projectSlug" />
      </div>
    </section>

    <section v-else-if="currentStep === 'basics'">
      <p v-if="!canCreate" role="status">{{ t('projects.wizard.noPermission') }}</p>
      <form v-else ref="formRef" class="space-y-5" @submit="onSubmit">
        <div class="space-y-2">
          <label for="project-wizard-name">{{ t('projects.form.name') }}</label>
          <Input id="project-wizard-name" :model-value="values.name" :aria-invalid="showError('name') ? 'true' : undefined" :aria-describedby="showError('name') ? 'project-wizard-name-error' : undefined" :placeholder="t('projects.form.namePlaceholder')" @blur="onNameBlur" @update:model-value="onNameInput" />
          <p v-if="showError('name')" id="project-wizard-name-error" role="alert">{{ errors.name }}</p>
        </div>
        <div class="space-y-2">
          <label for="project-wizard-slug">{{ t('projects.form.slug') }}</label>
          <Input id="project-wizard-slug" :model-value="values.slug" :aria-invalid="showError('slug') ? 'true' : undefined" :aria-describedby="showError('slug') ? 'project-wizard-slug-error' : undefined" :placeholder="t('projects.form.slugPlaceholder')" @blur="touch('slug')" @update:model-value="onSlugInput" />
          <p data-testid="project-wizard-slug-hint" class="text-sm text-muted-foreground">{{ t('projects.wizard.slugHint') }}</p>
          <p v-if="showError('slug')" id="project-wizard-slug-error" role="alert">{{ errors.slug }}</p>
        </div>
        <div class="space-y-2">
          <label for="project-wizard-key">{{ t('projects.form.key') }}</label>
          <Input id="project-wizard-key" :model-value="values.key" :aria-invalid="showError('key') ? 'true' : undefined" :aria-describedby="showError('key') ? 'project-wizard-key-error' : undefined" :placeholder="t('projects.form.keyPlaceholder')" @blur="touch('key')" @update:model-value="onKeyInput" />
          <p class="text-sm text-muted-foreground">{{ t('projects.wizard.keyHint', { key: values.key || 'KEY' }) }}</p>
          <p v-if="showError('key')" id="project-wizard-key-error" role="alert">{{ errors.key }}</p>
        </div>
        <div class="space-y-2">
          <label for="project-wizard-description">{{ t('projects.wizard.description') }}</label>
          <Textarea id="project-wizard-description" :model-value="values.description" @update:model-value="setFieldValue('description', $event)" />
          <p v-if="errors.description" role="alert">{{ errors.description }}</p>
        </div>
        <p v-if="submitError" data-testid="project-wizard-error" role="alert">{{ submitError }}</p>
        <p v-if="pendingApproval" role="status">
          {{ t('projects.wizard.pendingApproval') }}
          <a href="/approvals">{{ t('projects.wizard.viewApprovals') }}</a>
        </p>
        <Button type="submit" :disabled="isSubmitting">{{ t('projects.form.create') }}</Button>
      </form>
    </section>

    <div v-if="currentStep !== 'basics' && projectSlug" class="flex gap-3">
      <Button v-if="currentStep !== 'ready'" type="button" @click="goToStep(nextStep)">{{ t('projects.wizard.continue') }}</Button>
      <Button v-if="currentStep !== 'ready'" type="button" variant="outline" @click="goToProject">{{ t('projects.wizard.finishLater') }}</Button>
      <Button v-else type="button" @click="goToProject">{{ t('projects.wizard.goToProject') }}</Button>
    </div>
  </main>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { createProjectSchema, deriveProjectKey, deriveProjectSlug, WIZARD_STEPS, wizardStep } from '~/lib/project-create'
import { useCreateProject } from '~/composables/useCreateProject'
import { useProjectRef } from '~/composables/useProjectRef'
import { useProjectRepos } from '~/composables/useProjectRepos'
import { useProjectSetupStatus } from '~/composables/useProjectSetupStatus'
import { extractApiError } from '~/composables/useApi'
import { focusFirstInvalid } from '~/lib/focus-target'
import { nextTick } from 'vue'

definePageMeta({ layout: 'default' })
const route = useRoute()
const { t } = useI18n()
const permissions = useGlobalPermissions()
const canCreate = computed(() => permissions.permissions.value.has('project.create'))
const hasProject = computed(() => {
  const query = route.query.project
  const slug = Array.isArray(query) ? query[0] : query
  return typeof slug === 'string' && slug.length > 0
})
const projectSlug = computed(() => {
  const query = route.query.project
  return Array.isArray(query) ? (typeof query[0] === 'string' ? query[0] : '') : (typeof query === 'string' ? query : '')
})
const currentStep = computed(() => wizardStep(route.query.step, hasProject.value))
/** US-006: the id every locked step points at with `aria-describedby`. */
const stepLockedReasonId = 'project-wizard-step-locked-reason'
// `name` belongs to the slug it was read for: it reads null while the URL names another project (or
// none), so the header never keeps a project the wizard is no longer showing.
const { name: projectName, id: projectId, load } = useProjectRef(() => projectSlug.value)
const loadFailed = ref(false)
const projectPermissions = useProjectPermissionsFor(() => projectSlug.value)
const canReadRepos = computed(() => projectPermissions.permissions.value.has('fleet.repo.read'))
const globalPermissions = useGlobalPermissions()
const canCreateAgent = computed(() => globalPermissions.permissions.value.has('agent.create'))
const { items: setupItems, load: loadSetupStatus } = useProjectSetupStatus(
  () => projectSlug.value,
  key => projectPermissions.permissions.value.has(key),
)
watch([projectSlug, projectPermissions.pending, projectPermissions.permissions, currentStep], ([slug, pending, _permissions, step]) => {
  if (slug && !pending && step === 'ready') void loadSetupStatus()
}, { immediate: true })
const canCreateRepo = computed(() => globalPermissions.permissions.value.has('fleet.repo.create'))
const { repos, hasMore: reposHasMore, loadingMore: reposLoadingMore, loadFailed: reposLoadFailed, pending: reposPending, load: loadRepoList, loadMore: loadMoreRepoList, append: appendRepo } = useProjectRepos(() => projectSlug.value)
// A project with more repositories than one page says so, and points at the page that lists them all.
const reposHref = computed(() => `/${projectSlug.value}/repos`)
const addRepoOpen = ref(false)
const reposMoreFailed = ref(false)
const router = useRouter()
let latestProjectLoad = 0

async function loadProject(): Promise<void> {
  const slug = projectSlug.value
  if (!slug) return
  const request = ++latestProjectLoad
  loadFailed.value = false
  try {
    await load()
    if (request !== latestProjectLoad || slug !== projectSlug.value) return
  } catch {
    if (request === latestProjectLoad && slug === projectSlug.value) loadFailed.value = true
  }
}

// The URL names the project, so a changed slug is a different project: dialog state that belonged to
// the previous one is dropped, and a project without a slug has nothing to read.
watch(projectSlug, () => {
  addRepoOpen.value = false
  reposMoreFailed.value = false
  void loadProject()
}, { immediate: true })

/** A later page that fails to load leaves the listed rows alone; the button stays for another try. */
async function loadMoreRepos(): Promise<void> {
  reposMoreFailed.value = false
  try {
    await loadMoreRepoList()
  } catch {
    reposMoreFailed.value = true
  }
}

async function loadRepos(): Promise<void> {
  if (!canReadRepos.value || currentStep.value !== 'repos') return
  try {
    await loadRepoList()
  } catch {
    // The composable records loadFailed and rethrows so other callers can handle the failure.
    // This page renders its own ErrorState and must contain the rejected request.
  }
}

watch([projectSlug, canReadRepos, currentStep], ([slug, allowed, step]) => {
  if (slug && allowed && step === 'repos') void loadRepos()
}, { immediate: true })

const nextStep = computed(() => currentStep.value === 'repos' ? 'people' : 'ready')
function goToStep(step: typeof WIZARD_STEPS[number]): void {
  if (!projectSlug.value) return
  void router.replace({ path: '/projects/new', query: { project: projectSlug.value, step } })
}
function goToProject(): void {
  if (projectSlug.value) void router.push(`/${projectSlug.value}`)
}

const slugHandEdited = ref(false)
const keyHandEdited = ref(false)
const formRef = ref<HTMLFormElement | null>(null)
type ProjectField = 'name' | 'slug' | 'key' | 'description'
const shownErrors = ref<ProjectField[]>([])
const touch = (field: ProjectField) => {
  if (!shownErrors.value.includes(field)) shownErrors.value.push(field)
  setFieldTouched(field, true)
}
const showError = (field: ProjectField) => shownErrors.value.includes(field) && Boolean(errors.value[field])
const { handleSubmit, setFieldValue, setFieldTouched, validateField, values, errors, isSubmitting } = useForm({
  validationSchema: toTypedSchema(createProjectSchema(t)),
  initialValues: { name: '', slug: '', key: '', description: '' },
})

async function onNameBlur(): Promise<void> {
  touch('name')
  await validateField('name')
}

watch(() => values.name, (name) => {
  if (name === undefined) return
  if (!slugHandEdited.value) setFieldValue('slug', deriveProjectSlug(name))
  if (!keyHandEdited.value) setFieldValue('key', deriveProjectKey(name))
})

function onNameInput(value: string): void {
  setFieldValue('name', value)
}

function onSlugInput(value: string): void {
  if (value !== deriveProjectSlug(values.name ?? '')) slugHandEdited.value = true
  setFieldValue('slug', value)
}

function onKeyInput(value: string): void {
  const normalized = value.toUpperCase().replace(/[^A-Z]/g, '')
  if (normalized !== deriveProjectKey(values.name ?? '')) keyHandEdited.value = true
  setFieldValue('key', normalized)
}

const { create } = useCreateProject()
const submitError = ref('')
const pendingApproval = ref(false)
const onSubmit = handleSubmit(async (formValues) => {
  submitError.value = ''
  pendingApproval.value = false
  try {
    const outcome = await create(formValues)
    if (outcome.kind === 'pending') {
      pendingApproval.value = true
      return
    }
    await router.replace({ path: '/projects/new', query: { project: outcome.project.slug, step: 'repos' } })
  } catch (error: unknown) {
    submitError.value = extractApiError(error)
  }
}, async () => {
  const fields: ProjectField[] = ['name', 'slug', 'key', 'description']
  for (const field of fields) {
    if (!shownErrors.value.includes(field)) shownErrors.value.push(field)
    setFieldTouched(field, true)
  }
  await nextTick()
  focusFirstInvalid(formRef.value)
})
</script>
