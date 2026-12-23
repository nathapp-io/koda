<script setup lang="ts">
import { computed } from 'vue'
import type { ThreadHandoffBody } from '~/lib/thread-handoff-form'
import type { ChatMessageDto, ThreadDetailDto } from '~/lib/thread-types'
import type { ThreadFlowStatus } from '~/lib/thread-flow-status'

/**
 * thread-grow-in-place US-014: one row per worktree of the thread.
 *
 * A REPO thread has exactly one worktree, a PROJECT thread none to many (at most one per repository of its project),
 * a WORKSPACE thread never any — so a thread with no worktree renders nothing here and offers no Publish, Discard,
 * Plan or Run. Each row owns its checkout's state and posts its own repository; the strip only forwards what the row
 * emitted, so the page's handlers stay the single place that calls the controller.
 */
const props = defineProps<{ thread: ThreadDetailDto; messages: ChatMessageDto[]; isCreator: boolean; slug: string; flowStatus?: ThreadFlowStatus | null; barRepoIds?: readonly string[] }>()
const emit = defineEmits<{
  (event: 'publish', payload: { repoId: string; openPr: boolean }): void
  (event: 'discard', payload: { repoId: string }): void
  (event: 'plan', body: ThreadHandoffBody & { repoId: string }): void
  (event: 'run', body: ThreadHandoffBody & { repoId: string }): void
}>()
const { t } = useI18n()
const worktrees = computed(() => props.thread.worktrees ?? [])
/**
 * With two or more worktrees the strip is capped (about two compact rows, more on a tall window) and scrolls inside
 * itself, so a growing PROJECT thread never pushes the transcript under the composer.
 */
const capped = computed(() => worktrees.value.length >= 2)
</script>

<template>
  <section
    v-if="worktrees.length > 0"
    :class="['flex shrink-0 flex-col gap-2', capped ? 'max-h-[max(9.5rem,18dvh)] overflow-y-auto pe-1 [scrollbar-width:thin] [scrollbar-color:hsl(var(--border))_transparent]' : '']" :aria-label="t('fleet.threads.worktrees.title')" data-testid="thread-worktree-strip">
    <FleetThreadsThreadWorktreeRow
      v-for="worktree in worktrees"
      :key="worktree.repoId"
      :thread="props.thread"
      :worktree="worktree"
      :messages="props.messages"
      :is-creator="props.isCreator"
      :slug="props.slug"
      :flow-status="props.flowStatus"
      :listed-in-bar="props.barRepoIds?.includes(worktree.repoId) ?? false"
      @publish="emit('publish', $event)"
      @discard="emit('discard', $event)"
      @plan="emit('plan', $event)"
      @run="emit('run', $event)"
    />
  </section>
</template>
