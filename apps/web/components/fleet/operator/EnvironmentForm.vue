<template>
  <Dialog :open="true" @update:open="onOpenChange">
    <DialogContent class="min-w-0 w-[calc(100vw-2rem)] max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-[520px]">
      <DialogHeader>
        <DialogTitle>{{ environment ? t('fleet.operator.environments.form.editTitle') : t('fleet.operator.environments.form.createTitle') }}</DialogTitle>
      </DialogHeader>

      <form class="space-y-4" data-testid="fleet-environment-form" @submit="onSubmit">
        <div v-if="creating" class="space-y-2">
          <FormField v-slot="{ componentField }" name="repoId">
            <FormItem>
              <FormLabel>{{ t('fleet.operator.environments.form.repository') }}</FormLabel>
              <FormControl>
                <FleetNativeSelect v-bind="componentField" :options="repoOptions" testid="fleet-environment-form-repo" />
              </FormControl>
              <p v-if="errors.repoId" role="alert" class="text-sm text-status-rejected" data-testid="fleet-environment-form-repo-error">{{ errors.repoId }}</p>
            </FormItem>
          </FormField>
          <!-- A create cannot be sent until the repositories are known: which one it belongs to is a choice. -->
          <p v-if="reposError" role="alert" class="text-sm text-status-rejected" data-testid="fleet-environment-form-repos-error">{{ reposError }}</p>
          <p v-else-if="noRepos" class="text-sm text-muted-foreground" data-testid="fleet-environment-form-no-repos">{{ t('fleet.operator.environments.form.noRepos') }}</p>
        </div>

        <FormField v-slot="{ componentField }" name="name">
          <FormItem>
            <FormLabel>{{ t('fleet.operator.environments.form.name') }}</FormLabel>
            <FormControl>
              <Input v-bind="componentField" data-testid="fleet-environment-form-name" autocomplete="off" />
            </FormControl>
            <p v-if="errors.name" role="alert" class="text-sm text-status-rejected" data-testid="fleet-environment-form-name-error">{{ errors.name }}</p>
          </FormItem>
        </FormField>

        <FormField v-slot="{ componentField }" name="url">
          <FormItem>
            <FormLabel>{{ t('fleet.operator.environments.form.address') }}</FormLabel>
            <FormControl>
              <Input v-bind="componentField" data-testid="fleet-environment-form-url" autocomplete="off" />
            </FormControl>
            <p class="text-xs text-muted-foreground" data-testid="fleet-environment-form-url-hint">{{ t('fleet.operator.environments.form.addressHint') }}</p>
            <p v-if="errors.url" role="alert" class="text-sm text-status-rejected" data-testid="fleet-environment-form-url-error">{{ errors.url }}</p>
          </FormItem>
        </FormField>

        <FormField v-slot="{ componentField }" name="versionField">
          <FormItem>
            <FormLabel>{{ t('fleet.operator.environments.form.versionField') }}</FormLabel>
            <FormControl>
              <Input v-bind="componentField" data-testid="fleet-environment-form-field" autocomplete="off" />
            </FormControl>
            <p class="text-xs text-muted-foreground" data-testid="fleet-environment-form-field-hint">{{ t('fleet.operator.environments.form.versionFieldHint') }}</p>
            <p v-if="errors.versionField" role="alert" class="text-sm text-status-rejected" data-testid="fleet-environment-form-field-error">{{ errors.versionField }}</p>
          </FormItem>
        </FormField>

        <div class="flex justify-end gap-2">
          <Button type="button" variant="outline" data-testid="fleet-environment-form-cancel" @click="emit('close')">{{ t('common.cancel') }}</Button>
          <Button type="submit" data-testid="fleet-environment-form-submit" :disabled="busy || !canSubmit">{{ environment ? t('fleet.operator.environments.form.save') : t('fleet.operator.environments.form.submit') }}</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useForm } from 'vee-validate'
import * as z from 'zod'
import { extractApiError } from '~/composables/useApi'
import { useFleetRepos } from '~/composables/useFleetRepos'
import { loadAllRepoPages } from '~/lib/repo-pages'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import FleetNativeSelect from '~/components/fleet/NativeSelect.vue'
import {
  ENVIRONMENT_NAME_MAX, VERSION_FIELD_DEFAULT, environmentPatch, installableRepos, isEnvironmentUrl,
  isValidVersionField, repoLabel,
} from '~/lib/fleet-environment-types'
import type { FleetEnvironmentDto, FleetEnvironmentFormSubmit } from '~/lib/fleet-environment-types'

