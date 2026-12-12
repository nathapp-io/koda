<script setup lang="ts">
import { useProjectAgents } from '~/composables/useProjectAgents'
import { TICKET_CHIP_CLASS, TICKET_DOT_CLASS } from '~/lib/ticket-chips'
import { useLocalDates } from '~/lib/local-dates'

definePageMeta({ layout: 'default' })

const route = useRoute()
const slug = route.params.project as string
const i18n = useI18n()
const { t } = i18n
/** Dates render in the reader's zone and language; the shared boundary keeps every page off the raw zone. */
const dates = useLocalDates(i18n)
const agents = useProjectAgents(slug)
const pending = agents.pending
const error = agents.error
const refresh = agents.refresh
const items = agents.items
void refresh()
const isEmpty = computed(() => items.value.length === 0)
const AGENT_STATUS_DOT: Record<string, string> = {
  ACTIVE: 'bg-status-done', PAUSED: 'bg-status-review', OFFLINE: 'bg-status-todo',
}
function agentStatusDot(status: string) { return AGENT_STATUS_DOT[status] ?? 'bg-muted-foreground' }
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('agents.title')" />
    <NuxtLink :to="`/${slug}/settings?tab=members`" class="text-sm text-muted-foreground hover:text-foreground">{{ t('agents.project.manageAccess') }}</NuxtLink>
    <LoadingState v-if="pending && items.length === 0" />
    <ErrorState v-else-if="error" @retry="refresh()" />
    <EmptyState v-else-if="isEmpty" :message="t('agents.project.empty')" />
    <Table v-else>
      <TableHeader><TableRow>
        <TableHead>{{ t('agents.columns.name') }}</TableHead>
        <TableHead>{{ t('agents.columns.slug') }}</TableHead>
        <TableHead>{{ t('agents.columns.status') }}</TableHead>
        <TableHead>{{ t('agents.columns.openTickets') }}</TableHead>
        <TableHead>{{ t('agents.columns.lastUsed') }}</TableHead>
      </TableRow></TableHeader>
      <TableBody><TableRow v-for="agent in items" :key="agent.slug">
        <TableCell>{{ agent.name }}</TableCell>
        <TableCell>{{ agent.slug }}</TableCell>
        <TableCell><span :class="TICKET_CHIP_CLASS"><span :class="[TICKET_DOT_CLASS, agentStatusDot(agent.status)]" aria-hidden="true"></span>{{ t(`agents.status.${agent.status}`) }}</span></TableCell>
        <TableCell><span class="text-sm tabular-nums">{{ agent.openTicketCount }}</span></TableCell>
        <TableCell>{{ agent.lastUsedAt ? dates.dateTime(agent.lastUsedAt) : t('agents.neverUsed') }}</TableCell>
      </TableRow></TableBody>
    </Table>
  </div>
</template>
