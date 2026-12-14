<script setup lang="ts">
import type { ThreadDetailDto, ThreadSlotHolder } from '~/lib/thread-types'

defineProps<{ thread: ThreadDetailDto; project?: string; canStopAny?: boolean; busy?: boolean }>()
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
        <div v-for="holder in item.holders" :key="holder.jobId" class="flex flex-wrap items-center gap-2 py-1">
          <NuxtLink class="break-all underline" :to="project ? `/${encodeURIComponent(project)}/threads/${encodeURIComponent(holder.id)}` : `/threads/${encodeURIComponent(holder.id)}`">
            {{ holder.title }}
          </NuxtLink>
          <button v-if="project && canStopAny && holder.turnId" type="button" :disabled="busy" class="rounded border px-2 py-1 text-sm"
            :aria-label="t('fleet.threads.queued.startFor', { title: holder.title })" @click="$emit('startNow', holder)">
            {{ t('fleet.threads.queued.startNow') }}
          </button>
        </div>
      </li>
    </ul>
  </section>
</template>
