<template>
  <div class="flex items-center gap-2">
    <!-- One swatch: the native picker is laid over it, so clicking the swatch opens the picker. -->
    <div
      id="color-swatch"
      class="relative h-10 w-10 shrink-0 overflow-hidden rounded-md border border-input focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2"
      :style="{ 'background-color': displayColor }"
    >
      <input
        type="color"
        :value="displayColor"
        :aria-label="props.label"
        class="absolute inset-0 h-full w-full cursor-pointer opacity-0"
        @input="onColorInput"
      />
    </div>
    <input
      type="text"
      :value="displayColor"
      :aria-label="props.label"
      class="flex h-10 w-28 rounded-md border border-input bg-background px-3 py-2 text-sm uppercase ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      @input="onHexInput"
      placeholder="#FFFFFF"
    />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { normalizeHexColor } from '~/lib/utils'

const props = defineProps<{
  modelValue?: string
  defaultColor?: string
  /** Accessible name for the color swatch and hex inputs (axe `label` rule). */
  label: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
}>()

const displayColor = computed(() => {
  if (props.modelValue) {
    return normalizeHexColor(props.modelValue)
  }
  if (props.defaultColor) {
    return normalizeHexColor(props.defaultColor)
  }
  return '#6366F1'
})

function onColorInput(event: Event) {
  const target = event.target as HTMLInputElement
  emit('update:modelValue', normalizeHexColor(target.value))
}

function onHexInput(event: Event) {
  const target = event.target as HTMLInputElement
  emit('update:modelValue', normalizeHexColor(target.value))
}
</script>
