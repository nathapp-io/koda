<script setup lang="ts">
/**
 * US-009 fixture: one component that calls the live composables its props select, so a spec can see how
 * several streams in one tab share the multiplexer. `showThread` toggles the thread controller's own child
 * component, so setting it to false unmounts that controller (and closes its stream) while the rest stays.
 */
import { computed, defineComponent, h, ref } from 'vue'
import { useUserEvents } from '~/composables/useUserEvents'
import { useProjectEvents } from '~/composables/useProjectEvents'
import { useThread } from '~/composables/useThread'
import { useWorkspaceThread } from '~/composables/useWorkspaceThread'
import type { LiveFleetJobEvent } from '~/lib/project-event-stream'

const props = defineProps<{
  user?: boolean
  projectSlug?: string
  threadId?: string
  workspaceThreadId?: string
  showThread?: boolean
}>()

const userEvents = ref(0)
const fleetJobs = ref<LiveFleetJobEvent[]>([])

if (props.user) {
  useUserEvents(() => { userEvents.value += 1 })
}
if (props.projectSlug) {
  useProjectEvents(props.projectSlug, {
    onFleetJob: (event) => { fleetJobs.value = [...fleetJobs.value, event] },
    onResync: () => undefined,
  })
}
if (props.workspaceThreadId) {
  useWorkspaceThread(props.workspaceThreadId)
}

/** The project thread controller in its own component: unmounting it is what a page navigation does. */
const ThreadStream = defineComponent({
  props: { slug: { type: String, required: true }, threadId: { type: String, required: true } },
  setup(childProps) {
    const controller = useThread(childProps.slug, childProps.threadId)
    return () => h('p', { 'data-testid': 'thread-live', 'data-live': String(controller.live.value) })
  },
})

const fleetJobsJson = computed(() => JSON.stringify(fleetJobs.value))
</script>

<template>
  <div data-testid="live-streams-probe" :data-user-events="userEvents" :data-fleet-jobs="fleetJobsJson">
    <ThreadStream v-if="showThread && projectSlug && threadId" :slug="projectSlug" :thread-id="threadId" />
  </div>
</template>
