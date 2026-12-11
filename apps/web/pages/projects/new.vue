<template>
  <main class="mx-auto w-full max-w-3xl space-y-8 p-6">
    <h1 class="text-2xl font-semibold">{{ t('projects.wizard.title') }}</h1>

    <nav aria-label="Project setup">
      <ol data-testid="project-wizard-steps" class="flex flex-wrap gap-4">
        <li v-for="step in WIZARD_STEPS" :key="step">
          <span v-if="step === currentStep" aria-current="step">{{ t(`projects.wizard.steps.${step}`) }}</span>
          <span v-else>{{ t(`projects.wizard.steps.${step}`) }}</span>
        </li>
      </ol>
    </nav>

    <section v-if="currentStep === 'basics'">
      <p v-if="!canCreate" role="status">{{ t('projects.wizard.noPermission') }}</p>
      <form v-else class="space-y-5" @submit="onSubmit">
        <div class="space-y-2">
          <label for="project-wizard-name">{{ t('projects.form.name') }}</label>
          <Input id="project-wizard-name" :model-value="values.name" :placeholder="t('projects.form.namePlaceholder')" @update:model-value="onNameInput" />
          <p v-if="errors.name" role="alert">{{ errors.name }}</p>
        </div>
        <div class="space-y-2">
          <label for="project-wizard-slug">{{ t('projects.form.slug') }}</label>
          <Input id="project-wizard-slug" :model-value="values.slug" :placeholder="t('projects.form.slugPlaceholder')" @update:model-value="onSlugInput" />
          <p data-testid="project-wizard-slug-hint" class="text-sm text-muted-foreground">{{ t('projects.wizard.slugHint') }}</p>
          <p v-if="errors.slug" role="alert">{{ errors.slug }}</p>
        </div>
        <div class="space-y-2">
          <label for="project-wizard-key">{{ t('projects.form.key') }}</label>
          <Input id="project-wizard-key" :model-value="values.key" :placeholder="t('projects.form.keyPlaceholder')" @update:model-value="onKeyInput" />
          <p class="text-sm text-muted-foreground">{{ t('projects.wizard.keyHint', { key: values.key || 'KEY' }) }}</p>
          <p v-if="errors.key" role="alert">{{ errors.key }}</p>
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
  </main>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '@vee-validate/zod'
import { createProjectSchema, deriveProjectKey, deriveProjectSlug, WIZARD_STEPS, wizardStep } from '~/lib/project-create'
import { useCreateProject } from '~/composables/useCreateProject'
import { extractApiError } from '~/composables/useApi'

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
const currentStep = computed(() => wizardStep(route.query.step, hasProject.value))
const slugHandEdited = ref(false)
const keyHandEdited = ref(false)
const { handleSubmit, setFieldValue, values, errors, isSubmitting } = useForm({
  validationSchema: toTypedSchema(createProjectSchema(t)),
  initialValues: { name: '', slug: '', key: '', description: '' },
})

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
const router = useRouter()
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
})
</script>
