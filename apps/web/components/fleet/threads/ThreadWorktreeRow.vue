<script setup lang="ts">
import { computed } from 'vue'
import type { ThreadHandoffBody } from '~/lib/thread-handoff-form'
import type { ChatMessageDto, ThreadDetailDto, ThreadWorktreeDto } from '~/lib/thread-types'

/**
 * thread-grow-in-place US-014: one worktree's row — its repository, its `feat/<feature>` branch, how many files
 * write_doc touched since the last publish, its PR status, its stale banner and its own Publish, Discard, Plan and Run.
 *
 * Every action this row emits carries its repository (`repoId`, the FleetRepo id), never the ThreadWorktree row id:
 * the API resolves the worktree from the repository it was given. The repository name, branch and PR link are
 * interpolated text (`{{ }}`), never markup.
 */
const props = defineProps<{ thread: ThreadDetailDto; worktree: ThreadWorktreeDto; messages: ChatMessageDto[]; isCreator: boolean; slug: string }>()
const emit = defineEmits<{
  (event: 'publish', payload: { repoId: string; openPr: boolean }): void
  (event: 'discard', payload: { repoId: string }): void
  (event: 'plan', body: ThreadHandoffBody & { repoId: string }): void
  (event: 'run', body: ThreadHandoffBody & { repoId: string }): void
}>()
const { t } = useI18n()
/** A row read without its repository names the repository id instead of rendering an empty label. */
const repoLabel = computed(() => props.worktree.repo ?? props.worktree.repoId)
/** Runner-written publish failure detail, plain text only (B4-D1). */
const prErrorDetail = computed(() => props.worktree.lastWrite?.kind === 'published' ? props.worktree.lastWrite.pr?.detail ?? null : null)
function onPublish(payload: { openPr: boolean }): void { emit('publish', { repoId: props.worktree.repoId, openPr: payload.openPr }) }
function onDiscard(): void { emit('discard', { repoId: props.worktree.repoId }) }
function onPlan(body: ThreadHandoffBody): void { emit('plan', { ...body, repoId: props.worktree.repoId }) }
function onRun(body: ThreadHandoffBody): void { emit('run', { ...body, repoId: props.worktree.repoId }) }
</script>

<template>
  <!-- Compact: one line (repository, branch, files, PR status, actions); the stale banner wraps onto its own line. -->
  <section class="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-border bg-card px-3 py-2" data-testid="thread-worktree-row" :data-repo-id="props.worktree.repoId">
    <header class="flex flex-wrap items-center gap-2 text-sm">
      <span class="font-medium" data-testid="thread-worktree-repo">{{ repoLabel }}</span>
      <code class="rounded bg-muted px-1.5 py-0.5 text-xs" data-testid="thread-worktree-branch">{{ t('fleet.threads.worktrees.branch', { feature: props.worktree.feature }) }}</code>
      <span class="text-xs text-muted-foreground" data-testid="thread-worktree-written">{{ t('fleet.threads.worktrees.writtenFiles', { count: props.worktree.writtenPaths.length }) }}</span>
    </header>
    <FleetThreadsThreadPrStatus
      :slug="props.slug"
      :pr-url="props.worktree.prUrl"
      :pr-number="props.worktree.prNumber"
      :pr-error="props.worktree.prError"
      :pr-error-detail="prErrorDetail"
      :pr-review-job-id="props.worktree.prReviewJobId"
      :pr-review-error="props.worktree.prReviewError"
    />
    <FleetThreadsThreadActionBar
      class="ms-auto"
      :thread="props.thread"
      :worktree="props.worktree"
      :messages="props.messages"
      :is-creator="props.isCreator"
      @publish="onPublish"
      @plan="onPlan"
      @run="onRun"
    />
    <FleetThreadsThreadStaleBanner
      class="basis-full"
      :thread="props.thread"
      :worktree="props.worktree"
      :messages="props.messages"
      :is-creator="props.isCreator"
      @discard="onDiscard"
    />
  </section>
</template>
