<template>
  <div class="flex flex-wrap items-center gap-2">
    <Switch
      :checked="repo.commentCommands"
      :disabled="!allowed || saving"
      :aria-label="t('fleet.repos.commentCommands.label')"
      @update:checked="toggle"
    />
    <span class="whitespace-nowrap text-xs" aria-hidden="true">{{ t('fleet.repos.commentCommands.label') }}</span>
    <span v-if="repo.commentCommands && repo.commentCommandsEnabledAt" class="text-xs text-muted-foreground">
      {{ t('fleet.repos.commentCommands.enabledAt', { date: enabledAtDate }) }}
    </span>
    <p class="basis-full text-xs text-muted-foreground">{{ t('fleet.repos.commentCommands.setup') }}</p>
    <p v-if="notice" class="basis-full text-xs text-muted-foreground" role="status">{{ notice }}</p>
    <p v-if="error" class="basis-full text-xs text-status-rejected" role="alert">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useFleetRepos } from '~/composables/useFleetRepos'
import type { FleetRepo } from '~/lib/fleet-types'

const props = defineProps<{ commit?: (repo: FleetRepo) => void; repo: FleetRepo }>()
const emit = defineEmits<{ (event: 'saved', repo: FleetRepo): void }>()
const commit = props.commit ?? ((repo: FleetRepo) => emit('saved', repo))
const { t } = useI18n()
const { permissions } = useGlobalPermissions()
const allowed = computed(() => permissions.value.has('fleet.repo.review.configure'))
const { setCommentCommands } = useFleetRepos()
const saving = ref(false)
const notice = ref('')
const error = ref('')
const enabledAtDate = computed(() => props.repo.commentCommandsEnabledAt
  ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(props.repo.commentCommandsEnabledAt))
  : '')

async function toggle(enabled: boolean): Promise<void> {
  saving.value = true
  notice.value = ''
  error.value = ''
  try {
    const result = await setCommentCommands(props.repo.id, { enabled })
    if (result.kind === 'pending') notice.value = t('fleet.repos.commentCommands.pending')
    else commit(result.repo)
  } catch (err: unknown) {
    error.value = extractApiError(err)
  } finally {
    saving.value = false
  }
}
</script>
