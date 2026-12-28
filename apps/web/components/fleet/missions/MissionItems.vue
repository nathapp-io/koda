<script setup lang="ts">
import { onMounted } from 'vue'
import type { MissionDetailDto, MissionItemDto } from '~/lib/fleet-missions'
import MissionAnswerForm from './MissionAnswerForm.vue'
const props = defineProps<{ items: MissionItemDto[]; mission: MissionDetailDto; slug: string; canAnswer: boolean; refresh: () => Promise<void> }>()
const { t } = useI18n()
const people = useProjectMemberNames(props.slug)
const answeredBy = (id: string | null) => id ? (people.nameOf(id) ?? id) : ''
// Names are cosmetic: a failed read leaves the ids (or the signed-in user's name) on screen.
onMounted(() => { void people.load().catch(() => undefined) })
</script>
<template><section v-if="items.length" class="space-y-3"><h2 class="text-sm font-medium">{{ t('fleet.missions.detail.items') }}</h2><div v-if="items.some(item => !item.answer)" class="space-y-2"><h3 class="text-sm text-muted-foreground">{{ t('fleet.missions.items.open') }}</h3><div class="divide-y divide-border rounded-md border border-border"><div v-for="item in items.filter(item => !item.answer)" :key="item.id" class="space-y-2 p-4 text-sm"><p>{{ item.text }}</p><MissionAnswerForm v-if="canAnswer && ['RUNNING','PAUSED'].includes(mission.state)" :mission-id="mission.id" :item="item" :slug="slug" :refresh="refresh" /></div></div></div><div v-if="items.some(item => item.answer)" class="space-y-2"><h3 class="text-sm text-muted-foreground">{{ t('fleet.missions.items.answered') }}</h3><div class="divide-y divide-border rounded-md border border-border"><div v-for="item in items.filter(item => item.answer)" :key="item.id" class="space-y-1 p-4 text-sm"><p>{{ item.text }}</p><p class="font-medium">{{ item.answer }}</p><p>{{ answeredBy(item.answeredById) }}</p><p class="text-xs text-muted-foreground">{{ item.deliveredPhase ? t('fleet.missions.items.phase', { phase: item.deliveredPhase }) : t('fleet.missions.items.nextPhase') }}</p></div></div></div></section></template>
