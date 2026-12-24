<script setup lang="ts">
import { ref } from 'vue'
import FleetThreadsThreadMocksList from '~/components/fleet/threads/ThreadMocksList.vue'
import type { MockDto } from '~/lib/mock-types'

/** The thread's mocks on a page with no side panel: a block that opens to the list, absent while there are none. */
const props = defineProps<{
  viewer: (id: string, version: number) => string
  approval: boolean
  mocks: MockDto[]
}>()
const { t } = useI18n()
const expanded = ref(false)
</script>

<template>
  <section v-if="props.mocks.length" class="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs" data-testid="thread-mocks-panel">
    <button
      type="button"
      class="flex min-h-8 w-full items-center text-left font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid="thread-mocks-toggle"
      :aria-expanded="expanded ? 'true' : 'false'"
      @click="expanded = !expanded"
    >
      {{ t('fleet.mocks.tabCount', { count: props.mocks.length }) }}
    </button>
    <div v-if="expanded" class="mt-1 max-h-48 overflow-y-auto">
      <FleetThreadsThreadMocksList :viewer="props.viewer" :approval="props.approval" :mocks="props.mocks" />
    </div>
  </section>
</template>
