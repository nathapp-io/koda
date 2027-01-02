<script setup lang="ts">
import { computed } from 'vue'
import { CircleHelp, Clock, GitMerge, LoaderCircle, TriangleAlert } from 'lucide-vue-next'
import { cardPullRequest, priorityDotClass, TICKET_CHIP_CLASS, TICKET_DOT_CLASS } from '~/lib/ticket-chips'
import { isHttpUrl } from '~/lib/safe-url'
import { workHref, workLine, type TicketStatus, type TicketWork } from '~/lib/ticket-board'

interface Assignee {
  kind: 'user' | 'agent'
  id: string
  name: string
}

interface TicketLink {
  id: string
  url: string
  provider: string
  externalRef: string | null
  prState?: string | null
  prNumber?: number | null
}

interface Ticket {
  id: string
  ref: string
  title: string
  type: 'BUG' | 'ENHANCEMENT'
  priority: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'
  status?: TicketStatus
  assignee?: Assignee | null
  externalVcsUrl?: string | null
  links?: TicketLink[]
  work?: TicketWork | null
  allowedActions?: string[]
}

const props = defineProps<{ ticket: Ticket; projectSlug: string; now: Date }>()
const emit = defineEmits<{ (e: 'open'): void; (e: 'changed'): void }>()
const { t } = useI18n()

function assigneeInitials(assignee: Assignee): string {
  return assignee.name.split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2)
}

function extractIssueNumber(url: string): string {
  return url.split('/').at(-1) ?? ''
}

const pullRequest = computed(() => cardPullRequest(props.ticket.links))

function prStateVariant(state: string): string {
  if (state === 'merged') return 'bg-status-done'
  if (state === 'open') return 'bg-status-active'
  if (state === 'draft') return 'bg-status-todo'
  return 'bg-muted-foreground'
}

/** Once the fix waits for a check, the state of the work behind it is history. */
const work = computed(() => props.ticket.status === 'VERIFY_FIX' ? null : props.ticket.work ?? null)
const line = computed(() => workLine(work.value))
const icon = computed(() => work.value?.kind === 'merge' ? GitMerge : TONE_ICON[line.value?.tone ?? 'calm'])
/** A merge happens on the forge, so that card leads to the pull request. */
const prUrl = computed(() => work.value?.kind === 'merge' && pullRequest.value && isHttpUrl(pullRequest.value.url) ? pullRequest.value.url : null)
const href = computed(() => workHref(props.projectSlug, work.value))
/** The icon carries the color; small colored text on a tint is too faint to read. */
const TONE_CLASS = { ask: 'bg-status-review/10', bad: 'bg-status-rejected/10', live: 'bg-muted', calm: 'bg-muted' }
const TONE_ICON_CLASS = { ask: 'text-status-review', bad: 'text-status-rejected', live: 'text-link motion-safe:animate-spin', calm: 'text-muted-foreground' }
const TONE_ICON = { ask: CircleHelp, bad: TriangleAlert, live: LoaderCircle, calm: Clock }

/** A card offers the one decision that is due; everything else is on the ticket page. */
const cardActions = computed<Array<'verify-fix-approve' | 'verify-fix-fail' | 'stop'>>(() => {
  const allowed = props.ticket.allowedActions ?? []
  if (props.ticket.status === 'VERIFY_FIX' && allowed.includes('verify-fix')) return ['verify-fix-approve', 'verify-fix-fail']
  return work.value?.kind === 'failed' && allowed.includes('stop') ? ['stop'] : []
})
const titleId = computed(() => `ticket-card-title-${props.ticket.ref}`)
const panelTicket = computed(() => ({ ...props.ticket, status: props.ticket.status ?? 'CREATED' }))
</script>

<template>
  <Card class="shadow-none transition-colors hover:border-muted-foreground/60" data-testid="ticket-card" :data-ref="ticket.ref">
    <CardContent class="flex flex-col gap-2 p-3">
      <div class="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <span :class="[TICKET_DOT_CLASS, 'shrink-0', priorityDotClass(ticket.priority)]" aria-hidden="true" />
        <span class="font-mono">{{ ticket.ref }}</span>
        <span>{{ t(`tickets.priority.${ticket.priority}`) }}</span>
        <span>{{ t(`tickets.type.${ticket.type}`) }}</span>
        <!-- R3-14: initials alone do not say who; the name is the hover title and screen-reader text. -->
        <Avatar v-if="ticket.assignee" class="ml-auto h-6 w-6 shrink-0" :title="ticket.assignee.name">
          <AvatarFallback class="text-[10px]">
            <span aria-hidden="true">{{ assigneeInitials(ticket.assignee) }}</span>
            <span class="sr-only">{{ ticket.assignee.name }}</span>
          </AvatarFallback>
        </Avatar>
      </div>
      <button
        :id="titleId"
        type="button"
        class="cursor-pointer rounded-sm text-left text-sm font-medium leading-snug hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        :title="ticket.title"
        data-testid="ticket-card-open"
        @click="emit('open')"
      ><span class="line-clamp-3 break-words">{{ ticket.title }}</span></button>
      <div v-if="ticket.status === 'VERIFIED' || ticket.status === 'REJECTED' || ticket.externalVcsUrl || pullRequest" class="flex flex-wrap gap-1">
        <span v-if="ticket.status === 'VERIFIED' || ticket.status === 'REJECTED'" :class="TICKET_CHIP_CLASS">{{ t(`tickets.status.${ticket.status}`) }}</span>
        <Badge v-if="ticket.externalVcsUrl" variant="outline">{{ t('tickets.vcs.github') }} #{{ extractIssueNumber(ticket.externalVcsUrl) }}</Badge>
        <Badge v-if="pullRequest" variant="outline" class="gap-1">
          <span class="w-2 h-2 rounded-full" :class="prStateVariant(pullRequest.prState!)" />
          {{ t(`tickets.pr.chip.${pullRequest.prState}`) }}
        </Badge>
      </div>
      <p v-if="line && work" :class="['flex items-start gap-2 rounded-md px-2 py-1.5 text-xs', TONE_CLASS[line.tone]]" data-testid="ticket-card-work" :data-kind="work.kind">
        <component :is="icon" :class="['mt-0.5 h-3.5 w-3.5 shrink-0', TONE_ICON_CLASS[line.tone]]" aria-hidden="true" />
        <span class="min-w-0">{{ t(line.key, { n: line.count ?? 0 }) }} · <FleetAge :iso="work.at" :now="now" mode="ago" /></span>
      </p>
      <div v-if="prUrl || href || cardActions.length > 0" class="flex flex-wrap items-center gap-2">
        <a v-if="prUrl" :href="prUrl" target="_blank" rel="noopener noreferrer" :aria-describedby="titleId" class="inline-flex h-11 items-center rounded-md border border-input px-3 text-sm font-medium hover:bg-muted sm:h-9" data-testid="ticket-card-pr-link">{{ t('tickets.work.openPr') }}</a>
        <NuxtLink v-else-if="href" :to="href" :aria-describedby="titleId" class="inline-flex h-11 items-center rounded-md border border-input px-3 text-sm font-medium hover:bg-muted sm:h-9" data-testid="ticket-card-work-link">
          {{ t(work?.kind === 'questions' ? 'tickets.work.answer' : 'tickets.work.open') }}
        </NuxtLink>
        <TicketActionPanel v-if="cardActions.length > 0" :only="cardActions" :described-by="titleId" :ticket="panelTicket" :project-slug="projectSlug" @transition="emit('changed')" />
      </div>
    </CardContent>
  </Card>
</template>
