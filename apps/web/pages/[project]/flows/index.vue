<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useFleetFlows } from '~/composables/useFleetFlows'
import { flowStateDotClass, flowStateKey, type FleetFlowPage } from '~/lib/fleet-flows'
import { formatUsd } from '~/lib/fleet-jobs'
import { useLocalDates } from '~/lib/local-dates'

definePageMeta({ layout: 'default' })
const route = useRoute()
const slug = route.params.project as string
const i18n = useI18n()
const { t } = i18n
const dates = useLocalDates(i18n)
const toast = useAppToast()
const flows = useFleetFlows(slug)
const result = ref<FleetFlowPage | null>(null)
const pending = ref(true)
const failed = ref(false)
const page = ref(1)
async function load(current: number): Promise<void> {
  pending.value = true
  try {
    result.value = await flows.list(current)
    page.value = current
    failed.value = false
  } catch (err: unknown) {
    result.value = null
    failed.value = true
    toast.error(extractApiError(err))
  } finally { pending.value = false }
}
onMounted(() => { void load(1) })
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('fleet.flows.list.title')" />
    <LoadingState v-if="pending && result === null" />
    <ErrorState v-else-if="failed" />
    <template v-else-if="result">
      <p v-if="result.records.length === 0" class="text-sm text-muted-foreground">{{ t('fleet.flows.list.empty') }}</p>
      <div v-else class="overflow-x-auto rounded-md border border-border">
        <table class="w-full text-left text-sm">
          <thead class="border-b border-border bg-muted/50 text-xs text-muted-foreground">
            <tr>
              <th class="px-3 py-2 text-left font-medium">{{ t('fleet.flows.list.state') }}</th>
              <th class="px-3 py-2 text-left font-medium">{{ t('fleet.flows.list.features') }}</th>
              <th class="px-3 py-2 text-left font-medium">{{ t('fleet.flows.list.spend') }}</th>
              <th class="px-3 py-2 text-left font-medium">{{ t('fleet.flows.list.createdAt') }}</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-border">
            <!-- R3-28: the first link stretches over the row, so the whole row is one click target. -->
            <tr v-for="flow in result.records" :key="flow.id" data-testid="fleet-flow-row" class="relative hover:bg-muted/40">
              <td class="px-3 py-2">
                <NuxtLink :to="`/${slug}/flows/${flow.id}`" :aria-label="t('fleet.flows.list.rowLabel', { state: flowStateKey(flow.state) ? t(flowStateKey(flow.state)!) : flow.state, features: flow.features.map(feature => feature.feature).join(', ') })" class="inline-flex min-h-11 items-center after:absolute after:inset-0 after:content-[''] sm:min-h-0">
                  <span class="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-border bg-card px-2 py-0.5 text-xs font-medium" data-testid="fleet-flow-state" :data-state="flow.state">
                    <span :class="['h-2 w-2 rounded-full', flowStateDotClass(flow.state)]" aria-hidden="true" />
                    {{ flowStateKey(flow.state) ? t(flowStateKey(flow.state)!) : flow.state }}
                  </span>
                </NuxtLink>
              </td>
              <td class="px-3 py-2">{{ flow.features.map(feature => feature.feature).join(', ') }}</td>
              <td class="whitespace-nowrap px-3 py-2 font-mono text-xs">{{ formatUsd(flow.spentUsd) }} / {{ formatUsd(flow.costCapUsd) }}</td>
              <td class="whitespace-nowrap px-3 py-2 text-muted-foreground"><time :datetime="flow.createdAt">{{ dates.dateTime(flow.createdAt) }}</time></td>
            </tr>
          </tbody>
        </table>
      </div>
      <nav class="flex items-center justify-end gap-3" :aria-label="t('fleet.flows.list.pagination')">
        <button
          type="button"
          data-testid="flows-prev"
          class="rounded-md border border-border bg-card px-3 py-1.5 text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          :disabled="!result.hasPrev || pending"
          @click="load(page - 1)"
        >{{ t('fleet.flows.list.previous') }}</button>
        <span class="text-sm text-muted-foreground" aria-live="polite">{{ t('fleet.flows.list.page', { page: result.current }) }}</span>
        <button
          type="button"
          data-testid="flows-next"
          class="rounded-md border border-border bg-card px-3 py-1.5 text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          :disabled="!result.hasNext || pending"
          @click="load(page + 1)"
        >{{ t('fleet.flows.list.next') }}</button>
      </nav>
    </template>
  </div>
</template>
