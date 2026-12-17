<script setup lang="ts">
import { computed } from 'vue'
import type { ThreadHandoffBody } from '~/lib/thread-handoff-form'
import type { ChatMessageDto, ThreadDetailDto } from '~/lib/thread-types'

/**
 * thread-grow-in-place US-014: one row per worktree of the thread.
 *
 * A REPO thread has exactly one worktree, a PROJECT thread none to many (at most one per repository of its project),
 * a WORKSPACE thread never any — so a thread with no worktree renders nothing here and offers no Publish, Discard,
 * Plan or Run. Each row owns its checkout's state and posts its own repository; the strip only forwards what the row
 * emitted, so the page's handlers stay the single place that calls the controller.
 */
const props = defineProps<{ thread: ThreadDetailDto; messages: ChatMessageDto[]; isCreator: boolean; slug: string }>()
const emit = defineEmits<{
  (event: 'publish', payload: { repoId: string; openPr: boolean }): void
  (event: 'discard', payload: { repoId: string }): void
  (event: 'plan', body: ThreadHandoffBody & { repoId: string }): void
  (event: 'run', body: ThreadHandoffBody & { repoId: string }): void
}>()
const { t } = useI18n()
const worktrees = computed(() => props.thread.worktrees ?? [])
</script>

<template>
  <section v-if="worktrees.length > 0" class="flex shrink-0 flex-col gap-2" :aria-label="t('fleet.threads.worktrees.title')" data-testid="thread-worktree-strip">
    <FleetThreadsThreadWorktreeRow
      v-for="worktree in worktrees"
      :key="worktree.repoId"
      :thread="props.thread"
      :worktree="worktree"
      :messages="props.messages"
      :is-creator="props.isCreator"
      :slug="props.slug"
      @publish="emit('publish', $event)"
      @discard="emit('discard', $event)"
      @plan="emit('plan', $event)"
      @run="emit('run', $event)"
    />
  </section>
</template>