/**
 * US-011: the environment form (the model of `HeartbeatForm.vue`) — the repository, the name, the
 * address and the field of the answer that carries the version.
 *
 * The repository is asked for on a create only, out of the GitHub repositories with an App
 * installation among those `useFleetRepos` lists: the API refuses any other one with 422
 * `github app required`. An edit offers no repository (the API's patch has no `repoId`) and sends
 * only the fields the person changed. When the repositories cannot be listed, a create shows that
 * refusal and cannot be submitted, because the repository it needs is unknown.
 *
 * The form only validates and emits: the section owns the write and its toast, so a failed write
 * keeps what was typed here (the caller keeps this form mounted). `busy` says a write this form
 * asked for is still out, so a second click cannot send a second create.
 */
const props = withDefaults(defineProps<{ environment: FleetEnvironmentDto | null; busy?: boolean }>(), { busy: false })
const emit = defineEmits<{ (e: 'submit', payload: FleetEnvironmentFormSubmit): void; (e: 'close'): void }>()

const { t } = useI18n()

const creating = computed(() => props.environment === null)

const { repos, hasMore, load, loadMore } = useFleetRepos()
/** The refusal of `GET /fleet/repos`, or '' while the listing succeeded (or is not needed). */
const reposError = ref('')
/** Whether the repository listing has answered; a create waits for it before it may be sent. */
const reposLoaded = ref(false)

/** The repositories a new environment may belong to: GitHub ones with an App installation. */
const eligible = computed(() => installableRepos(repos.value))

const repoOptions = computed(() => eligible.value.map((repo) => ({ value: repo.id, label: repoLabel(repo) })))

/** A create with no repository to choose from — the listing said so, or it holds no eligible one. */
const noRepos = computed(() => creating.value && reposLoaded.value && reposError.value === '' && eligible.value.length === 0)

/** A create needs the repository listing; an edit asks for no repository at all. */
const canSubmit = computed(() => {
  if (!creating.value) return true
  return reposLoaded.value && reposError.value === '' && eligible.value.length > 0
})

function initialValues(): Record<string, string> {
  const environment = props.environment
  if (environment === null) {
    return { repoId: '', name: '', url: '', versionField: VERSION_FIELD_DEFAULT }
  }
  return { repoId: environment.repoId, name: environment.name, url: environment.url, versionField: environment.versionField }
}

const initial = initialValues()

const schema = computed(() => toTypedSchema(z.object({
  repoId: z.string(),
  name: z.string(),
  url: z.string(),
  versionField: z.string(),
}).superRefine((values, ctx) => {
  if (creating.value && values.repoId.trim() === '' && reposError.value === '') {
    ctx.addIssue({ code: 'custom', path: ['repoId'], message: t('fleet.operator.environments.form.repoRequired') })
  }
  const name = values.name.trim()
  if (name.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['name'], message: t('fleet.operator.environments.form.nameRequired') })
  } else if (name.length > ENVIRONMENT_NAME_MAX) {
    ctx.addIssue({ code: 'custom', path: ['name'], message: t('fleet.operator.environments.form.nameTooLong') })
  }
  const url = values.url.trim()
  if (url.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['url'], message: t('fleet.operator.environments.form.urlRequired') })
  } else if (!isEnvironmentUrl(url)) {
    ctx.addIssue({ code: 'custom', path: ['url'], message: t('fleet.operator.environments.form.urlInvalid') })
  }
  const field = values.versionField.trim()
  if (field.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['versionField'], message: t('fleet.operator.environments.form.versionFieldRequired') })
  } else if (!isValidVersionField(field)) {
    ctx.addIssue({ code: 'custom', path: ['versionField'], message: t('fleet.operator.environments.form.versionFieldInvalid') })
  }
})))

const { handleSubmit, errors, setFieldValue } = useForm({
  validationSchema: schema,
  initialValues: initial,
})

/**
 * The list of repositories is read only when one has to be chosen, so an edit never asks for it and
 * still works when `GET /fleet/repos` is refused. It is read to the end of the list, not just the
 * first page: an eligible repository on a later page must be selectable, and only a complete read
 * can say that the installation has no eligible repository at all. The first eligible repository is
 * chosen for the person, as the mock's picker opens on `acme/web`.
 */
onMounted(async () => {
  if (!creating.value) return
  try {
    await loadAllRepoPages({ hasMore, load, loadMore })
    reposLoaded.value = true
    const first = eligible.value[0]
    if (first !== undefined) setFieldValue('repoId', first.id)
  } catch (err: unknown) {
    reposError.value = extractApiError(err)
  }
})

const onSubmit = handleSubmit((values) => {
  if (!canSubmit.value) return
  const name = values.name.trim()
  const url = values.url.trim()
  const versionField = values.versionField.trim()
  const stored = props.environment
  if (stored === null) {
    emit('submit', { id: null, values: { repoId: values.repoId.trim(), name, url, versionField } })
    return
  }
  emit('submit', { id: stored.id, values: environmentPatch(stored, { name, url, versionField }) })
})

function onOpenChange(value: boolean): void {
  if (!value) emit('close')
}
</script>
