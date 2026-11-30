<script setup lang="ts">
import { usd } from '~/lib/fleet-analytics-format'
import { useLocalDates } from '~/lib/local-dates'
import type { StoryAnalyticsRowDto } from '~/lib/fleet-analytics-types'

/** Spec §5.2: most expensive / most-looping stories; each row opens its job. */
defineProps<{ slug: string; rows: readonly StoryAnalyticsRowDto[]; testid: string }>()
const i18n = useI18n()
const { t } = i18n
const dates = useLocalDates(i18n)
</script>

<template>
  <div class="overflow-x-auto">
    <table class="w-full text-sm" :data-testid="testid">
      <thead>
        <tr class="text-left text-muted-foreground">
          <th scope="col" class="whitespace-nowrap px-2 py-1 font-normal">{{ t('fleet.analytics.table.story') }}</th>
          <th scope="col" class="whitespace-nowrap px-2 py-1 text-right font-normal">{{ t('fleet.analytics.table.attempts') }}</th>
          <th scope="col" class="whitespace-nowrap px-2 py-1 font-normal">{{ t('fleet.analytics.table.firstPass') }}</th>
          <th scope="col" class="whitespace-nowrap px-2 py-1 text-right font-normal">{{ t('fleet.analytics.table.cost') }}</th>
          <th scope="col" class="whitespace-nowrap px-2 py-1 font-normal">{{ t('fleet.analytics.table.completed') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="`${row.jobId}:${row.leaseEpoch}:${row.storyId}`" :data-testid="`${testid}-row`">
          <td class="px-2 py-1">
            <!-- R3-34: the feature sits under the story id, so US-001 of two features reads apart; the id opens the job. -->
            <NuxtLink :to="`/${slug}/fleet/jobs/${row.jobId}`" class="font-mono text-xs text-link underline-offset-4 hover:underline">{{ row.storyId }}</NuxtLink>
            <span class="block break-all text-xs text-muted-foreground">{{ row.featureName }}</span>
          </td>
          <td class="px-2 py-1 text-right tabular-nums">{{ row.attempts }}</td>
          <td class="px-2 py-1">{{ row.firstPassSuccess ? t('fleet.analytics.table.yes') : t('fleet.analytics.table.no') }}</td>
          <td class="px-2 py-1 text-right tabular-nums">{{ usd(row.costUsd) }}</td>
          <td class="whitespace-nowrap px-2 py-1">{{ dates.dateTime(row.completedAt) }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
