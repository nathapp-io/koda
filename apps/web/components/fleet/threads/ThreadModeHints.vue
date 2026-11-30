<script setup lang="ts">
import type { ThreadMode } from '~/lib/thread-types'

/**
 * R3-25: one line per execution mode (Read, Ask, Full) saying what a thread's turns may do. Shown under the
 * thread's mode control and under the Mode field of the new-thread form, so the choice is explained where it is made.
 */
const MODES: ThreadMode[] = ['read', 'ask', 'full']
const { t } = useI18n()
</script>

<template>
  <ul class="space-y-0.5 text-xs text-muted-foreground" data-testid="thread-mode-hints">
    <li v-for="mode in MODES" :key="mode" :data-testid="`thread-mode-hint-${mode}`">
      <span class="font-medium text-foreground">{{ t(`fleet.threads.mode.${mode}`) }}</span>: {{ t(`fleet.threads.mode.${mode}Hint`) }}
    </li>
  </ul>
</template>
