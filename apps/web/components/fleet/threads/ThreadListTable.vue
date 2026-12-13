<script setup lang="ts">
import { GitBranch, Lock, MessagesSquare } from 'lucide-vue-next'
import { costText, estimatedCostText, isUnmeteredThread, sessionLabel } from '~/lib/thread-view'
import { useLocalDates } from '~/lib/local-dates'
import type { ThreadListStatus } from '~/lib/thread-list'
import type { ThreadDto } from '~/lib/thread-types'

type HistoryRow = ThreadDto & { projectSlug?: string | null; projectName?: string | null }

const props = defineProps<{
  threads: HistoryRow[]
  /** R3-23: which tab these rows belong to (Active, Closed or Archived), for its empty state. */
  status: ThreadListStatus
  nameOf: (userId: string) => string | null
  /** The project whose threads these are; required unless `basePath` supplies the row-link prefix. */
  slug?: string
  /** The row-link prefix on the personal list (`/threads`); defaults to `/<slug>/threads` (S5b 1d). */
  basePath?: string
}>()

const i18n = useI18n()
const { t } = i18n
const dates = useLocalDates(i18n)

/**
 * R3-23: each tab words its own empty list, so an empty Closed tab never claims there are no active
 * threads. The keys live here rather than inline in the template so a new tab cannot forget one.
 */
const EMPTY_KEY: Record<ThreadListStatus, string> = {
  ACTIVE: 'fleet.threads.list.emptyActive',
  CLOSED: 'fleet.threads.list.emptyClosed',
  ARCHIVED: 'fleet.threads.list.emptyArchived',
}

const emptyKey = computed(() => EMPTY_KEY[props.status] ?? EMPTY_KEY.ACTIVE)

function creatorName(thread: ThreadDto): string {
  return thread.createdByName || props.nameOf(thread.createdById) || t('fleet.threads.list.unknownCreator')
}

function backendText(thread: ThreadDto): string {
  const agent = thread.backend.kind === 'acp' ? thread.backend.agent : thread.backend.kind
  return [agent, thread.backend.model ?? t('fleet.threads.picker.auto')].join(' · ')
}

function activityText(value: string | null | undefined): string {
  return value && Number.isFinite(new Date(value).getTime()) ? dates.dateTime(value) : '-'
}

// The hosting project of a personal thread is never a route or a sharing boundary.
function threadPath(thread: HistoryRow): string {
  const slug = thread.kind === 'WORKSPACE' ? null : (thread.projectSlug ?? props.slug)
  const base = slug ? `/${encodeURIComponent(slug)}/threads` : (props.basePath ?? '/threads')
  return `${base}/${encodeURIComponent(thread.id)}`
}

function scopeLabel(thread: HistoryRow): string {
  if (thread.kind === 'WORKSPACE') return t('fleet.threads.history.personal')
  const kind = thread.kind === 'PROJECT' ? t('fleet.threads.kind.project') : `feat/${thread.feature}`
  return [thread.projectName || thread.projectSlug || props.slug, kind].filter(Boolean).join(' · ')
}
</script>

<template>
  <div v-if="threads.length === 0" class="rounded-md border border-border px-4 py-10 text-center text-sm text-muted-foreground">
    {{ t(emptyKey) }}
  </div>
  <ul v-else class="divide-y divide-border border-y border-border text-sm">
    <li v-for="thread in threads" :key="thread.id" class="flex items-start gap-2 py-3 hover:bg-muted/30 sm:gap-3 sm:px-2">
      <span class="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg" aria-hidden="true"
        :class="thread.kind === 'WORKSPACE' ? 'bg-status-review/10 text-status-review' : thread.kind === 'REPO' ? 'bg-status-done/10 text-status-done' : 'bg-primary/10 text-link'"
      >
        <Lock v-if="thread.kind === 'WORKSPACE'" class="h-4 w-4" />
        <GitBranch v-else-if="thread.kind === 'REPO'" class="h-4 w-4" />
        <MessagesSquare v-else class="h-4 w-4" />
      </span>
      <div class="relative min-w-0 flex-1 sm:pr-40">
        <NuxtLink :to="threadPath(thread)" class="font-semibold hover:text-link hover:underline [overflow-wrap:anywhere]">{{ thread.title }}</NuxtLink>
        <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span data-testid="thread-list-scope" class="[overflow-wrap:anywhere]">{{ scopeLabel(thread) }}</span>
          <span v-if="thread.pendingApprovals?.length" class="rounded-full bg-status-review/10 px-2 py-0.5 font-medium text-status-review">{{ t('fleet.threads.history.approval') }}</span>
          <span v-else-if="thread.pendingQuestion" class="rounded-full bg-status-review/10 px-2 py-0.5 font-medium text-status-review">{{ t('fleet.threads.history.question') }}</span>
          <span v-else-if="sessionLabel(thread) !== 'none'" class="rounded-full bg-muted px-2 py-0.5">{{ t(`fleet.threads.session.${sessionLabel(thread)}`) }}</span>
        </div>
        <time class="mt-1 block text-xs text-muted-foreground sm:absolute sm:right-0 sm:top-1">{{ activityText(thread.lastActivityAt) }}</time>
        <details class="mt-1 text-xs text-muted-foreground">
          <summary class="w-fit cursor-pointer py-1 hover:text-foreground">{{ t('fleet.threads.history.details') }}</summary>
          <div class="grid gap-1 pt-1">
            <span v-if="thread.kind === 'WORKSPACE' && thread.homeProject" class="[overflow-wrap:anywhere]">{{ t('fleet.threads.history.host', { project: thread.homeProject.name }) }}</span>
            <span class="truncate" data-testid="thread-list-creator" :title="creatorName(thread)">{{ creatorName(thread) }}</span>
            <span class="truncate" data-testid="thread-list-backend" :title="backendText(thread)">{{ backendText(thread) }}</span>
            <div class="[overflow-wrap:anywhere]">
              <span class="mr-2">{{ t('fleet.threads.list.costCap') }}</span>
              <span
                v-if="isUnmeteredThread(thread) && estimatedCostText(thread) !== null"
                data-testid="thread-cost-estimate"
                :title="t('fleet.threads.detail.estimatedHint')"
              >{{ t('fleet.threads.detail.estimated', { amount: estimatedCostText(thread) }) }}</span>
              <span v-else-if="isUnmeteredThread(thread)" :title="t('fleet.threads.detail.unmeteredHint')">{{ t('fleet.threads.detail.unmetered') }}</span>
              <template v-else>{{ costText(thread) }}</template>
            </div>
          </div>
        </details>
      </div>
      <FleetThreadsThreadPinButton :to="threadPath(thread)" :title="thread.title" />
    </li>
  </ul>
</template>
