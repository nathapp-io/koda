<script setup lang="ts">
import { DropdownMenuRadioGroup } from 'radix-vue'
</script>

<template>
  <DropdownMenuRadioGroup v-bind="$attrs">
    <slot />
  </DropdownMenuRadioGroup>
</template>
