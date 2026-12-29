<script setup lang="ts">
import MissionChip from './MissionChip.vue'
import { missionCodeLabel, missionOutcomeDotClass, type MissionPhaseDto } from '~/lib/fleet-missions'
defineProps<{ phases: MissionPhaseDto[]; slug: string }>()
const { t, te } = useI18n()
const outcomeLabel = (outcome: string | null) => outcome === null ? t('fleet.missions.phases.inProgress') : missionCodeLabel({ t, te }, 'fleet.missions.phases.outcome', outcome)
</script>
<template><section v-if="phases.length" class="space-y-3"><h2 class="text-sm font-medium">{{ t('fleet.missions.detail.phases') }}</h2><div class="divide-y divide-border rounded-md border border-border"><article v-for="phase in [...phases].sort((a,b) => b.number-a.number || b.attempt-a.attempt)" :key="phase.id" class="space-y-2 p-4 text-sm"><div class="flex flex-wrap items-center gap-2"><strong>{{ t('fleet.missions.phases.title', { number: phase.number, attempt: phase.attempt }) }}</strong><MissionChip :dot-class="missionOutcomeDotClass(phase.outcome)" :label="outcomeLabel(phase.outcome)"/><NuxtLink v-if="phase.jobId" class="underline" :to="`/${slug}/fleet/jobs/${phase.jobId}`">{{ t('fleet.missions.phases.job') }}</NuxtLink></div><p v-if="phase.summary">{{ phase.summary }}</p><p v-for="(item, index) in phase.unverified" :key="index">{{ t('fleet.missions.phases.notVerified', { text: item }) }}</p></article></div></section></template>
