<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useProjectMocks, type ProjectMockFilter } from '~/composables/useProjectMocks'

/**
 * The ticket's active mocks. It renders nothing when there are none or the read fails or is refused: a
 * ticket page must not look broken because of mocks. Titles are untrusted and interpolated only.
 */
const props = defineProps<{ slug: string; ticketId: string }>()

const { t } = useI18n()
const filter = ref<ProjectMockFilter>({ status: 'active', approved: 'any', openComments: false, ticketId: props.ticketId })
const { items, load } = useProjectMocks(props.slug, filter)
onMounted(() => { void load() })

const rows = computed(() => items.value.map(item => ({
  ...item,
  to: `/${props.slug}/mocks/${encodeURIComponent(item.id)}?v=${item.latestVersion}`,
})))
const openCount = (n: number): string => t(n === 1 ? 'fleet.mocks.openCountOne' : 'fleet.mocks.openCountMany', { n })
</script>

<template>
  <section v-if="rows.length > 0" data-testid="ticket-mocks" class="space-y-2">
    <h2 class="text-sm font-medium text-muted-foreground">{{ t('fleet.mocks.list.title') }}</h2>
    <ul class="max-h-64 divide-y overflow-y-auto rounded-lg border text-sm">
      <li v-for="row in rows" :key="row.id">
        <NuxtLink :to="row.to" class="flex flex-wrap items-center gap-2 px-3 py-3 hover:bg-muted" data-testid="ticket-mock-row">
          <span class="min-w-0 flex-1 text-link [overflow-wrap:anywhere]">{{ row.title }}</span>
          <span class="rounded bg-muted px-1.5 py-0.5 text-xs">v{{ row.latestVersion }}</span>
          <span v-if="row.approvedVersion !== null" class="rounded border border-border px-1.5 py-0.5 text-xs">{{ t('fleet.mocks.approval.chip', { n: row.approvedVersion }) }}</span>
          <span v-if="row.openComments > 0" class="text-xs text-muted-foreground">{{ openCount(row.openComments) }}</span>
        </NuxtLink>
      </li>
    </ul>
  </section>
</template>
