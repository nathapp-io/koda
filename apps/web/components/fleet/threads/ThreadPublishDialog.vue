<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ThreadDetailDto } from '~/lib/thread-types'

const props = defineProps<{ open: boolean; paths: string[]; thread: ThreadDetailDto }>()
const emit = defineEmits<{ (event:'update:open', value:boolean):void; (event:'confirm', value:{openPr:boolean}):void }>()
const { t } = useI18n()
/**
 * pr-commands US-017 (PUBLISH-ENH-3): only a runner that reports `threadPublishPr` can open a draft PR, and the thread
 * detail says so through `publishPrSupported` (`null` when no runner is pinned). The switch starts on only for `true`:
 * a capability the page does not have is not defaulted to "yes", so publishing never promises a PR the runner cannot
 * create. A reloaded thread can change the answer under the open dialog, so the switch follows it.
 */
const supportsPr = computed(() => props.thread.publishPrSupported === true)
const openPr = ref(supportsPr.value)
const showOpenPr = computed(() => props.thread.kind === 'REPO' && (props.thread.mode === 'ask' || props.thread.mode === 'full'))
watch(supportsPr, (supported) => { openPr.value = supported })
/**
 * branch fix B8: the switch is locked off for two different reasons, and they are not the same answer. `false` means
 * the pinned runner reported no `threadPublishPr` capability (it is outdated); `null` means no runner is pinned at all
 * (`publishPrSupported` is null when the thread carries no runner), so nothing is known about a runner's version and
 * saying "it is outdated" would be false.
 */
const unsupportedReasonKey = computed(() => props.thread.publishPrSupported === false
  ? 'fleet.threads.handoff.publishDialog.openPrUnsupported'
  : 'fleet.threads.handoff.publishDialog.openPrNoRunner')
</script>
<template>
  <Dialog :open="props.open" @update:open="emit('update:open',$event)">
    <DialogContent v-if="props.open">
      <DialogHeader><DialogTitle>{{ t('fleet.threads.handoff.publishDialog.title') }}</DialogTitle></DialogHeader>
      <ul><li v-for="path in props.paths" :key="path" data-testid="thread-publish-path">{{ path }}</li></ul>
      <!-- An ask/full turn edits the worktree through the agent's own tools, so it has no write_doc paths to list. -->
      <p v-if="props.paths.length === 0" class="text-sm text-muted-foreground" data-testid="thread-publish-no-paths">{{ t('fleet.threads.handoff.publishDialog.noPaths') }}</p>
      <div v-if="showOpenPr" class="flex items-center gap-2">
        <Switch id="thread-publish-open-pr" data-testid="thread-publish-open-pr" :checked="openPr" :disabled="!supportsPr" @update:checked="openPr = $event" />
        <label id="thread-publish-open-pr-label" data-testid="thread-publish-open-pr-label" for="thread-publish-open-pr">{{ t(props.thread.prUrl ? 'fleet.threads.handoff.publishDialog.openPrExisting' : 'fleet.threads.handoff.publishDialog.openPr') }}</label>
      </div>
      <!-- The switch is locked off on a runner that cannot open a PR, or on none at all: say which, instead of leaving it silently dead. -->
      <p v-if="showOpenPr && !supportsPr" class="text-xs text-muted-foreground" data-testid="thread-publish-open-pr-reason">{{ t(unsupportedReasonKey) }}</p>
      <DialogFooter><Button type="button" data-testid="thread-publish-confirm" @click="emit('confirm', { openPr: showOpenPr && openPr })">{{ t('fleet.threads.handoff.publishDialog.confirm') }}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
</template>
