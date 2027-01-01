<template>
  <div class="space-y-2">
    <div class="flex flex-wrap items-center gap-2">
      <Switch :checked="repo.releaseWatch === true" :disabled="!permitted || saving" :aria-label="t('fleet.repos.releaseWatch.label')" @update:checked="toggle" />
      <span class="text-xs">{{ t('fleet.repos.releaseWatch.label') }}</span>
    </div>
    <p class="text-xs text-muted-foreground">{{ t('fleet.repos.releaseWatch.hint') }}</p>
    <div v-if="repo.releaseWatch" class="flex flex-wrap items-center gap-2">
      <label :for="daysId" class="text-xs">{{ t('fleet.repos.releaseWatch.days') }}</label>
      <input :id="daysId" :value="days" type="number" min="1" max="90" :disabled="!permitted || saving" class="h-8 w-20 rounded-md border border-input bg-background px-2 text-sm" @input="updateDays" />
      <Button size="sm" variant="outline" :disabled="!permitted || saving" @click="save">{{ t('common.save') }}</Button>
    </div>
    <p v-if="notice" role="status" class="text-xs text-muted-foreground">{{ notice }}</p>
    <p v-if="error" role="alert" class="text-xs text-status-rejected">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useFleetRepos } from '~/composables/useFleetRepos'
import type { FleetRepo } from '~/lib/fleet-types'

const props = withDefaults(defineProps<{ repo: FleetRepo; allowed?: boolean; commit?: (repo: FleetRepo) => void }>(), {
  allowed: undefined,
})
const emit = defineEmits<{ (e: 'saved', repo: FleetRepo): void }>()
const { t } = useI18n()
const { permissions } = useGlobalPermissions()
const permitted = computed(() => props.allowed ?? permissions.value.has('fleet.repo.release.watch'))
const days = ref(String(props.repo.releaseWatchDays ?? 7))
watch(
  [() => props.repo.releaseWatchDays, () => props.repo.releaseWatch],
  ([storedDays, enabled], [previousDays, previouslyEnabled]) => {
    if (storedDays !== previousDays || (enabled && !previouslyEnabled)) {
      days.value = String(storedDays ?? 7)
    }
  },
)
const daysId = computed(() => `fleet-repo-release-watch-days-${props.repo.id}`)
const saving = ref(false)
const notice = ref('')
const error = ref('')
const { setReleaseWatch } = useFleetRepos()
const commit = props.commit ?? ((repo: FleetRepo) => emit('saved', repo))

async function send(body: { enabled: boolean; days?: number }): Promise<void> {
  saving.value = true
  notice.value = ''
  error.value = ''
  try {
    const result = await setReleaseWatch(props.repo.id, body)
    if (result.kind === 'pending') notice.value = t('fleet.repos.releaseWatch.pending')
    else commit(result.repo)
  } catch (err: unknown) {
    error.value = extractApiError(err)
  } finally {
    saving.value = false
  }
}

function toggle(enabled: boolean): Promise<void> {
  return send({ enabled })
}

function updateDays(event: Event): void {
  days.value = (event.target as HTMLInputElement).value
}

function save(): Promise<void> {
  const value = Number(days.value)
  if (!Number.isInteger(value) || value < 1 || value > 90) {
    error.value = t('fleet.repos.releaseWatch.invalidDays')
    return Promise.resolve()
  }
  return send({ enabled: true, days: value })
}
</script>
