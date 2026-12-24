<script setup lang="ts">
import { useLocalDates } from '~/lib/local-dates'
import type { MockDto } from '~/lib/mock-types'

/** One link per mock of the thread, at its latest version. */
const props = defineProps<{
  viewer: (id: string, version: number) => string
  /** Whether a mock can be approved where these live. */
  approval: boolean
  mocks: MockDto[]
}>()
const i18n = useI18n()
const { t } = i18n
const dates = useLocalDates(i18n)
const openCount = (n: number): string => t(n === 1 ? 'fleet.mocks.openCountOne' : 'fleet.mocks.openCountMany', { n })
</script>

<template>
  <p v-if="props.mocks.length === 0" class="text-xs text-muted-foreground" data-testid="thread-mocks-empty">
    {{ t('fleet.mocks.empty') }}
  </p>
  <ul v-else class="space-y-2">
    <li v-for="mock in props.mocks" :key="mock.id">
      <NuxtLink
        :to="props.viewer(mock.id, mock.latestVersion)"
        class="block min-w-0 break-words rounded-md border border-border px-3 py-2 text-sm hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="thread-mock-row"
      >
        <span class="font-semibold">{{ mock.title }}</span>
        <span class="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs">v{{ mock.latestVersion }}</span>
        <span v-if="props.approval && mock.approvedVersion !== null" class="ml-2 rounded border border-border px-1.5 py-0.5 text-xs" data-testid="mock-approved-chip">{{ t('fleet.mocks.approval.chip', { n: mock.approvedVersion }) }}</span>
        <time class="block text-xs text-muted-foreground" :datetime="mock.updatedAt">{{ dates.dateTime(mock.updatedAt) }}</time>
        <span v-if="mock.openComments > 0" class="block text-xs text-muted-foreground">{{ openCount(mock.openComments) }}</span>
      </NuxtLink>
    </li>
  </ul>
</template>
