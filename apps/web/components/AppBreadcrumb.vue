<script setup lang="ts">
interface BreadcrumbItem {
  label: string
  to?: string
}

defineProps<{ items: BreadcrumbItem[] }>()
</script>

<template>
  <nav class="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
    <template v-for="(item, i) in items" :key="i">
      <span v-if="i > 0" class="text-muted-foreground/50">/</span>
      <NuxtLink v-if="item.to" :to="item.to" class="inline-flex min-h-11 items-center sm:min-h-0 hover:text-foreground transition-colors">
        {{ item.label }}
      </NuxtLink>
      <span v-else class="text-foreground font-medium" :class="i === items.length - 1 && 'min-w-0 [overflow-wrap:anywhere]'">{{ item.label }}</span>
    </template>
  </nav>
</template>
