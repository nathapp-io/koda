<script setup lang="ts">
import { Pin, PinOff } from 'lucide-vue-next'

const props = defineProps<{ to: string; title: string }>()
const { t } = useI18n()
const { pins, toggle } = useThreadPins()
const pinned = computed(() => pins.value.some(item => item.to === props.to))
const label = computed(() => pinned.value
  ? t('fleet.threads.history.unpin', { title: props.title })
  : t('fleet.threads.history.pin', { title: props.title }))
</script>

<template>
  <button
    type="button"
    class="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
    :class="pinned ? 'text-link' : 'text-muted-foreground'"
    :aria-pressed="pinned"
    :title="label"
    :aria-label="label"
    @click="toggle({ to, title })"
  >
    <PinOff v-if="pinned" class="h-4 w-4" aria-hidden="true" />
    <Pin v-else class="h-4 w-4" aria-hidden="true" />
  </button>
</template>
