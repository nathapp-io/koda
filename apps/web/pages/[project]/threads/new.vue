<script setup lang="ts">
definePageMeta({ layout: 'default' })
const route = useRoute()
</script>

<template>
  <div class="mx-auto max-w-4xl">
    <FleetThreadsThreadStart :key="route.fullPath" :project="String(route.params.project)" />
  </div>
</template>
