<script setup lang="ts">
import { AlertTriangle, ClipboardList, ShieldCheck, Compass } from 'lucide-vue-next'
import { inboxHref, requestKeyLabel } from '~/lib/approval-requests'
import { formatUsd } from '~/lib/fleet-jobs'
import { jobFeatureLabel } from '~/lib/fleet-job-labels'
import { TICKET_CHIP_CLASS, TICKET_DOT_CLASS, priorityDotClass, statusDotClass } from '~/lib/ticket-chips'
import type { HomeMission, HomeNeedsYou } from '~/lib/home-types'
import { missionStateDotClass, missionStateKey } from '~/lib/fleet-missions'
// Explicit import: Nuxt registers `components/fleet/missions/*` under the nested prefix
// (`FleetMissionsMissionChip`), so the bare `<MissionChip>` tag needs this to resolve in production.
import MissionChip from '~/components/fleet/missions/MissionChip.vue'
import { humanizeCode } from '~/lib/humanize-code'
import { extractApiError } from '~/composables/useApi'
import { requestFingerprint } from '~/composables/useHeldRequests'
import { pendingApproval } from '~/lib/approval-requests'

/**
 * "Needs you" — the three attention lists of the home dashboard (MASTER-PLAN §6 slice 2).
 * Rows link into the owning project; counts shown are exact totals, lists are capped by the API.
 * An approval row opens the approval engine's inbox (P3b US-005), not the retired fleet inbox.
 */
const props = defineProps<{ needsYou: HomeNeedsYou; now: Date }>()
const emit = defineEmits<{ dismissed: [] }>()

const { t, te } = useI18n()
const toast = useAppToast()
const inbox = useApprovalInbox()
const held = useHeldRequests()
const jobsApiBySlug = new Map<string, ReturnType<typeof useFleetJobs>>()
for (const slug of new Set(props.needsYou.jobs.map(job => job.projectSlug))) jobsApiBySlug.set(slug, useFleetJobs(slug))
const busy = ref(new Set<string>())
const errors = ref<Record<string, string>>({})
const emptyPayload = requestFingerprint({})
const holdKey = (id: string) => `fleet.job.dismiss:${id}`
const jobApi = (slug: string) => {
  let api = jobsApiBySlug.get(slug)
  if (!api) { api = useFleetJobs(slug); jobsApiBySlug.set(slug, api) }
  return api
}
const dismissHold = (id: string) => held.held(holdKey(id))

async function reconcileHolds(): Promise<void> {
  await Promise.all(props.needsYou.jobs.map(async (job) => {
    const current = dismissHold(job.id)
    if (!current) return
    const request = await inbox.get(current.requestId).catch(() => null)
    if (request?.id === current.requestId && request.status !== 'pending' && held.held(holdKey(job.id))?.requestId === current.requestId) {
      held.release(holdKey(job.id))
    }
  }))
}

watch(() => props.needsYou.jobs, () => { void reconcileHolds() })
onMounted(() => { void reconcileHolds() })

async function dismiss(job: HomeNeedsYou['jobs'][number]): Promise<void> {
  if (busy.value.has(job.id) || dismissHold(job.id) !== null) return
  busy.value = new Set(busy.value).add(job.id)
  errors.value = { ...errors.value, [job.id]: '' }
  try {
    const answer = await jobApi(job.projectSlug).dismiss(job.id)
    if (pendingApproval(answer, 'fleet.job.dismiss')) {
      held.hold(holdKey(job.id), { requestId: answer.id, fingerprint: emptyPayload })
      toast.success(t('home.jobs.dismissPending', { id: answer.id }))
      return
    }
    emit('dismissed')
  }
  catch (error: unknown) {
    errors.value = { ...errors.value, [job.id]: extractApiError(error) }
  }
  finally {
    const next = new Set(busy.value)
    next.delete(job.id)
    busy.value = next
  }
}

const chipClass = TICKET_CHIP_CLASS

