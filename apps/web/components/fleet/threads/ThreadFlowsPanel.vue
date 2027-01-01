<script setup lang="ts">
import { computed, onMounted, watch } from 'vue'
import { useThreadFlows } from '~/composables/useThreadFlows'
import { flowStateDotClass, flowStateKey, flowTitle } from '~/lib/fleet-flows'
import { formatUsd } from '~/lib/fleet-jobs'
import { useLocalDates } from '~/lib/local-dates'
const props = defineProps<{ slug: string; threadId: string; repoId?: string }>()
const { permissions } = useProjectPermissions(props.slug)
const { records, load, clear } = useThreadFlows(props.slug, props.threadId)
// The cached list is another viewer's if this viewer cannot read flows, so it is neither loaded nor shown.
const canRead = computed(() => permissions.value.has('fleet.flow.read'))
// A repository narrows the list to that repository's flows; absent, every flow of the thread shows.
const shown = computed(() => (props.repoId === undefined ? records.value : records.value.filter((flow) => flow.repoId === props.repoId)))
const i18n = useI18n()
const { t } = i18n
// US-006: the row says when the flow started, in the viewer's zone, the same way the flows page does.
const dates = useLocalDates(i18n)
/** The state's own words; a state this web has none for shows as the API spells it. */
const stateText = (state: string): string => {
  const key = flowStateKey(state)
  return key === null ? state : t(key)
}
// Permissions may hydrate after mount; the watch allows that late grant without issuing an unfiltered read.
watch(canRead, (allowed) => {
  if (allowed) void load()
  else clear()
})
onMounted(() => {
  if (canRead.value) void load()
  else clear()
})
</script>
<template>
  <section v-if="canRead && shown.length" class="space-y-2" data-testid="thread-flows-panel">
    <h2 class="text-sm font-medium">{{ t('fleet.flows.panel.title') }}</h2>
    <!-- US-006: a flow row in the style of the flows page: what the flow is about, its state, its spend and its start. -->
    <ul class="divide-y divide-border overflow-hidden rounded-md border border-border bg-card">
      <li
        v-for="flow in shown"
        :key="flow.id"
        class="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-sm"
        data-testid="thread-flow-row"
      >
        <NuxtLink :to="`/${slug}/flows/${flow.id}`" class="text-link hover:underline" data-testid="thread-flow-link">
          {{ flowTitle(flow) ?? stateText(flow.state) }}
        </NuxtLink>
        <span
          class="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-border bg-card px-2 py-0.5 text-xs font-medium"
          data-testid="thread-flow-state"
          :data-state="flow.state"
        >
          <span :class="['h-2 w-2 rounded-full', flowStateDotClass(flow.state)]" aria-hidden="true" />
          {{ stateText(flow.state) }}
        </span>
        <span class="ml-auto whitespace-nowrap font-mono text-xs">{{ formatUsd(flow.spentUsd) }} / {{ formatUsd(flow.costCapUsd) }}</span>
        <time :datetime="flow.createdAt" class="whitespace-nowrap text-xs text-muted-foreground" data-testid="thread-flow-created">{{ dates.dateTime(flow.createdAt) }}</time>
      </li>
    </ul>
  </section>
</template>
