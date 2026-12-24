<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import type { MockTargetRepo } from '~/composables/useMockRights'

/**
 * Which repositories of the thread the mock is published to; no choice is the default. Only live worktrees are
 * listed, so a stored id that is no longer live is dropped by saving. Repository names are interpolated only.
 */
const props = defineProps<{
  repos: MockTargetRepo[]
  /** The stored choice of the mock. */
  targetRepoIds: string[]
  busy: boolean
  /** The message of the last refusal. */
  error: string | null
}>()
const emit = defineEmits<{ save: [repoIds: string[]]; cancel: [] }>()

const { t } = useI18n()
const groupId = useId()
const chosen = ref(props.repos.map(repo => repo.repoId).filter(id => props.targetRepoIds.includes(id)))
const gone = computed(() =>
  props.targetRepoIds.length > 0 && !props.repos.some(repo => props.targetRepoIds.includes(repo.repoId)))

/** A chosen repository left the list: nothing is saved until the person has chosen again. */
const lost = ref(false)

/** A repository that left the list is no longer chosen; the other choices stay. */
watch(() => props.repos, (repos) => {
  const kept = chosen.value.filter(id => repos.some(repo => repo.repoId === id))
  if (kept.length < chosen.value.length) lost.value = true
  chosen.value = kept
})

const confirmChoice = (): void => { lost.value = false }
const useDefault = (): void => { chosen.value = [] }
const toggle = (repoId: string, event: Event): void => {
  confirmChoice()
  const { checked } = event.target as HTMLInputElement
  chosen.value = checked ? [...chosen.value, repoId] : chosen.value.filter(id => id !== repoId)
}
/** In the order of the thread's worktrees, whatever the order of the clicks. */
const onSave = (): void => {
  if (lost.value) return
  emit('save', props.repos.map(repo => repo.repoId).filter(id => chosen.value.includes(id)))
}
</script>

<template>
  <Dialog :open="true" @update:open="(open: boolean) => { if (!open) emit('cancel') }">
    <DialogContent class="sm:max-w-[460px]">
      <DialogHeader>
        <DialogTitle>{{ t('fleet.mocks.targets.title') }}</DialogTitle>
      </DialogHeader>
      <form class="space-y-3" data-testid="mock-targets-form" @submit.prevent="onSave">
        <p v-if="gone" data-testid="mock-targets-gone" class="text-sm">{{ t('fleet.mocks.targets.gone') }}</p>
        <fieldset class="space-y-3">
          <legend class="sr-only">{{ t('fleet.mocks.targets.legend') }}</legend>
          <label class="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
            <input
              type="radio"
              :name="groupId"
              :checked="chosen.length === 0"
              :disabled="props.busy"
              data-testid="mock-targets-default"
              @change="useDefault"
              @click="confirmChoice"
            >
            {{ t('fleet.mocks.targets.default') }}
          </label>
          <div class="space-y-1">
            <label v-for="repo in props.repos" :key="repo.repoId" class="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
              <input
                type="checkbox"
                :checked="chosen.includes(repo.repoId)"
                :disabled="props.busy"
                :data-testid="`mock-target-${repo.repoId}`"
                @change="toggle(repo.repoId, $event)"
              >
              <span class="min-w-0 break-all">{{ repo.name }}</span>
            </label>
          </div>
        </fieldset>
        <p class="text-sm text-muted-foreground">{{ t('fleet.mocks.targets.explain') }}</p>
        <p class="text-sm text-muted-foreground">{{ t('fleet.mocks.targets.removal') }}</p>
        <div v-if="lost" class="space-y-2">
          <p role="status" class="text-sm" data-testid="mock-targets-lost">{{ t('fleet.mocks.targets.lost') }}</p>
          <Button type="button" variant="outline" size="sm" data-testid="mock-targets-keep" :disabled="props.busy" @click="confirmChoice">
            {{ t('fleet.mocks.targets.keep') }}
          </Button>
        </div>
        <p v-if="props.error" role="alert" class="text-sm text-status-rejected" data-testid="mock-targets-error">{{ props.error }}</p>
        <DialogFooter>
          <Button type="button" variant="outline" data-testid="mock-targets-cancel" @click="emit('cancel')">
            {{ t('common.cancel') }}
          </Button>
          <Button type="submit" data-testid="mock-targets-save" :disabled="props.busy || lost">
            {{ t('common.save') }}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
