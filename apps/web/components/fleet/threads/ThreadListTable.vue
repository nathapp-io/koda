<script setup lang="ts">
import { costText, estimatedCostText, isUnmeteredThread, sessionLabel } from '~/lib/thread-view'
import { useLocalDates } from '~/lib/local-dates'
import type { ThreadListStatus } from '~/lib/thread-list'
import type { ThreadDto } from '~/lib/thread-types'

const props = defineProps<{
  threads: ThreadDto[]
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

/** The backend as one line, the same text the cell shows; its full form is the cell's title when it truncates. */
function backendText(thread: ThreadDto): string {
  return thread.backend.model ? `${thread.backend.kind} · ${thread.backend.model}` : thread.backend.kind
}

function activityText(value: string | null | undefined): string {
  return value && Number.isFinite(new Date(value).getTime()) ? dates.dateTime(value) : '-'
}

/**
 * The prefix every row link starts with: `basePath` when given, else the project path (S5b 1d). Both props are
 * optional because a project table passes only `slug` and the personal list only `basePath`, so a caller that passes
 * neither gets the personal `/threads` links rather than the broken `//threads/<id>` (M3).
 */
const rowBase = computed(() => {
  if (props.basePath) return props.basePath
  return props.slug ? `/${props.slug}/threads` : '/threads'
})

/**
 * What the feature column shows for one row: a PROJECT thread shows its scope label and a
 * WORKSPACE thread shows its home project (it has no feature at all); a REPO thread shows
 * `feat/<feature>`.
 */
function featureLabel(thread: ThreadDto): string {
  if (thread.kind === 'PROJECT') return t('fleet.threads.kind.project')
  if (thread.kind === 'WORKSPACE') return thread.homeProject?.name ?? t('fleet.threads.kind.workspace')
  return `feat/${thread.feature}`
}
</script>

<template>
  <div v-if="threads.length === 0" class="rounded-md border border-border px-4 py-10 text-center text-sm text-muted-foreground">
    {{ t(emptyKey) }}
  </div>
  <div v-else class="overflow-x-auto rounded-md border border-border">
    <table class="w-full text-left text-sm max-md:block">
      <thead class="border-b border-border bg-muted/50 text-xs text-muted-foreground max-md:sr-only">
        <tr>
          <th class="px-3 py-2 font-medium">{{ t('fleet.threads.list.title') }}</th>
          <th class="px-3 py-2 font-medium">{{ t('fleet.threads.list.creator') }}</th>
          <th class="px-3 py-2 font-medium">{{ t('fleet.threads.list.feature') }}</th>
          <th class="px-3 py-2 font-medium">{{ t('fleet.threads.list.backend') }}</th>
          <th class="px-3 py-2 font-medium">{{ t('fleet.threads.list.session') }}</th>
          <th class="px-3 py-2 font-medium">{{ t('fleet.threads.list.lastActivity') }}</th>
          <th class="px-3 py-2 text-right font-medium">{{ t('fleet.threads.list.costCap') }}</th>
        </tr>
      </thead>
      <tbody class="divide-y divide-border max-md:block">
        <tr v-for="thread in threads" :key="thread.id" class="hover:bg-muted/30 max-md:grid max-md:grid-cols-2 max-md:items-center max-md:gap-x-2 max-md:gap-y-1 max-md:p-3 max-md:[&>td]:min-w-0 max-md:[&>td]:p-0">
          <td class="px-3 py-2 font-medium max-md:col-span-2 [overflow-wrap:anywhere]">
            <NuxtLink :to="`${rowBase}/${thread.id}`" class="text-link hover:underline max-md:block max-md:py-1">{{ thread.title }}</NuxtLink>
          </td>
          <td class="md:max-w-[10rem] px-3 py-2 text-muted-foreground max-md:text-xs">
            <span class="block truncate" data-testid="thread-list-creator" :title="creatorName(thread)">{{ creatorName(thread) }}</span>
          </td>
          <td class="px-3 py-2 font-mono text-xs max-md:text-right [overflow-wrap:anywhere]">{{ featureLabel(thread) }}</td>
          <td class="md:max-w-[12rem] px-3 py-2 max-md:col-span-2 max-md:text-xs max-md:text-muted-foreground">
            <span class="block truncate" data-testid="thread-list-backend" :title="backendText(thread)">{{ backendText(thread) }}</span>
          </td>
          <td class="px-3 py-2"><span class="rounded bg-muted px-1.5 py-0.5 text-xs">{{ t(`fleet.threads.session.${sessionLabel(thread)}`) }}</span></td>
          <td class="md:whitespace-nowrap px-3 py-2 text-muted-foreground max-md:col-span-2 max-md:row-start-5 max-md:text-xs">{{ activityText(thread.lastActivityAt) }}</td>
          <td class="md:whitespace-nowrap px-3 py-2 text-right font-mono text-xs [overflow-wrap:anywhere]">
            <span
              v-if="isUnmeteredThread(thread) && estimatedCostText(thread) !== null"
              data-testid="thread-cost-estimate"
              :title="t('fleet.threads.detail.estimatedHint')"
            >{{ t('fleet.threads.detail.estimated', { amount: estimatedCostText(thread) }) }}</span>
            <span v-else-if="isUnmeteredThread(thread)" :title="t('fleet.threads.detail.unmeteredHint')">{{ t('fleet.threads.detail.unmetered') }}</span>
            <template v-else>{{ costText(thread) }}</template>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
