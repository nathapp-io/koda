<script setup lang="ts">
defineProps<{ title: string; body?: string; backTo: string; backLabel: string }>()
</script>

<template>
  <div data-testid="not-found-state" class="space-y-3 py-12 text-center">
    <h1 data-testid="not-found-title" class="text-xl font-semibold">{{ title }}</h1>
    <p v-if="body" data-testid="not-found-body" class="text-muted-foreground">{{ body }}</p>
    <!-- R3-8: a real button-styled link, not bare text. -->
    <NuxtLink
      data-testid="not-found-back"
      :to="backTo"
      class="inline-flex h-9 items-center rounded-md border border-input bg-card px-4 text-sm font-medium hover:bg-muted"
    >{{ backLabel }}</NuxtLink>
  </div>
</template>
