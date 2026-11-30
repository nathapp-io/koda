<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ name: string; color: string }>()

const FALLBACK_COLOR = '#E5E7EB'
const HEX_COLOR = /^#[0-9A-F]{6}$/i

// Only a full six-digit hex reaches the style; anything else shows the neutral dot.
const dotColor = computed(() => (HEX_COLOR.test(props.color) ? props.color.toUpperCase() : FALLBACK_COLOR))
</script>

<template>
  <span
    class="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border px-2.5 py-0.5 text-xs font-medium text-foreground"
    data-testid="label-chip"
  >
    <span class="h-2.5 w-2.5 shrink-0 rounded-full" :style="{ backgroundColor: dotColor }" aria-hidden="true" />
    <span class="truncate">{{ name || '…' }}</span>
  </span>
</template>
