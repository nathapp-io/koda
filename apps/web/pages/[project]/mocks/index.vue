<script setup lang="ts">
import { computed, onMounted, watch } from 'vue'
import MockListTable from '~/components/fleet/mocks/MockListTable.vue'
import {
  MOCK_APPROVED_FILTERS,
  MOCK_STATUS_FILTERS,
  mockListFromQuery,
  mockListQuery,
  PROJECT_MOCKS_PAGE_SIZE,
  useProjectMocks,
  type ProjectMockFilter,
} from '~/composables/useProjectMocks'

/** The project's mocks. The filters and the page live in the URL; every action on a mock is in its viewer. */
definePageMeta({ layout: 'default' })

const route = useRoute()
const router = useRouter()
const slug = route.params.project as string
const { t } = useI18n()

const asked = computed(() => mockListFromQuery(route.query))
const filter = computed(() => asked.value.filter)
const { items, total, page, state, load, setPage } = useProjectMocks(slug, filter)

onMounted(() => { void setPage(asked.value.page) })
// A control, a shared link and Back/forward all arrive as a change of the URL.
watch(() => JSON.stringify(mockListQuery(filter.value, asked.value.page)), () => { void setPage(asked.value.page) })

const show = (next: ProjectMockFilter, nextPage = 1): void => {
  void router.replace({ query: mockListQuery(next, nextPage) })
}
const apply = (patch: Partial<ProjectMockFilter>): void => show({ ...filter.value, ...patch })

// The asked page holds nothing, so the list has shrunk since: start over.
watch(state, (value) => {
  if (value === 'ready' && items.value.length === 0 && page.value > 1) show(filter.value)
})

const statusOptions = computed(() => MOCK_STATUS_FILTERS.map(value => ({ value, label: t(`fleet.mocks.list.status.${value}`) })))
const approvedOptions = computed(() => MOCK_APPROVED_FILTERS.map(value => ({ value, label: t(`fleet.mocks.list.approval.${value}`) })))
const setStatus = (value: string): void => apply({ status: MOCK_STATUS_FILTERS.find(entry => entry === value) ?? 'active' })
const setApproved = (value: string): void => apply({ approved: MOCK_APPROVED_FILTERS.find(entry => entry === value) ?? 'any' })

const filtered = computed(() => Object.keys(mockListQuery(filter.value, 1)).length > 0)
const pages = computed(() => Math.max(1, Math.ceil(total.value / PROJECT_MOCKS_PAGE_SIZE)))
</script>

<template>
  <div class="space-y-5 max-sm:[&_button]:min-h-11 max-sm:[&_select]:min-h-11">
    <PageHeader :title="t('fleet.mocks.list.title')" />

    <p v-if="state === 'refused'" data-testid="mock-list-refused" class="py-12 text-center text-muted-foreground">
      {{ t('fleet.mocks.list.refused') }}
    </p>
    <template v-else>
      <div class="flex flex-wrap items-center gap-3">
        <div class="w-full sm:w-48">
          <FleetNativeSelect
            :model-value="filter.status"
            :options="statusOptions"
            :aria-label="t('fleet.mocks.list.statusFilter')"
            testid="mock-list-status"
            @update:model-value="setStatus"
          />
        </div>
        <div class="w-full sm:w-56">
          <FleetNativeSelect
            :model-value="filter.approved"
            :options="approvedOptions"
            :aria-label="t('fleet.mocks.list.approvalFilter')"
            testid="mock-list-approved"
            @update:model-value="setApproved"
          />
        </div>
        <Button
          type="button"
          data-testid="mock-list-open"
          :variant="filter.openComments ? 'default' : 'outline'"
          :aria-pressed="filter.openComments"
          @click="apply({ openComments: !filter.openComments })"
        >
          {{ t('fleet.mocks.list.openOnly') }}
        </Button>
      </div>

      <LoadingState v-if="state === 'loading'" />
      <ErrorState v-else-if="state === 'error'" @retry="load()" />
      <EmptyState v-else-if="items.length === 0" :message="t(filtered ? 'fleet.mocks.list.noMatches' : 'fleet.mocks.empty')" />
      <template v-else>
        <MockListTable :slug="slug" :items="items" />
        <div v-if="pages > 1" class="flex items-center justify-between text-sm text-muted-foreground">
          <span data-testid="mock-list-page">{{ t('fleet.mocks.list.pageOf', { page, pages }) }}</span>
          <div class="flex gap-2">
            <Button variant="outline" size="sm" data-testid="mock-list-prev" :disabled="page <= 1" @click="show(filter, page - 1)">
              {{ t('fleet.mocks.list.previous') }}
            </Button>
            <Button variant="outline" size="sm" data-testid="mock-list-next" :disabled="page >= pages" @click="show(filter, page + 1)">
              {{ t('fleet.mocks.list.next') }}
            </Button>
          </div>
        </div>
      </template>
    </template>
  </div>
</template>
