<script setup lang="ts">
import { ChevronDown, Pin } from 'lucide-vue-next'

const { t } = useI18n()
const { user } = useAuth()
const { pins, clear } = useThreadPins()
watch(() => user.value?.id, clear, { flush: 'sync' })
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
