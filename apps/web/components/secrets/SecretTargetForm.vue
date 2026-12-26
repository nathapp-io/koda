<script setup lang="ts">
import { computed, ref } from 'vue'
import type { CiRepoChoice, CiTargetInput } from '~/lib/ci-targets'
import type { CiTargetFormError, CiTargetFormField } from '~/lib/secret-errors'

/** The add form of a CI target. It holds no secret value; the parent remounts it once a target is added. */
const props = defineProps<{
  secretName: string
  /** The repos inside the secret's scope. */
  repos: readonly CiRepoChoice[]
  /** The API's refusal of the last add. */
  error: CiTargetFormError | null
  /** A write is waiting for its proof or in flight. */
  locked: boolean
}>()
const emit = defineEmits<{ submit: [input: CiTargetInput, repo: string]; choose: [repoId: string] }>()

const { t } = useI18n()

const GITHUB_KINDS = ['GITHUB_REPO', 'GITHUB_ENVIRONMENT'] as const

const repoId = ref('')
const githubKind = ref<(typeof GITHUB_KINDS)[number]>('GITHUB_REPO')
const environment = ref('')
const name = ref('')
const protectedOnly = ref(true)
const localError = ref<CiTargetFormError | null>(null)

const chosen = computed(() => props.repos.find((repo) => repo.id === repoId.value))
const gitlab = computed(() => chosen.value?.provider === 'gitlab')
const kind = computed(() => (gitlab.value ? 'GITLAB_PROJECT' as const : githubKind.value))

/** Who on the forge can read the copy, always said, beside the choice that decides it. */
const audience = computed(() => {
  if (!chosen.value) return 'general'
  if (gitlab.value) return protectedOnly.value ? 'gitlabProtected' : 'gitlabOpen'
  return githubKind.value === 'GITHUB_REPO' ? 'githubRepository' : 'githubEnvironment'
})
/** The choices that leave the copy open to code on any branch. */
const exposed = computed(() => audience.value === 'githubRepository' || audience.value === 'gitlabOpen')

function errorOf(field: CiTargetFormField): string {
  if (localError.value?.field === field) return localError.value.message
  return props.error?.field === field ? props.error.message : ''
}
/** An error about a field that is not on screen shows at the top. */
const topError = computed(() => {
  const field = props.error?.field
  const shown = field === 'repoId' || field === 'name'
    || (field === 'kind' && chosen.value !== undefined && !gitlab.value)
    || (field === 'environment' && kind.value === 'GITHUB_ENVIRONMENT')
  return props.error && !shown ? props.error.message : ''
})
const describedBy = (...ids: Array<string | false>): string | undefined => ids.filter(Boolean).join(' ') || undefined
const invalid = (field: CiTargetFormField): 'true' | undefined => (errorOf(field) ? 'true' : undefined)

function problem(): CiTargetFormError | null {
  if (!chosen.value) return { field: 'repoId', message: t('secrets.ci.form.repoRequired') }
  if (kind.value === 'GITHUB_ENVIRONMENT' && environment.value.trim() === '') {
    return { field: 'environment', message: t('secrets.ci.form.environmentRequired') }
  }
  return null
}

function submit(): void {
  if (props.locked) return
  localError.value = problem()
  const repo = chosen.value
  if (localError.value || !repo) return
  emit('submit', {
    repoId: repo.id,
    kind: kind.value,
    ...(kind.value === 'GITHUB_ENVIRONMENT' ? { environment: environment.value } : {}),
    ...(name.value !== '' ? { name: name.value } : {}),
    ...(gitlab.value ? { protected: protectedOnly.value } : {}),
  }, repo.label)
}
</script>

