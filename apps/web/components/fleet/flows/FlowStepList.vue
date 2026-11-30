<script setup lang="ts">
import { codeLabel } from '~/lib/fleet-i18n'
import { flowStepKey, type FleetFlowJobDto } from '~/lib/fleet-flows'
import { jobStateDotClass } from '~/lib/fleet-job-state'
import { formatUsd } from '~/lib/fleet-jobs'

/**
 * R3-29: a flow's jobs as a vertical stepper. Each step has a state dot in the job's status colour, a connector to the
 * next step, the step name as the link to the job, and its command, state and cost in small text under it.
 */
defineProps<{ slug: string; jobs: FleetFlowJobDto[] }>()
const { t, te } = useI18n()

function stepLabel(job: FleetFlowJobDto): string {
  if (!job.step) return '—'
  const key = flowStepKey(job.step)
  return key ? t(key) : job.step
}
</script>

<template>
  <ol>
    <li v-for="(job, index) in jobs" :key="job.id" class="relative flex gap-3 pb-4 last:pb-0" data-testid="flow-step" :data-state="job.state">
      <span v-if="index < jobs.length - 1" class="absolute bottom-0 left-[0.3125rem] top-4 w-px bg-border" aria-hidden="true" />
      <span class="relative mt-1 h-2.5 w-2.5 shrink-0 rounded-full" :class="jobStateDotClass(job.state)" aria-hidden="true" />
      <div class="min-w-0 space-y-0.5 text-sm">
        <NuxtLink :to="`/${slug}/fleet/jobs/${job.id}`" class="text-link hover:underline">{{ stepLabel(job) }}</NuxtLink>
        <p class="text-xs text-muted-foreground">{{ codeLabel(t, te, 'fleet.command', job.command) }} · {{ codeLabel(t, te, 'fleet.state', job.state) }} · {{ formatUsd(job.costUsd) }}</p>
      </div>
    </li>
  </ol>
</template>
