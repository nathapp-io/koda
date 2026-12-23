<script setup lang="ts">
import { computed } from 'vue'
import { useLocalDates } from '~/lib/local-dates'
import type { MockListItemDto } from '~/lib/mock-types'

/** The project's mocks: a table, and cards under `sm`. Titles and refs are untrusted and interpolated only. */
const props = defineProps<{ slug: string; items: MockListItemDto[] }>()

const i18n = useI18n()
const { t } = i18n
const dates = useLocalDates(i18n)

const rows = computed(() => props.items.map(item => ({
  ...item,
  to: `/${props.slug}/mocks/${encodeURIComponent(item.id)}?v=${item.latestVersion}`,
  threadTo: `/${props.slug}/threads/${encodeURIComponent(item.threadId)}`,
  ticketTo: item.ticketRef === null ? null : `/${props.slug}/tickets/${encodeURIComponent(item.ticketRef)}`,
  approved: item.approvedVersion === null ? '-' : `v${item.approvedVersion}`,
})))
</script>

<template>
  <div class="hidden sm:block">
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{{ t('fleet.mocks.list.column.title') }}</TableHead>
          <TableHead>{{ t('fleet.mocks.list.column.thread') }}</TableHead>
          <TableHead>{{ t('fleet.mocks.list.column.ticket') }}</TableHead>
          <TableHead>{{ t('fleet.mocks.list.column.latest') }}</TableHead>
          <TableHead>{{ t('fleet.mocks.list.column.approved') }}</TableHead>
          <TableHead>{{ t('fleet.mocks.list.column.openComments') }}</TableHead>
          <TableHead>{{ t('fleet.mocks.list.column.updated') }}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow v-for="row in rows" :key="row.id" data-testid="mock-list-row">
          <TableCell class="[overflow-wrap:anywhere]">
            <NuxtLink :to="row.to" class="font-semibold text-link hover:underline">{{ row.title }}</NuxtLink>
            <span v-if="row.status === 'ARCHIVED'" class="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs">{{ t('fleet.mocks.list.status.archived') }}</span>
          </TableCell>
          <TableCell class="[overflow-wrap:anywhere]">
            <NuxtLink :to="row.threadTo" class="hover:underline">{{ row.threadTitle }}</NuxtLink>
          </TableCell>
          <TableCell class="whitespace-nowrap">
            <NuxtLink v-if="row.ticketTo" :to="row.ticketTo" class="hover:underline">{{ row.ticketRef }}</NuxtLink>
            <span v-else class="text-muted-foreground">-</span>
          </TableCell>
          <TableCell>v{{ row.latestVersion }}</TableCell>
          <TableCell>{{ row.approved }}</TableCell>
          <TableCell class="tabular-nums">{{ row.openComments }}</TableCell>
          <TableCell class="text-xs text-muted-foreground">
            <time :datetime="row.updatedAt">{{ dates.dateTime(row.updatedAt) }}</time>
          </TableCell>
        </TableRow>
      </TableBody>
    </Table>
  </div>
  <ul class="space-y-2 sm:hidden">
    <li v-for="row in rows" :key="row.id" class="space-y-1 rounded-md border border-border p-3 text-sm [overflow-wrap:anywhere]" data-testid="mock-list-card">
      <NuxtLink :to="row.to" class="inline-flex min-h-11 items-center font-semibold text-link hover:underline">{{ row.title }}</NuxtLink>
      <span v-if="row.status === 'ARCHIVED'" class="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs">{{ t('fleet.mocks.list.status.archived') }}</span>
      <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        <dt class="text-muted-foreground">{{ t('fleet.mocks.list.column.thread') }}</dt>
        <dd><NuxtLink :to="row.threadTo" class="hover:underline">{{ row.threadTitle }}</NuxtLink></dd>
        <dt class="text-muted-foreground">{{ t('fleet.mocks.list.column.ticket') }}</dt>
        <dd>
          <NuxtLink v-if="row.ticketTo" :to="row.ticketTo" class="hover:underline">{{ row.ticketRef }}</NuxtLink>
          <span v-else>-</span>
        </dd>
        <dt class="text-muted-foreground">{{ t('fleet.mocks.list.column.latest') }}</dt>
        <dd>v{{ row.latestVersion }}</dd>
        <dt class="text-muted-foreground">{{ t('fleet.mocks.list.column.approved') }}</dt>
        <dd>{{ row.approved }}</dd>
        <dt class="text-muted-foreground">{{ t('fleet.mocks.list.column.openComments') }}</dt>
        <dd>{{ row.openComments }}</dd>
        <dt class="text-muted-foreground">{{ t('fleet.mocks.list.column.updated') }}</dt>
        <dd><time :datetime="row.updatedAt">{{ dates.dateTime(row.updatedAt) }}</time></dd>
      </dl>
    </li>
  </ul>
</template>
