<script setup lang="ts">
import MockViewer from '~/components/fleet/mocks/MockViewer.vue'
import { useWorkspaceMockRights } from '~/composables/useMockRights'
import { workspaceMockApi } from '~/lib/mock-api'

/** One mock of the person's own workspace thread, in the shared viewer. It belongs to no project. */
definePageMeta({ layout: 'default' })

const route = useRoute()
const threadId = route.params.id as string
const mockId = route.params.mockId as string
const api = workspaceMockApi(threadId)
const rights = () => useWorkspaceMockRights(threadId)
</script>

<template>
  <MockViewer :api="api" :mock-id="mockId" :rights="rights" />
</template>
