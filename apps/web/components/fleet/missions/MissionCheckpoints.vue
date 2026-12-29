<script setup lang="ts">
import MissionChip from './MissionChip.vue'
import { missionCodeLabel, missionOutcomeDotClass, type MissionCheckpointDto } from '~/lib/fleet-missions'
import { safeHref } from '~/lib/safe-url'
const props = defineProps<{ checkpoints: MissionCheckpointDto[]; live: boolean }>()
const { t, te } = useI18n()
/** Stopping a mission leaves its open checkpoint without an outcome: nothing works on it any more. */
const outcome = (code: string | null) => {
  if (code !== null) return { dotClass: missionOutcomeDotClass(code), label: label('outcome', code) }
  return props.live
    ? { dotClass: missionOutcomeDotClass(null), label: t('fleet.missions.checkpoints.inProgress') }
    : { dotClass: 'bg-muted-foreground', label: t('fleet.missions.checkpoints.notFinished') }
}
const label = (group: 'outcome' | 'ciState' | 'severity' | 'source', code: string) => missionCodeLabel({ t, te }, `fleet.missions.checkpoints.${group}`, code)
</script>
<template><section v-if="checkpoints.length" class="space-y-3"><h2 class="text-sm font-medium">{{ t('fleet.missions.detail.checkpoints') }}</h2><div class="divide-y divide-border rounded-md border border-border"><article v-for="checkpoint in [...checkpoints].sort((a,b) => b.number-a.number)" :key="checkpoint.id" class="space-y-2 p-4 text-sm"><div class="flex flex-wrap items-center gap-2"><strong>{{ t('fleet.missions.checkpoints.title', { number: checkpoint.number }) }}</strong><span>{{ t('fleet.missions.checkpoints.phase', { phase: checkpoint.phaseNumber }) }}</span><MissionChip v-bind="outcome(checkpoint.outcome)"/><span v-if="checkpoint.ciState">{{ t('fleet.missions.checkpoints.ci', { state: label('ciState', checkpoint.ciState) }) }}</span><a v-if="checkpoint.prUrl" class="underline" :href="safeHref(checkpoint.prUrl)">{{ t('fleet.missions.checkpoints.pullRequest', { number: checkpoint.prNumber ?? '' }) }}</a></div><p v-for="(finding, index) in checkpoint.findings" :key="index">{{ t('fleet.missions.checkpoints.finding', { severity: label('severity', finding.severity), source: label('source', finding.source), text: finding.text }) }}</p><p v-if="checkpoint.mergeOutcome === 'merged'" class="font-mono">{{ t('fleet.missions.checkpoints.mergedAs', { sha: checkpoint.mergeSha?.slice(0, 12) ?? '' }) }}</p><p v-else-if="checkpoint.mergeOutcome === 'blocked'">{{ t('fleet.missions.checkpoints.notMerged', { detail: checkpoint.detail ?? '' }) }}</p><p v-else-if="checkpoint.detail">{{ checkpoint.detail }}</p></article></div></section></template>
