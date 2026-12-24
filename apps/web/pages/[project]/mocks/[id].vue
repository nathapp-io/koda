<script setup lang="ts">
import { ref, type Ref } from 'vue'
import MockViewer from '~/components/fleet/mocks/MockViewer.vue'
import { useMockRights } from '~/composables/useMockRights'
import { projectMockApi } from '~/lib/mock-api'

/** One mock of the project, in the shared viewer. */
definePageMeta({ layout: 'default' })

const route = useRoute()
const slug = route.params.project as string
const mockId = route.params.id as string
const threadId = ref<string | null>(null)
const api = projectMockApi(slug, () => threadId.value)
const rights = (thread: Ref<string | null>, targeted: Ref<boolean>) => useMockRights(slug, thread, targeted)
</script>

<template>
  <MockViewer :api="api" :mock-id="mockId" :rights="rights" @thread="(id: string) => (threadId = id)" />
</template>
