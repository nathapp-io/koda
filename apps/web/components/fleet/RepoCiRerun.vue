<template>
  <div class="flex flex-wrap items-center gap-2">
    <Switch
      :checked="repo.ciRerun === true"
      :disabled="!permitted || saving"
      :aria-label="t('fleet.repos.ciRerun.label')"
      :aria-describedby="hintId"
      @update:checked="toggle"
    />
    <span class="whitespace-nowrap text-xs" aria-hidden="true">{{ t('fleet.repos.ciRerun.label') }}</span>
    <button
      type="button"
      class="inline-flex h-5 w-5 items-center justify-center rounded-full border border-border text-[10px] text-muted-foreground hover:bg-muted"
      :aria-expanded="hintOpen"
      :aria-controls="hintId"
      :aria-label="t('fleet.repos.hintToggle')"
      @click="hintOpen = !hintOpen"
    >?</button>
    <span :id="hintId" :class="hintOpen ? 'basis-full text-xs text-muted-foreground' : 'sr-only'">{{ t('fleet.repos.ciRerun.hint') }}</span>
    <p v-if="notice" class="text-xs text-muted-foreground">{{ notice }}</p>
    <p v-if="error" role="alert" class="text-xs text-muted-foreground">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useFleetRepos } from '~/composables/useFleetRepos'
import type { FleetRepo } from '~/lib/fleet-types'

// `allowed` is a Boolean prop, and Vue casts an omitted Boolean prop to false unless the declaration
// carries a default: an explicit `undefined` default keeps an absent prop undefined, so the fallback to
// the global permission is reached on the page that renders the switch without passing one.
const props = withDefaults(defineProps<{ allowed?: boolean; commit?: (repo: FleetRepo) => void; repo: FleetRepo }>(), {
  allowed: undefined,
})
const emit = defineEmits<{ (e: 'saved', repo: FleetRepo): void }>()
const commit = props.commit ?? ((repo: FleetRepo) => emit('saved', repo))
const { t } = useI18n()
const { permissions } = useGlobalPermissions()
const permitted = computed(() => props.allowed ?? permissions.value.has('fleet.repo.ci.rerun'))
const hintId = computed(() => `fleet-repo-ci-rerun-hint-${props.repo.id}`)
const hintOpen = ref(false)
const { setCiRerun } = useFleetRepos()
const saving = ref(false)
const notice = ref('')
const error = ref('')

async function toggle(value: boolean): Promise<void> {
  saving.value = true
  notice.value = ''
  error.value = ''
  try {
    const result = await setCiRerun(props.repo.id, { enabled: value })
    if (result.kind === 'pending') notice.value = t('fleet.repos.ciRerun.pending')
    else commit(result.repo)
  } catch (err: unknown) {
    error.value = extractApiError(err)
  } finally {
    saving.value = false
  }
}
</script>
