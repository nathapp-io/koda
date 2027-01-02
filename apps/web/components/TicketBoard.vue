<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { TICKET_DOT_CLASS, statusDotClass } from '~/lib/ticket-chips'
import { BOARD_LANES, DONE_DAYS, isRecentlyDone, laneTickets, type BoardLane, type TicketStatus, type TicketWork } from '~/lib/ticket-board'

interface Ticket {
  id: string
  ref: string
  title: string
  type: 'BUG' | 'ENHANCEMENT'
  priority: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'
  status: TicketStatus
  assignee?: { kind: 'user' | 'agent'; id: string; name: string } | null
  updatedAt?: string
  work?: TicketWork | null
  allowedActions?: string[]
}

const props = defineProps<{ tickets: Ticket[]; projectSlug: string; filtering?: boolean }>()
const emit = defineEmits<{
  (e: 'open-ticket', ticket: Ticket): void
  (e: 'changed'): void
}>()
const { t } = useI18n()

/** One clock for every age on the board. */
const now = ref(new Date())
let timer: ReturnType<typeof setInterval> | null = null
onMounted(() => { timer = setInterval(() => { now.value = new Date() }, 60_000) })
onBeforeUnmount(() => { if (timer) clearInterval(timer) })

const doneOpen = ref(false)
const showOlder = ref(false)
/** While a filter is on, a lane without a match is left out. */
const lanes = computed(() => BOARD_LANES
  .map(lane => ({ lane, tickets: laneTickets(props.tickets, lane) }))
  .filter(({ tickets }) => !props.filtering || tickets.length > 0))
const done = computed(() => laneTickets(props.tickets, 'done'))
const recent = computed(() => done.value.filter(ticket => isRecentlyDone(ticket, now.value)))
/** A filter looks for a ticket wherever it is, so it opens the lane and ignores the seven days. */
const doneVisible = computed(() => {
  if (props.filtering) return done.value
  return doneOpen.value ? (showOlder.value ? done.value : recent.value) : []
})
const olderCount = computed(() => done.value.length - recent.value.length)

const LANE_DOT: Record<BoardLane, TicketStatus> = { todo: 'CREATED', progress: 'IN_PROGRESS', check: 'VERIFY_FIX', done: 'CLOSED' }
const cardsOf = (lane: BoardLane, tickets: Ticket[]): Ticket[] => lane === 'done' ? doneVisible.value : tickets
</script>

<template>
  <div class="grid items-start gap-3 sm:grid-cols-2 xl:grid-cols-4" data-testid="ticket-board">
    <section
      v-for="{ lane, tickets: rows } in lanes"
      :key="lane"
      :data-testid="`board-lane-${lane}`"
      :aria-labelledby="`board-lane-title-${lane}`"
      :class="['flex min-w-0 flex-col gap-2 rounded-lg border border-border/60 bg-muted/50 p-3', lane === 'check' ? 'order-first sm:order-none' : '']"
    >
      <h2 :id="`board-lane-title-${lane}`" class="flex min-h-8 items-center gap-2 text-sm font-medium">
        <span :class="[TICKET_DOT_CLASS, statusDotClass(LANE_DOT[lane])]" aria-hidden="true" />
        {{ t(`tickets.lane.${lane}`) }}
        <span class="font-mono text-xs font-normal tabular-nums text-muted-foreground">{{ lane === 'done' && !filtering ? recent.length : rows.length }}</span>
        <span v-if="lane === 'done' && !filtering" class="text-xs font-normal text-muted-foreground">{{ t('tickets.lane.recent', { days: DONE_DAYS }) }}</span>
      </h2>
      <TicketCard
        v-for="ticket in cardsOf(lane, rows)"
        :key="ticket.id"
        :ticket="ticket"
        :project-slug="projectSlug"
        :now="now"
        @open="emit('open-ticket', ticket)"
        @changed="emit('changed')"
      />
      <p v-if="lane !== 'done' && rows.length === 0" class="px-1 py-2 text-sm text-muted-foreground">{{ t(`tickets.lane.empty.${lane}`) }}</p>
      <template v-if="lane === 'done' && !filtering && done.length > 0">
        <Button variant="ghost" size="sm" class="text-link" data-testid="board-done-toggle" :aria-expanded="doneOpen" @click="doneOpen = !doneOpen">
          {{ t(doneOpen ? 'tickets.lane.hideDone' : 'tickets.lane.showDone') }}
        </Button>
        <Button v-if="doneOpen && olderCount > 0" variant="ghost" size="sm" class="text-link" data-testid="board-done-older" @click="showOlder = !showOlder">
          {{ showOlder ? t('tickets.lane.hideOlder') : t('tickets.lane.showOlder', { n: olderCount }) }}
        </Button>
      </template>
    </section>
  </div>
</template>
