<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { extractApiError, useApi } from '~/composables/useApi'
import { pendingApproval } from '~/lib/approval-requests'
import { apiPath } from '~/lib/api-path'
import { bundleBarState, bundleBody, bundleTotal } from '~/lib/thread-flow-bundle'
import { panelWorktrees } from '~/lib/thread-spec-panel'
import { defaultFlowRoles } from '~/lib/fleet-flow-start-defaults'
import type { ThreadDetailDto, ThreadWorktreeDto } from '~/lib/thread-types'

const props = defineProps<{
  slug: string
  thread: ThreadDetailDto
  publish: (repoId: string, openPr?: boolean) => Promise<unknown>
}>()
const { t } = useI18n()
const { $api } = useApi()
const caps = reactive<Record<string, number>>({})
const busy = ref(false)
const error = ref('')
const waiting = ref(false)
const worktrees = computed(() => panelWorktrees(props.thread))
const step = computed(() => bundleBarState(worktrees.value))
const total = computed(() => bundleTotal(worktrees.value.map(worktree => caps[worktree.repoId] ?? 10)))
const unpublished = (worktree: ThreadWorktreeDto) => worktree.writtenPaths.length > 0 || worktree.publishedSha === null || (worktree.latestSpecSha256 != null && worktree.latestSpecSha256 !== worktree.publishedSpecSha256)
watch(worktrees, (rows) => {
  for (const worktree of rows) caps[worktree.repoId] ??= 10
}, { immediate: true })

async function submit(): Promise<void> {
  error.value = ''
  waiting.value = false
  busy.value = true
  try {
    if (step.value === 'publish') {
      for (const worktree of worktrees.value.filter(unpublished)) {
        const result = await props.publish(worktree.repoId)
        if (result !== null && typeof result === 'object' && 'ok' in result && result.ok === false) {
          throw ('error' in result ? result.error : new Error(t('fleet.threads.specPanel.bar.publishFailed')))
        }
      }
      return
    }
    const body = bundleBody(worktrees.value, caps, defaultFlowRoles(props.thread))
    const result = await $api.post<unknown>(apiPath`/projects/${props.slug}/threads/${props.thread.id}/flow-bundles`, body)
    waiting.value = pendingApproval(result, 'fleet.flow.start')
  }
  catch (cause) {
    error.value = extractApiError(cause)
  }
  finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="flex flex-col gap-2 border-t border-border pt-3" data-testid="thread-spec-approval-bar">
    <div v-for="worktree in worktrees" :key="worktree.repoId" class="flex flex-wrap items-center justify-between gap-2 text-xs">
      <div><span class="font-medium">{{ worktree.repo ?? worktree.repoId }}</span><span class="ms-2 text-muted-foreground">feat/{{ worktree.feature }}</span></div>
      <label class="flex items-center gap-2">{{ t('fleet.threads.specPanel.bar.cap') }}
        <input :value="caps[worktree.repoId] ?? 10" type="number" min="0" step="0.01" :aria-label="t('fleet.threads.specPanel.bar.capFor', { repo: worktree.repo ?? worktree.repoId })" class="w-24 rounded border border-input bg-background px-2 py-1" @input="caps[worktree.repoId] = Number(($event.target as HTMLInputElement).value)" />
      </label>
    </div>
    <p class="text-xs text-muted-foreground" data-testid="bundle-total">{{ t('fleet.threads.specPanel.bar.total', { total }) }}</p>
    <p v-if="error" role="alert" data-testid="bundle-error">{{ error }}</p>
    <p v-if="waiting" role="status" data-testid="bundle-waiting">{{ t('fleet.threads.specPanel.bar.waiting') }}</p>
    <Button type="button" :disabled="busy || worktrees.length === 0" data-testid="bundle-action" @click="submit">
      {{ step === 'publish' ? t('fleet.threads.specPanel.bar.publish') : t('fleet.threads.specPanel.bar.start') }}
    </Button>
  </section>
</template>
