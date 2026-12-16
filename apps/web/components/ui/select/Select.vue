<script setup lang="ts">
import { SelectRoot, type SelectRootProps } from 'radix-vue'

// Type-only props cast an absent boolean to false, and radix reads an explicit `open` boolean as
// controlled state — so `open: false` pinned the select shut and nothing could open it (06-01).
const props = withDefaults(defineProps<SelectRootProps>(), { open: undefined })
const emit = defineEmits<{ (e: 'update:modelValue', value: string): void; (e: 'update:open', value: boolean): void }>()
</script>

<template>
  <SelectRoot v-bind="props" @update:model-value="emit('update:modelValue', $event)" @update:open="emit('update:open', $event)">
    <slot />
  </SelectRoot>
</template>
