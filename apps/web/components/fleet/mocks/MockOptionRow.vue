<script setup lang="ts">
/** One choice in the phone's options sheet. */
const props = defineProps<{ destructive?: boolean; disabled?: boolean }>()
</script>

<template>
  <Button
    type="button"
    variant="ghost"
    class="min-h-12 w-full justify-start rounded-none border-t border-border px-0"
    :class="props.destructive ? 'text-status-rejected hover:text-status-rejected' : ''"
    :disabled="props.disabled"
  >
    <slot />
  </Button>
</template>