<template>
  <form class="space-y-4 border-t border-border pt-4" aria-labelledby="ci-target-add-title" data-testid="ci-target-add-form" @submit.prevent="submit">
    <h3 id="ci-target-add-title" class="text-sm font-semibold">{{ t('secrets.ci.dialog.addTitle') }}</h3>
    <p v-if="topError" role="alert" class="text-sm text-status-rejected" data-testid="ci-target-form-error">{{ topError }}</p>
    <div class="space-y-2">
      <Label id="ci-target-repo-label">{{ t('secrets.ci.form.repo') }}</Label>
      <Select :model-value="repoId" data-testid="ci-target-repo" @update:model-value="(next: string) => { repoId = next; localError = null; emit('choose', next) }">
        <SelectTrigger
          id="ci-target-repo"
          class="max-sm:h-11"
          aria-labelledby="ci-target-repo-label"
          :aria-invalid="invalid('repoId')"
          :aria-describedby="describedBy(errorOf('repoId') !== '' && 'ci-target-repo-error')"
        >
          <SelectValue :placeholder="t('secrets.ci.form.choose')" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem v-for="repo in repos" :key="repo.id" :value="repo.id">{{ repo.label }}</SelectItem>
        </SelectContent>
      </Select>
      <p v-if="errorOf('repoId')" id="ci-target-repo-error" role="alert" class="text-sm text-status-rejected" data-testid="ci-target-error-repoId">{{ errorOf('repoId') }}</p>
    </div>
    <fieldset v-if="chosen && !gitlab" class="space-y-2" :aria-describedby="describedBy('ci-target-warning', errorOf('kind') !== '' && 'ci-target-kind-error')">
      <legend class="mb-2 text-sm font-medium">{{ t('secrets.ci.form.kind') }}</legend>
      <div class="flex flex-wrap gap-2">
        <Button
          v-for="option in GITHUB_KINDS"
          :key="option"
          type="button"
          class="max-sm:h-11"
          :variant="githubKind === option ? 'default' : 'outline'"
          :aria-pressed="githubKind === option"
          :data-testid="`ci-target-kind-${option}`"
          @click="githubKind = option; localError = null"
        >{{ t(`secrets.ci.form.kinds.${option}`) }}</Button>
      </div>
      <p v-if="errorOf('kind')" id="ci-target-kind-error" role="alert" class="text-sm text-status-rejected" data-testid="ci-target-error-kind">{{ errorOf('kind') }}</p>
    </fieldset>
    <label v-if="gitlab" class="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
      <input
        type="checkbox"
        :checked="protectedOnly"
        aria-describedby="ci-target-warning"
        data-testid="ci-target-protected"
        @change="protectedOnly = ($event.target as HTMLInputElement).checked"
      >
      {{ t('secrets.ci.form.protected') }}
    </label>
    <slot v-if="gitlab && chosen" name="gitlab" :repo="chosen" />
    <p id="ci-target-warning" :class="['text-sm', exposed ? 'text-priority-high' : 'text-muted-foreground']" data-testid="ci-target-warning">{{ t(`secrets.ci.form.audience.${audience}`) }}</p>
    <div v-if="chosen && kind === 'GITHUB_ENVIRONMENT'" class="space-y-2">
      <Label for="ci-target-environment">{{ t('secrets.ci.form.environment') }}</Label>
      <Input
        id="ci-target-environment"
        :model-value="environment"
        class="max-sm:h-11"
        autocomplete="off"
        :aria-invalid="invalid('environment')"
        :aria-describedby="describedBy(errorOf('environment') !== '' && 'ci-target-environment-error')"
        data-testid="ci-target-environment"
        @update:model-value="(next: string) => { environment = next; localError = null }"
      />
      <p v-if="errorOf('environment')" id="ci-target-environment-error" role="alert" class="text-sm text-status-rejected" data-testid="ci-target-error-environment">{{ errorOf('environment') }}</p>
    </div>
    <div class="space-y-2">
      <Label for="ci-target-name">{{ t('secrets.ci.form.name') }}</Label>
      <Input
        id="ci-target-name"
        :model-value="name"
        class="max-sm:h-11"
        autocomplete="off"
        :placeholder="secretName"
        :aria-invalid="invalid('name')"
        :aria-describedby="describedBy('ci-target-name-hint', errorOf('name') !== '' && 'ci-target-name-error')"
        data-testid="ci-target-name"
        @update:model-value="(next: string) => { name = next }"
      />
      <p id="ci-target-name-hint" class="text-xs text-muted-foreground">{{ t('secrets.ci.form.nameHint') }}</p>
      <p v-if="errorOf('name')" id="ci-target-name-error" role="alert" class="text-sm text-status-rejected" data-testid="ci-target-error-name">{{ errorOf('name') }}</p>
    </div>
    <div class="flex justify-end">
      <Button type="submit" class="max-sm:h-11" :disabled="locked" data-testid="ci-target-submit">{{ t('secrets.ci.form.submit') }}</Button>
    </div>
  </form>
</template>
