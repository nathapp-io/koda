<script setup lang="ts">
import type { ThreadDetailDto, ThreadSlotHolder } from '~/lib/thread-types'

/**
 * US-007: the queued-turn notice. `canStop` decides per holder whether this viewer may offer Start now — the
 * project page and the workspace page answer it from their own scope's keys — and `project` only chooses the
 * link targets (a workspace thread has no project, so its links stay on `/threads/<id>`). A reason's
 * `hiddenHolders` are running turns the viewer may not see: only their count is shown, never who they are.
 */
defineProps<{
  thread: ThreadDetailDto
  project?: string
  canStop: (holder: ThreadSlotHolder) => boolean
  busy?: boolean
}>()
defineEmits<{ startNow: [holder: ThreadSlotHolder] }>()
const { t } = useI18n()
</script>

<template>
  <section v-if="thread.queuedTurn" role="status" data-testid="thread-queued-notice" class="rounded-md border border-border p-3">
    <h2>{{ t('fleet.threads.queued.title') }}</h2>
    <p>{{ t(`fleet.threads.queued.verdict.${thread.queuedTurn.verdict}`) }}</p>
    <ul>
      <li v-for="(item, index) in thread.queuedTurn.reasons" :key="`${item.runnerName}-${item.reason}-${index}`">
        {{ t('fleet.threads.queued.reasonOn', { runner: item.runnerName, reason: t(`fleet.misfit.${item.reason}`) }) }}
        <p v-if="(item.hiddenHolders ?? 0) > 0" class="text-sm text-muted-foreground">
          {{ t('fleet.threads.queued.hiddenHolders', { count: item.hiddenHolders ?? 0 }) }}
        </p>
        <div v-for="holder in item.holders" :key="holder.jobId" class="flex flex-wrap items-center gap-2 py-1">
          <NuxtLink class="break-all underline" :to="project ? `/${encodeURIComponent(project)}/threads/${encodeURIComponent(holder.id)}` : `/threads/${encodeURIComponent(holder.id)}`">
            {{ holder.title }}
          </NuxtLink>
          <button v-if="holder.turnId && canStop(holder)" type="button" :disabled="busy" class="rounded border px-2 py-1 text-sm"
            :aria-label="t('fleet.threads.queued.startFor', { title: holder.title })" @click="$emit('startNow', holder)">
            {{ t('fleet.threads.queued.startNow') }}
          </button>
        </div>
      </li>
    </ul>
  </section>
</template>
