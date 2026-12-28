<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'
import { useApprovalInbox } from '~/composables/useApprovalInbox'
import { inboxHref } from '~/lib/approval-requests'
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
const approval = ref<string | null>(null)
const holdKey = (verb: string) => `fleet.mission.${verb}:${props.mission.id}`
const hold = (verb: string) => held.held(holdKey(verb))
const disabled = (verb: string) => busy.value || hold(verb) !== null
async function refreshHold(verb: string) {
  const current = hold(verb)
  if (!current) return
  const state = props.mission.state
  if ((verb === 'pause' && state !== 'RUNNING') || (verb === 'resume' && state !== 'PAUSED') || (verb === 'stop' && !['RUNNING','PAUSED','PENDING'].includes(state))) { held.release(holdKey(verb)); return }
  try { const request = await inbox.get(current.requestId); if (request.status !== 'pending') held.release(holdKey(verb)) } catch { /* Keep the hold on a failed read. */ }
}
async function refreshHolds() { for (const action of ['pause', 'resume', 'stop']) await refreshHold(action) }
watch(() => props.mission, () => { void refreshHolds() })
const waiting = computed(() => props.mission.state === 'PAUSED' && props.mission.stopReason === 'waiting_for_answers' && props.mission.items.some(item => !item.answer))
async function run(verb: 'pause'|'resume'|'stop') {
  if (verb === 'stop' && !await confirm.confirm({ title: 'fleet.missions.steer.stop', body: 'fleet.missions.steer.stopBody', confirmLabel: t('fleet.missions.steer.stop'), destructive: true })) return
  busy.value = true
  try {
    const result = await api[verb](props.mission.id) as MissionWrite<unknown>
    approval.value = result.kind === 'pending' ? result.request.id : null
    if (result.kind === 'pending') held.hold(holdKey(verb), { requestId: result.request.id, fingerprint: requestFingerprint({}) })
  } catch (err: unknown) { toast.error(extractApiError(err)) }
  finally { await props.refresh(); await refreshHolds(); busy.value = false }
}
</script>
<template><div v-if="canSteer && ['PENDING','RUNNING','PAUSED'].includes(mission.state)" class="flex flex-wrap items-center gap-2"><button v-if="mission.state==='RUNNING'" type="button" :disabled="disabled('pause')" @click="run('pause')">{{ t('fleet.missions.steer.pause') }}</button><button v-if="mission.state==='PAUSED'" type="button" :disabled="disabled('resume')" @click="run('resume')">{{ t('fleet.missions.steer.resume') }}</button><button type="button" :disabled="disabled('stop')" @click="run('stop')">{{ t('fleet.missions.steer.stop') }}</button><span v-if="waiting" class="text-sm text-muted-foreground">{{ t('fleet.missions.steer.answerFirst') }}</span><NuxtLink v-if="approval" class="underline" :to="inboxHref(slug, approval)">{{ t('fleet.missions.detail.openApprovals') }}</NuxtLink></div></template>
