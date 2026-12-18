<script setup lang="ts">
import { computed } from 'vue'
import { showDraftBanner, worktreeRemoved } from '~/lib/thread-handoff'
import type { ThreadHandoffBody } from '~/lib/thread-handoff-form'
import type { ChatMessageDto, ThreadDetailDto, ThreadWorktreeDto } from '~/lib/thread-types'

/**
 * thread-grow-in-place US-014: one worktree's row — its repository, its `feat/<feature>` branch, how many files
 * write_doc touched since the last publish, its PR status, its stale banner and its own Publish, Discard, Plan and Run.
 *
 * Every action this row emits carries its repository (`repoId`, the FleetRepo id), never the ThreadWorktree row id:
 * the API resolves the worktree from the repository it was given. The repository name, branch and PR link are
 * interpolated text (`{{ }}`), never markup.
 *
 * worktree-cleanup US-009: two more states live here. A live worktree the API marks `unpublished` shows a "Draft not
 * published" banner while no thread job is active (the banner adds a warning; it changes no action's eligibility). A
 * worktree the runner reported removed names why it went and offers no action at all.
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
/** worktree-cleanup US-009: a removed row names why it went; an absent reason reads as the idle-TTL removal. */
const removedNotice = computed(() => t(`fleet.threads.worktrees.removed.${props.worktree.removedReason === 'pr_done' ? 'prDone' : 'idle'}`))
function onPublish(payload: { openPr: boolean }): void { emit('publish', { repoId: props.worktree.repoId, openPr: payload.openPr }) }
function onDiscard(): void { emit('discard', { repoId: props.worktree.repoId }) }
function onPlan(body: ThreadHandoffBody): void { emit('plan', { ...body, repoId: props.worktree.repoId }) }
function onRun(body: ThreadHandoffBody): void { emit('run', { ...body, repoId: props.worktree.repoId }) }
</script>

<template>
  <!-- Compact: one line (repository, branch, files, PR status, actions); banners wrap onto their own full-width line. -->
  <section class="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-border bg-card px-3 py-2" data-testid="thread-worktree-row" :data-repo-id="props.worktree.repoId">
    <header class="flex flex-wrap items-center gap-2 text-sm">
      <span class="font-medium" data-testid="thread-worktree-repo">{{ repoLabel }}</span>
      <code class="rounded bg-muted px-1.5 py-0.5 text-xs" data-testid="thread-worktree-branch">{{ t('fleet.threads.worktrees.branch', { feature: props.worktree.feature }) }}</code>
      <span class="text-xs text-muted-foreground" data-testid="thread-worktree-written">{{ t('fleet.threads.worktrees.writtenFiles', { count: props.worktree.writtenPaths.length }) }}</span>
      <!-- worktree-cleanup US-009: a removed worktree says why it went and offers nothing to act on. -->
      <span v-if="worktreeRemoved(props.worktree)" class="text-xs text-muted-foreground" data-testid="thread-worktree-removed">{{ removedNotice }}</span>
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
    <!-- worktree-cleanup US-009: unpublished work on an idle thread; the row's own Publish and Discard stay. -->
    <section v-if="showDraftBanner(props.thread, props.worktree)" class="basis-full rounded-md border border-border bg-muted px-3 py-2" data-testid="thread-draft-banner">
      <p class="text-sm font-medium">{{ t('fleet.threads.worktrees.draft.title') }}</p>
      <p class="text-xs text-muted-foreground">{{ t('fleet.threads.worktrees.draft.body') }}</p>
    </section>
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
