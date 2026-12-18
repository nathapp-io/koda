<script setup lang="ts">
import { computed, onMounted, watch } from 'vue'
import { useThreadFlows } from '~/composables/useThreadFlows'
import { flowStateKey } from '~/lib/fleet-flows'
const props = defineProps<{ slug: string; threadId: string; repoId?: string }>()
const { permissions } = useProjectPermissions(props.slug)
const { records, load, clear } = useThreadFlows(props.slug, props.threadId)
// The cached list is another viewer's if this viewer cannot read flows, so it is neither loaded nor shown.
const canRead = computed(() => permissions.value.has('fleet.flow.read'))
// A repository narrows the list to that repository's flows; absent, every flow of the thread shows.
const shown = computed(() => (props.repoId === undefined ? records.value : records.value.filter((flow) => flow.repoId === props.repoId)))
const { t } = useI18n()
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
    <ul><li v-for="flow in shown" :key="flow.id"><NuxtLink :to="`/${slug}/flows/${flow.id}`">{{ flowStateKey(flow.state) ? t(flowStateKey(flow.state)!) : flow.state }}</NuxtLink></li></ul>
  </section>
</template>
