<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ApiError } from '~/composables/useApi'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import { useFleetMissions } from '~/composables/useFleetMissions'
import { inboxHref } from '~/lib/approval-requests'
import { formatUsd } from '~/lib/fleet-jobs'
import { humanizeCode } from '~/lib/humanize-code'
import { isLiveMission, missionAnswerHoldKey, missionStateDotClass, missionStateKey, type MissionDetailDto } from '~/lib/fleet-missions'
import MissionChip from '~/components/fleet/missions/MissionChip.vue'
import MissionItems from '~/components/fleet/missions/MissionItems.vue'
import MissionCheckpoints from '~/components/fleet/missions/MissionCheckpoints.vue'
import MissionPhases from '~/components/fleet/missions/MissionPhases.vue'
import MissionSteer from '~/components/fleet/missions/MissionSteer.vue'
import MissionLimits from '~/components/fleet/missions/MissionLimits.vue'
definePageMeta({ layout: 'default' })
const route = useRoute(), slug = route.params.project as string, id = route.params.id as string
const { permissions } = useProjectPermissions(slug)
const canSteer = computed(() => permissions.value.has('fleet.mission.steer'))
const canAnswer = computed(() => permissions.value.has('fleet.mission.answer'))
const { t, te } = useI18n(), missions = useFleetMissions(slug)
const held = useHeldRequests(), inbox = useApprovalInbox()
const mission = ref<MissionDetailDto | null>(null), pending = ref(true), failure = ref<'notFound' | 'loadFailed' | null>(null)
let mounted = false
const polling = useVisiblePolling(refresh, 15_000)
const stateLabel = (state: string) => { const key = missionStateKey(state); return key ? t(key) : state }
function reasonLabel(reason: string) { const key = `fleet.missions.stopReason.${reason}`; return te(key) ? t(key) : humanizeCode(reason) }
function notFound(err: unknown) { return err instanceof ApiError && (err.code === 404 || err.code === 40004) }
/**
 * Releases the answer holds this read settles. The answered item's form unmounts with its item (an
 * answered item leaves the open list), so no surviving component can reconcile its hold: the page
 * does it on every successful read, the first one included. A hold whose item is still open is kept
 * while its approval request is pending, and released once that request is settled.
 */
async function releaseSettledAnswerHolds(result: MissionDetailDto) {
  for (const item of result.items) {
    const key = missionAnswerHoldKey(result.id, item.id)
    const current = held.held(key)
    if (!current) continue
    if (item.answer) { held.release(key); continue }
    try { const request = await inbox.get(current.requestId); if (request.status !== 'pending') held.release(key) } catch { /* Keep the hold on a failed read. */ }
  }
}
async function refresh() { try { const result = await missions.get(id); mission.value = result; if (!isLiveMission(result.state)) polling.stop(); void releaseSettledAnswerHolds(result) } catch { /* Poll failures deliberately preserve the last successful detail. */ } }
async function load() { pending.value = true; failure.value = null; try { const result = await missions.get(id); mission.value = result; if (!isLiveMission(result.state)) polling.stop(); void releaseSettledAnswerHolds(result) } catch (err: unknown) { mission.value = null; failure.value = notFound(err) ? 'notFound' : 'loadFailed'; polling.stop() } finally { pending.value = false } }
onMounted(() => { mounted = true; void load().then(() => { if (mounted && mission.value && isLiveMission(mission.value.state) && !failure.value) polling.start() }) })
onBeforeUnmount(() => { mounted = false; polling.stop() })
</script>
<template><div class="space-y-6"><LoadingState v-if="pending"/><section v-else-if="failure" role="alert">{{ t(`fleet.missions.detail.${failure}`) }}</section><template v-else-if="mission"><PageHeader :title="mission.name" :subtitle="mission.branch"><template #actions><MissionChip data-testid="mission-state" :dot-class="missionStateDotClass(mission.state)" :label="stateLabel(mission.state)"/></template></PageHeader><p v-if="mission.state === 'PENDING' && mission.approvalRequestId" class="text-sm"><NuxtLink class="underline" :to="inboxHref(slug, mission.approvalRequestId)">{{ t('fleet.missions.detail.openApprovals') }}</NuxtLink></p><section v-if="['PAUSED','STOPPED','COMPLETED'].includes(mission.state) && (mission.stopReason || mission.stopDetail)" class="space-y-2"><h2 class="text-sm font-medium">{{ t(mission.state === 'PAUSED' ? 'fleet.missions.detail.whyPaused' : 'fleet.missions.detail.why') }}</h2><div class="rounded-md border border-border p-4 text-sm"><p v-if="mission.stopReason">{{ reasonLabel(mission.stopReason) }}</p><p v-if="mission.stopDetail">{{ mission.stopDetail }}</p></div></section><MissionSteer :mission="mission" :slug="slug" :can-steer="canSteer" :refresh="refresh"/><MissionLimits :mission="mission" :slug="slug" :can-steer="canSteer" :refresh="refresh"/><p v-if="mission.state === 'PAUSED' && ['budget','max_phases'].includes(mission.stopReason ?? '') && mission.limitReached === null" class="text-sm text-muted-foreground">{{ t('fleet.missions.detail.limitRaised') }}</p><MissionItems :items="mission.items" :mission="mission" :slug="slug" :can-answer="canAnswer" :refresh="refresh"/><section class="space-y-2"><h2 class="text-sm font-medium">{{ t('fleet.missions.detail.title') }}</h2><dl class="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2"><div><dt class="text-muted-foreground">{{ t('fleet.missions.detail.repository') }}</dt><dd>{{ mission.repository }}</dd></div><div><dt class="text-muted-foreground">{{ t('fleet.missions.detail.plan') }}</dt><dd><NuxtLink v-if="mission.planThreadId" class="underline" :to="`/${slug}/threads/${mission.planThreadId}`">{{ mission.planPath }}</NuxtLink><span v-else>{{ mission.planPath }}</span><span v-if="mission.planThreadVersion !== null && mission.planThreadVersion !== undefined"> · {{ t('fleet.missions.start.version', { version: mission.planThreadVersion }) }}</span></dd></div><div><dt class="text-muted-foreground">{{ t('fleet.missions.detail.buildsWith') }}</dt><dd>{{ mission.model }}</dd></div><div><dt class="text-muted-foreground">{{ t('fleet.missions.detail.reviewsWith') }}</dt><dd>{{ mission.reviewModel ?? '—' }}</dd></div><div><dt class="text-muted-foreground">{{ t('fleet.missions.detail.spend') }}</dt><dd>{{ formatUsd(mission.spentUsd) }} / {{ formatUsd(mission.costCapUsd) }}</dd></div><div><dt class="text-muted-foreground">{{ t('fleet.missions.detail.limitsLabel') }}</dt><dd>{{ t('fleet.missions.detail.limits', { phases: mission.maxPhases, minutes: mission.minutesPerPhase }) }}</dd></div><div><dt class="text-muted-foreground">{{ t('fleet.missions.detail.merging') }}</dt><dd>{{ t(mission.mergeAllowed ? 'fleet.missions.detail.mergeAllowed' : 'fleet.missions.detail.mergeManual') }}</dd></div></dl></section><MissionCheckpoints :checkpoints="mission.checkpoints" :live="isLiveMission(mission.state)"/><MissionPhases :phases="mission.phases" :slug="slug"/></template></div></template>
