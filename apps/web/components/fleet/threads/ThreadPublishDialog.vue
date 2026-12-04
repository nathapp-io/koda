<script setup lang="ts">
import { computed, ref } from 'vue'
import type { ThreadDetailDto } from '~/lib/thread-types'

const props = defineProps<{ open: boolean; paths: string[]; thread: ThreadDetailDto }>()
const emit = defineEmits<{ (event:'update:open', value:boolean):void; (event:'confirm', value:{openPr:boolean}):void }>()
const { t } = useI18n()
const openPr = ref(true)
const showOpenPr = computed(() => props.thread.kind === 'REPO' && (props.thread.mode === 'ask' || props.thread.mode === 'full'))
</script>
<template>
  <Dialog :open="props.open" @update:open="emit('update:open',$event)">
    <DialogContent v-if="props.open">
      <DialogHeader><DialogTitle>{{ t('fleet.threads.handoff.publishDialog.title') }}</DialogTitle></DialogHeader>
      <ul><li v-for="path in props.paths" :key="path" data-testid="thread-publish-path">{{ path }}</li></ul>
      <!-- An ask/full turn edits the worktree through the agent's own tools, so it has no write_doc paths to list. -->
      <p v-if="props.paths.length === 0" class="text-sm text-muted-foreground" data-testid="thread-publish-no-paths">{{ t('fleet.threads.handoff.publishDialog.noPaths') }}</p>
      <div v-if="showOpenPr" class="flex items-center gap-2">
        <Switch id="thread-publish-open-pr" data-testid="thread-publish-open-pr" :checked="openPr" @update:checked="openPr = $event" />
        <label id="thread-publish-open-pr-label" data-testid="thread-publish-open-pr-label" for="thread-publish-open-pr">{{ t(props.thread.prUrl ? 'fleet.threads.handoff.publishDialog.openPrExisting' : 'fleet.threads.handoff.publishDialog.openPr') }}</label>
      </div>
      <DialogFooter><Button type="button" data-testid="thread-publish-confirm" @click="emit('confirm', { openPr: showOpenPr && openPr })">{{ t('fleet.threads.handoff.publishDialog.confirm') }}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
</template>
