<script setup lang="ts">
import { DialogRoot, type DialogRootProps } from 'radix-vue'

// An absent boolean prop is cast to `false`, which would switch off the library's own `modal: true`: a dialog with no
// overlay and no focus trap, closed as soon as the focus moves outside it.
const props = withDefaults(defineProps<DialogRootProps>(), { open: undefined, modal: undefined })
const emit = defineEmits<{ (e: 'update:open', value: boolean): void }>()
</script>

<template>
  <DialogRoot v-bind="props" @update:open="emit('update:open', $event)">
    <slot />
  </DialogRoot>
</template>
