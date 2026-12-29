<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'
import { useApprovalInbox } from '~/composables/useApprovalInbox'
import { inboxHref } from '~/lib/approval-requests'
import { MISSION_BUTTON_CLASS, missionSteerHoldKey } from '~/lib/fleet-missions'
import type { MissionDetailDto } from '~/lib/fleet-missions'
import type { MissionWrite } from '~/composables/useFleetMissions'
const props = defineProps<{ mission: MissionDetailDto; slug: string; canSteer: boolean; refresh: () => Promise<void> }>()
const api = useFleetMissions(props.slug)
const { t } = useI18n()
const toast = useAppToast()
const confirm = useConfirm()
const held = useHeldRequests()
const inbox = useApprovalInbox()
const busy = ref(false)
const VERBS = ['pause', 'resume', 'stop'] as const
const holdKey = (verb: (typeof VERBS)[number]) => missionSteerHoldKey(props.mission.id, verb)
const hold = (verb: (typeof VERBS)[number]) => held.held(holdKey(verb))
const limitBlocked = computed(() => props.mission.limitReached === 'budget' || props.mission.limitReached === 'max_phases')
const disabled = (verb: (typeof VERBS)[number]) => busy.value || hold(verb) !== null || (verb === 'resume' && limitBlocked.value)
/**
 * The requests pending steering writes are waiting on, read from the tab's holds. Deriving them from
 * the holds (rather than a ref this component writes once) keeps the links after a remount, when the
 * holds outlive the component and no new write has happened. A pause and a stop can both be waiting
 * at once, so every distinct request is listed, not only the first verb's.
 */
const approvals = computed(() => {
  const ids: string[] = []
  for (const verb of VERBS) {
    const current = hold(verb)
    if (current && !ids.includes(current.requestId)) ids.push(current.requestId)
  }
  return ids
})
async function refreshHold(verb: (typeof VERBS)[number]) {
  const current = hold(verb)
  if (!current) return
  const state = props.mission.state
  if ((verb === 'pause' && state !== 'RUNNING') || (verb === 'resume' && state !== 'PAUSED') || (verb === 'stop' && !['RUNNING','PAUSED','PENDING'].includes(state))) { held.release(holdKey(verb)); return }
  try { const request = await inbox.get(current.requestId); if (request.status !== 'pending') held.release(holdKey(verb)) } catch { /* Keep the hold on a failed read. */ }
}
async function refreshHolds() { for (const verb of VERBS) await refreshHold(verb) }
watch(() => props.mission, () => { void refreshHolds() }, { immediate: true })
const waiting = computed(() => props.mission.state === 'PAUSED' && props.mission.stopReason === 'waiting_for_answers' && props.mission.items.some(item => !item.answer))
async function run(verb: (typeof VERBS)[number]) {
  if (verb === 'stop' && !await confirm.confirm({ title: t('fleet.missions.steer.stop'), body: t('fleet.missions.steer.stopBody'), confirmLabel: t('fleet.missions.steer.stop'), destructive: true })) return
  busy.value = true
  try {
    const result = await api[verb](props.mission.id) as MissionWrite<unknown>
    if (result.kind === 'pending') held.hold(holdKey(verb), { requestId: result.request.id, fingerprint: requestFingerprint({}) })
  } catch (err: unknown) { toast.error(extractApiError(err)) }
  finally { await props.refresh(); await refreshHolds(); busy.value = false }
}
</script>
<template><div v-if="canSteer && ['PENDING','RUNNING','PAUSED'].includes(mission.state)" class="flex flex-wrap items-center gap-2"><button v-if="mission.state==='RUNNING'" type="button" :class="MISSION_BUTTON_CLASS" :disabled="disabled('pause')" @click="run('pause')">{{ t('fleet.missions.steer.pause') }}</button><button v-if="mission.state==='PAUSED'" type="button" :class="MISSION_BUTTON_CLASS" :disabled="disabled('resume')" @click="run('resume')">{{ t('fleet.missions.steer.resume') }}</button><button type="button" :class="MISSION_BUTTON_CLASS" :disabled="disabled('stop')" @click="run('stop')">{{ t('fleet.missions.steer.stop') }}</button><span v-if="waiting" class="text-sm text-muted-foreground">{{ t('fleet.missions.steer.answerFirst') }}</span><span v-if="mission.state==='PAUSED' && limitBlocked" class="text-sm text-muted-foreground">{{ t('fleet.missions.steer.raiseFirst') }}</span><NuxtLink v-for="requestId in approvals" :key="requestId" class="underline" :to="inboxHref(slug, requestId)">{{ t('fleet.missions.detail.openApprovals') }}</NuxtLink></div></template>
