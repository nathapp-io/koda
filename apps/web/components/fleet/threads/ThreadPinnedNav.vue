<script setup lang="ts">
import { ChevronDown, Pin } from 'lucide-vue-next'
import { useUserEvents } from '~/composables/useUserEvents'

const { t } = useI18n()
const { user } = useAuth()
const { $api } = useApi()
const route = useRoute()
const { pins: saved, clear, revoke } = useThreadPins()
const allowed = ref(new Set<string>())
const pins = computed(() => saved.value.filter(pin => pin.project === null || allowed.value.has(pin.project)))

let generation = 0
async function revalidate() {
  const version = ++generation
  allowed.value = new Set()
  const projects = new Set(saved.value.flatMap(pin => pin.project === null ? [] : [pin.project]))
  if (!projects.size) return

  // Check once per project. A denied/deleted project loses its pins. Transport failures hide
  // titles until a successful read, without throwing away shortcuts during a brief outage.
  const denied = new Set<string>()
  const verified = new Set<string>()
  await Promise.all([...projects].map(async project => {
    try {
      const data = await $api.get<{ projectSlug: string; keys: string[] }>('/me/permissions', { query: { project } })
      if (data?.projectSlug !== project || !Array.isArray(data.keys)) return
      if (data.keys.includes('project.read') && data.keys.includes('thread.read')) verified.add(project)
      else denied.add(project)
    }
    catch (error) {
      const status = (error as { status?: number } | null)?.status
      if (status === 403 || status === 404) denied.add(project)
    }
  }))
  if (version !== generation) return
  allowed.value = verified
  revoke(denied)
}

watch(() => user.value?.id, clear, { flush: 'sync' })
watch([saved, () => route.fullPath], revalidate, { immediate: true, flush: 'sync' })
// User notifications, stream resync and the shared visible-tab polling backstop.
useUserEvents(revalidate)
onMounted(() => globalThis.window?.addEventListener('focus', revalidate))
onBeforeUnmount(() => {
  generation++
  globalThis.window?.removeEventListener('focus', revalidate)
})
</script>

<template>
  <details v-if="pins.length" open class="group mt-2 border-t border-border">
    <summary class="flex cursor-pointer list-none items-center justify-between px-3 py-3 text-xs font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
      {{ t('nav.pinnedThreads') }}
      <ChevronDown class="h-3.5 w-3.5 transition-transform group-open:rotate-180" aria-hidden="true" />
    </summary>
    <div v-for="pin in pins" :key="pin.to" class="flex items-center">
      <NuxtLink
        :to="pin.to"
        class="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md pl-3 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
        active-class="bg-muted text-foreground"
        :title="pin.title"
      >
        <Pin class="h-4 w-4 shrink-0" aria-hidden="true" />
        <span class="truncate">{{ pin.title }}</span>
      </NuxtLink>
      <FleetThreadsThreadPinButton :to="pin.to" :title="pin.title" />
    </div>
  </details>
</template>