const missions = computed(() => props.needsYou.missions ?? [])
const missionsTotal = computed(() => props.needsYou.missionsTotal ?? 0)
const anythingTodo = computed(
  () => props.needsYou.ticketsTotal > 0 || props.needsYou.approvalsTotal > 0 || props.needsYou.jobsTotal > 0 || missionsTotal.value > 0,
)

function missionReason(mission: HomeMission): string | null {
  if (mission.reason) {
    const key = `fleet.missions.stopReason.${mission.reason}`
    return te(key) ? t(key) : humanizeCode(mission.reason)
  }
  return mission.detail
}

function missionStateLabel(state: string): string {
  const key = missionStateKey(state)
  return key ? t(key) : humanizeCode(state)
}

function approvalTarget(a: HomeNeedsYou['approvals'][number]): string {
  return inboxHref(a.projectSlug, a.id)
}

/** A fleet ask keeps its fleet type label; any other engine key reads as its own label (or the key). */
function approvalLabel(a: HomeNeedsYou['approvals'][number]): string {
  return a.type === null ? requestKeyLabel(t, te, a.permissionKey) : t(`fleet.approvals.type.${a.type}`)
}
</script>

<template>
  <div v-if="anythingTodo" class="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
    <Card class="shadow-none">
      <CardHeader class="pb-2">
        <CardTitle class="flex items-center gap-2 text-base">
          <ClipboardList class="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          {{ t('home.tickets.title') }}
          <span class="font-normal text-muted-foreground">{{ needsYou.ticketsTotal }}</span>
        </CardTitle>
      </CardHeader>
      <CardContent class="p-0">
        <p v-if="needsYou.tickets.length === 0" class="px-6 pb-4 text-sm text-muted-foreground">{{ t('home.tickets.empty') }}</p>
        <ul v-else class="divide-y divide-border">
          <li v-for="ticket in needsYou.tickets" :key="ticket.id">
            <NuxtLink :to="`/${ticket.projectSlug}/tickets/${ticket.ref}`" class="flex items-center gap-2 px-6 py-2.5 text-sm hover:bg-accent/40">
              <span class="font-mono text-xs text-muted-foreground">{{ ticket.ref }}</span>
              <span class="min-w-0 flex-1 truncate">{{ ticket.title }}</span>
              <span :class="chipClass">
                <span :class="[TICKET_DOT_CLASS, statusDotClass(ticket.status)]" aria-hidden="true" />{{ t(`tickets.status.${ticket.status}`) }}
              </span>
              <span :class="chipClass">
                <span :class="[TICKET_DOT_CLASS, priorityDotClass(ticket.priority)]" aria-hidden="true" />{{ t(`tickets.priority.${ticket.priority}`) }}
              </span>
            </NuxtLink>
          </li>
        </ul>
      </CardContent>
    </Card>

    <Card class="shadow-none">
      <CardHeader class="pb-2">
        <CardTitle class="flex items-center gap-2 text-base">
          <ShieldCheck class="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          {{ t('home.approvals.title') }}
          <span class="font-normal text-muted-foreground">{{ needsYou.approvalsTotal }}</span>
        </CardTitle>
      </CardHeader>
      <CardContent class="p-0">
        <p v-if="needsYou.approvals.length === 0" class="px-6 pb-4 text-sm text-muted-foreground">{{ t('home.approvals.empty') }}</p>
        <ul v-else class="divide-y divide-border">
          <li v-for="approval in needsYou.approvals" :key="approval.id">
            <NuxtLink :to="approvalTarget(approval)" class="flex items-center gap-2 px-6 py-2.5 text-sm hover:bg-accent/40">
              <span class="rounded-md border border-amber-500/50 bg-amber-500/15 px-1.5 py-0.5 text-xs font-medium">{{ approvalLabel(approval) }}</span>
              <span class="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{{ approval.projectSlug ?? t('fleet.approvals.noProject') }}</span>
              <FleetAge class="shrink-0 text-xs text-muted-foreground" :iso="approval.requestedAt" :now="now" mode="ago" />
            </NuxtLink>
          </li>
        </ul>
      </CardContent>
    </Card>

    <Card class="shadow-none">
      <CardHeader class="pb-2">
        <CardTitle class="flex items-center gap-2 text-base">
          <AlertTriangle class="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          {{ t('home.jobs.title') }}
          <span class="font-normal text-muted-foreground">{{ needsYou.jobsTotal }}</span>
        </CardTitle>
      </CardHeader>
      <CardContent class="p-0">
        <p v-if="needsYou.jobs.length === 0" class="px-6 pb-4 text-sm text-muted-foreground">{{ t('home.jobs.empty') }}</p>
        <ul v-else class="divide-y divide-border">
          <li v-for="job in needsYou.jobs" :key="job.id" class="px-6 py-2.5">
            <div class="flex items-center gap-2 text-sm">
              <NuxtLink :to="`/${job.projectSlug}/fleet/jobs/${job.id}`" class="flex min-w-0 flex-1 items-center gap-2 hover:bg-accent/40">
                <span class="min-w-0 flex-1 truncate font-mono text-xs">{{ jobFeatureLabel(job, t) }}</span>
                <FleetJobStateBadge :state="job.state" />
                <span
                  v-if="job.pendingApprovals > 0"
                  class="rounded-md border border-amber-500/50 bg-amber-500/15 px-1.5 py-0.5 text-xs font-medium"
                >{{ t('fleet.jobs.needsApproval', { count: job.pendingApprovals }) }}</span>
                <span v-if="job.costSpentUsd !== '0'" class="shrink-0 font-mono text-xs text-muted-foreground">{{ formatUsd(job.costSpentUsd) }}</span>
              </NuxtLink>
              <Button
                v-if="job.canDismiss"
                size="sm"
                variant="outline"
                :aria-label="t('home.jobs.dismissLabel', { job: jobFeatureLabel(job, t) })"
                :disabled="busy.has(job.id) || dismissHold(job.id) !== null"
                data-testid="home-job-dismiss"
                @click="dismiss(job)"
              >{{ t('home.jobs.dismiss') }}</Button>
            </div>
            <p v-if="dismissHold(job.id)" class="mt-1 text-xs text-muted-foreground" role="status">{{ t('home.jobs.dismissPending', { id: dismissHold(job.id)?.requestId }) }}</p>
            <p v-if="errors[job.id]" class="mt-1 text-xs text-status-rejected" role="alert">{{ errors[job.id] }}</p>
          </li>
        </ul>
      </CardContent>
    </Card>

    <Card class="shadow-none">
      <CardHeader class="pb-2">
        <CardTitle class="flex items-center gap-2 text-base">
          <Compass class="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          {{ t('home.missions.title') }}
          <span class="font-normal text-muted-foreground">{{ missionsTotal }}</span>
        </CardTitle>
      </CardHeader>
      <CardContent class="p-0">
        <p v-if="missions.length === 0" class="px-6 pb-4 text-sm text-muted-foreground">{{ t('home.missions.empty') }}</p>
        <ul v-else class="divide-y divide-border">
          <li v-for="mission in missions" :key="mission.id">
            <NuxtLink :to="`/${mission.projectSlug}/missions/${mission.id}`" class="flex flex-wrap items-center gap-x-2 gap-y-1 px-6 py-2.5 text-sm hover:bg-accent/40">
              <span class="min-w-0 flex-auto truncate font-medium">{{ mission.name }}</span>
              <span class="shrink-0 font-mono text-xs text-muted-foreground">{{ mission.projectSlug }}</span>
              <MissionChip :dot-class="missionStateDotClass(mission.state)" :label="missionStateLabel(mission.state)" />
              <span v-if="missionReason(mission)" class="min-w-0 truncate text-xs text-muted-foreground">{{ missionReason(mission) }}</span>
              <span v-if="mission.openItems > 0" class="shrink-0 text-xs text-muted-foreground">{{ t('home.missions.openItems', { count: mission.openItems }) }}</span>
            </NuxtLink>
          </li>
        </ul>
      </CardContent>
    </Card>
  </div>
  <p v-else class="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
    {{ t('home.needsYouEmpty') }}
  </p>
</template>
