<template>
  <div class="flex flex-wrap items-center gap-2">
    <Switch
      :checked="repo.fixTrustDetectedChecks"
      :disabled="!allowed || saving"
      :aria-label="t('fleet.repos.fixChecks.label')"
      :aria-describedby="hintId"
      @update:checked="toggle"
    />
    <!-- R3-36: a short visible label names the switch; the long hint is its description, opened on demand. -->
    <span class="whitespace-nowrap text-xs" aria-hidden="true">{{ t('fleet.repos.fixChecks.label') }}</span>
    <button
      type="button"
      class="inline-flex h-5 w-5 items-center justify-center rounded-full border border-border text-[10px] text-muted-foreground hover:bg-muted"
      :aria-expanded="hintOpen"
      :aria-controls="hintId"
      :aria-label="t('fleet.repos.hintToggle')"
      :data-testid="`${testId}-hint-toggle`"
      @click="hintOpen = !hintOpen"
    >?</button>
    <span :id="hintId" :class="hintOpen ? 'basis-full text-xs text-muted-foreground' : 'sr-only'" data-testid="fleet-repo-fix-checks-hint">{{ t('fleet.repos.fixChecks.hint') }}</span>
    <p v-if="notice" class="text-xs text-muted-foreground">{{ notice }}</p>
    <p v-if="error" role="alert" class="text-xs text-muted-foreground">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useFleetRepos } from '~/composables/useFleetRepos'
import type { FleetRepo } from '~/lib/fleet-types'

const props = defineProps<{ commit?: (repo: FleetRepo) => void; repo: FleetRepo }>()
const emit = defineEmits<{ (e: 'saved', repo: FleetRepo): void }>()
const commit = props.commit ?? ((repo: FleetRepo) => emit('saved', repo))
const { t } = useI18n()
const { permissions } = useGlobalPermissions()
const allowed = computed(() => permissions.value.has('fleet.repo.review.configure'))
const testId = 'fleet-repo-fix-checks'
const hintId = computed(() => `${testId}-hint-${props.repo.id}`)
const hintOpen = ref(false)
const { setFixChecks } = useFleetRepos()
const saving = ref(false)
const notice = ref('')
const error = ref('')

async function toggle(value: boolean): Promise<void> {
  saving.value = true
  notice.value = ''
  error.value = ''
  try {
    const result = await setFixChecks(props.repo.id, { trustDetectedChecks: value })
    if (result.kind === 'pending') notice.value = t('fleet.repos.fixChecks.pending')
    else commit(result.repo)
  } catch (err: unknown) {
    error.value = extractApiError(err)
  } finally {
    saving.value = false
  }
}
</script>
