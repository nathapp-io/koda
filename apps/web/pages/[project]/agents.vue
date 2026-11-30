<script setup lang="ts">
import { FILTER_CONTROL_CLASS } from '~/lib/form-control'
import { computed } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { TICKET_CHIP_CLASS, TICKET_DOT_CLASS } from '~/lib/ticket-chips'
import { useProjectAgents, type ProjectAgent } from '~/composables/useProjectAgents'

definePageMeta({ layout: 'default' })

const AGENT_STATUSES = ['ACTIVE', 'PAUSED', 'OFFLINE'] as const
const route = useRoute()
const slug = route.params.project as string
const { t } = useI18n()
const toast = useAppToast()
const agents = useProjectAgents(slug)
const pending = agents.pending
const error = agents.error
const refresh = agents.refresh
const items = agents.items
const { permissions: globalPermissions } = useGlobalPermissions()
const canUpdateAgentStatus = computed(() => globalPermissions.value.has('agent.update'))
const busySlug = ref<string | null>(null)
void refresh()
const isEmptyComputed = computed(() => items.value.length === 0)
const AGENT_STATUS_DOT: Record<string, string> = {
  ACTIVE: 'bg-status-done', PAUSED: 'bg-status-review', OFFLINE: 'bg-status-todo',
}
function agentStatusDot(status: string) { return AGENT_STATUS_DOT[status] ?? 'bg-muted-foreground' }
// The actions control names only the transitions: the status column already shows the current one.
function transitionsFrom(agent: ProjectAgent): string[] { return AGENT_STATUSES.filter(status => status !== agent.status) }
function apiErrorMessage(err: unknown): string {
  return extractApiError(err)
}
async function changeStatus(agent: ProjectAgent, status: string, select?: HTMLSelectElement): Promise<void> {
  if (status === agent.status || busySlug.value) return
  busySlug.value = agent.slug
  try {
    await agents.changeStatus(agent.slug, status)
    await refresh()
  } catch (caught) {
    toast.error(apiErrorMessage(caught))
    await refresh()
  } finally {
    busySlug.value = null
    // Whatever the outcome, the control returns to its placeholder: after a success the first remaining
    // status would otherwise stay selected, and choosing it again would fire no change.
    if (select) select.value = ''
  }
}
function onStatusChange(agent: ProjectAgent, event: Event): void {
  void changeStatus(agent, (event.target as HTMLSelectElement).value, event.target as HTMLSelectElement)
}
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('agents.title')" />
    <LoadingState v-if="pending && items.length === 0" />
    <ErrorState v-else-if="error" @retry="refresh()" />
    <EmptyState v-else-if="isEmptyComputed" :message="t('agents.project.empty')" />
    <Table v-else>
      <TableHeader><TableRow>
        <TableHead>{{ t('agents.columns.name') }}</TableHead>
        <TableHead>{{ t('agents.columns.slug') }}</TableHead>
        <TableHead>{{ t('agents.columns.capabilities') }}</TableHead>
        <TableHead>{{ t('agents.columns.status') }}</TableHead>
        <TableHead>{{ t('agents.columns.openTickets') }}</TableHead>
        <TableHead v-if="canUpdateAgentStatus">{{ t('agents.columns.actions') }}</TableHead>
      </TableRow></TableHeader>
      <TableBody><TableRow v-for="agent in items" :key="agent.slug">
        <TableCell>{{ agent.name }}</TableCell><TableCell>{{ agent.slug }}</TableCell>
        <TableCell><div class="flex flex-wrap gap-1"><Badge v-for="cap in agent.capabilities" :key="cap" variant="outline" class="text-xs">{{ cap }}</Badge></div></TableCell>
        <TableCell><span :class="TICKET_CHIP_CLASS"><span :class="[TICKET_DOT_CLASS, agentStatusDot(agent.status)]" aria-hidden="true"></span>{{ t(`agents.status.${agent.status}`) }}</span></TableCell>
        <TableCell><span class="text-sm tabular-nums">{{ agent.openTicketCount }}</span></TableCell>
        <TableCell v-if="canUpdateAgentStatus"><select :value="''" :aria-label="t('agents.statusAction.label', { name: agent.name })" :disabled="busySlug === agent.slug" :class="[FILTER_CONTROL_CLASS, 'disabled:cursor-not-allowed disabled:opacity-50']" @change="onStatusChange(agent, $event)"><option value="" disabled>{{ t('agents.statusAction.placeholder') }}</option><option v-for="status in transitionsFrom(agent)" :key="status" :value="status">{{ t('agents.statusAction.setTo', { status: t(`agents.status.${status}`) }) }}</option></select></TableCell>
      </TableRow></TableBody>
    </Table>
  </div>
</template>
