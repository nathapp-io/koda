<script setup lang="ts">
import { DropdownMenuRoot, type DropdownMenuRootProps } from 'radix-vue'

// An absent boolean prop is cast to `false`, and `open: false` is a controlled menu that never opens.
const props = withDefaults(defineProps<DropdownMenuRootProps>(), { open: undefined, modal: undefined })
</script>

<template>
  <DropdownMenuRoot v-bind="props">
    <slot />
  </DropdownMenuRoot>
</template>
