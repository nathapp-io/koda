<script setup lang="ts">
import { computed } from 'vue'
import { writeMarkerView } from '~/lib/thread-timeline'
import type { ThreadWriteResult } from '~/lib/thread-types'

/**
 * Fleet S5a US-004: the thread's latest Publish or Discard result, in the transcript.
 *
 * Runner-written paths, reasons and ignored paths are `{{ }}` interpolation only, never v-html.
 *
 * US-006: a publish whose worktree has a pull request also links its commit (`commitHref`, made by the timeline from
 * that worktree's own `prUrl`). No address, no link.
 */
const props = defineProps<{ write: ThreadWriteResult; commitHref?: string | null }>()
const { t } = useI18n()

const view = computed(() => writeMarkerView(props.write))
const commit = computed(() => props.commitHref ?? null)
</script>

<template>
  <div class="rounded-md border border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground" data-testid="thread-write-marker">
    <div class="flex flex-wrap items-center gap-x-1.5">
      <span>{{ t(view.key, view.params) }}</span>
      <template v-if="commit">
        <span aria-hidden="true">·</span>
        <a
          :href="commit"
          target="_blank"
          rel="noopener noreferrer"
          class="text-link underline-offset-4 hover:underline"
          data-testid="thread-write-marker-commit"
        >{{ t('fleet.threads.handoff.markerCommit') }}</a>
      </template>
    </div>
    <details v-if="view.paths.length > 0" class="mt-1">
      <summary class="cursor-pointer">{{ t('fleet.threads.handoff.markerPaths') }}</summary>
      <ul class="mt-1 space-y-0.5 font-mono">
        <li v-for="path in view.paths" :key="path" data-testid="thread-write-marker-path">{{ path }}</li>
      </ul>
    </details>
    <div v-if="view.ignored.length > 0" class="mt-1">
      <div>{{ t('fleet.threads.handoff.markerIgnored') }}</div>
      <ul class="mt-0.5 space-y-0.5 font-mono" data-testid="thread-write-marker-ignored">
        <li v-for="path in view.ignored" :key="path">{{ path }}</li>
      </ul>
    </div>
  </div>
</template>
