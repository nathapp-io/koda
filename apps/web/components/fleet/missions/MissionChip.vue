<script setup lang="ts">
/** A state or an outcome: a colour dot, a neutral border and the word, as in the missions list. */
defineProps<{ dotClass: string; label: string }>()
</script>
<template><span class="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-border bg-card px-2 py-0.5 text-xs font-medium"><span :class="['h-2 w-2 rounded-full', dotClass]" aria-hidden="true" />{{ label }}</span></template>
