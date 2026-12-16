<script setup lang="ts">
import { computed, watch } from 'vue'
import TicketCard from '~/components/TicketCard.vue'
import { ChevronLeft, ChevronRight } from 'lucide-vue-next'
import { TICKET_DOT_CLASS, statusDotClass } from '~/lib/ticket-chips'
import { boardScrollHints } from '~/lib/ticket-board-scroll'

interface Assignee {
  kind: 'user' | 'agent'
  id: string
  name: string
}

interface Ticket {
  id: string
  ref: string
  title: string
  type: 'BUG' | 'ENHANCEMENT'
  priority: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'
  status: 'CREATED' | 'VERIFIED' | 'IN_PROGRESS' | 'VERIFY_FIX' | 'CLOSED' | 'REJECTED'
  assignee?: Assignee | null
}

const props = defineProps<{ tickets: Ticket[]; filtering?: boolean }>()

const emit = defineEmits<{
  (e: 'create'): void
  (e: 'open-ticket', ticket: Ticket): void
}>()

const { t } = useI18n()

const scrollContainer = ref<HTMLDivElement | null>(null)
const scrollHints = ref({ left: false, right: false })

function measure(): void {
  const element = scrollContainer.value
  if (!element) return
  scrollHints.value = boardScrollHints({
    scrollLeft: element.scrollLeft,
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  })
}

function scrollBy(left: number): void {
  scrollContainer.value?.scrollBy({ left, behavior: 'smooth' })
}

// R3-14: the board's own width changes after mount (layout settles, the sidebar opens) without a
// window resize, so the scroller is observed too; otherwise the cue goes stale and a column is cut.
let resizeObserver: { observe(target: Element): void; disconnect(): void } | null = null

onMounted(() => {
  measure()
  if (typeof window !== 'undefined') window.addEventListener('resize', measure)
  const Observer = (globalThis as { ResizeObserver?: new (callback: () => void) => { observe(target: Element): void; disconnect(): void } }).ResizeObserver
  if (Observer && scrollContainer.value) {
    resizeObserver = new Observer(() => measure())
    resizeObserver.observe(scrollContainer.value)
  }
})

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') window.removeEventListener('resize', measure)
  resizeObserver?.disconnect()
  resizeObserver = null
})

const COLUMNS: Ticket['status'][] = [
  'CREATED',
  'VERIFIED',
  'IN_PROGRESS',
  'VERIFY_FIX',
  'CLOSED',
  'REJECTED',
]

// Keep the workflow intact until the user filters. Empty lanes can otherwise
// push the only match entirely outside the viewport.
const visibleColumns = computed(() => props.filtering
  ? COLUMNS.filter(status => ticketsForStatus(status).length > 0)
  : COLUMNS)

// The content width changes even when the viewport does not.
watch(() => visibleColumns.value.length, measure, { flush: 'post' })

function ticketsForStatus(status: string): Ticket[] {
  return props.tickets.filter((t) => t.status === status)
}
</script>

<template>
  <div class="relative sticky top-0">
    <div
      ref="scrollContainer"
      data-testid="board-scroll-container"
      class="overflow-x-auto"
      @scroll="measure"
    >
      <div class="flex gap-3 min-w-max pb-4">
        <div
          v-for="status in visibleColumns"
          :key="status"
          :data-testid="`board-column-${status}`"
          class="w-72 flex flex-col gap-2 rounded-lg bg-muted/50 border border-border/60 p-3"
        >
          <div :data-testid="`board-column-header-${status}`" class="flex h-8 items-center justify-between mb-1">
            <div class="flex items-center gap-2">
              <span :class="[TICKET_DOT_CLASS, statusDotClass(status)]" aria-hidden="true" />
              <span class="text-sm font-medium">{{ t(`tickets.status.${status}`) }}</span>
              <span class="font-mono text-xs tabular-nums text-muted-foreground">{{ ticketsForStatus(status).length }}</span>
            </div>
            <Button
              v-if="status === 'CREATED'"
              variant="ghost"
              size="sm"
              class="h-7 text-xs text-link hover:underline whitespace-nowrap"
              @click="emit('create')"
            >
              {{ t('tickets.newTicket') }}
            </Button>
          </div>
          <TicketCard
            v-for="ticket in ticketsForStatus(status)"
            :key="ticket.id"
            :ticket="ticket"
            @open="emit('open-ticket', ticket)"
          />
        </div>
      </div>
    </div>
    <!--
      The overlays sit beside the overflow element, not inside it: a child of the scroller would be
      positioned against its content box and scroll away with the cards.
    -->
    <div v-if="scrollHints.left" data-testid="board-scroll-left" class="pointer-events-none absolute inset-y-0 left-0 z-10 flex items-center bg-gradient-to-r from-background to-transparent pl-2">
      <Button
        variant="outline"
        size="icon"
        class="pointer-events-auto"
        :aria-label="t('tickets.board.scrollLeft')"
        @click="scrollBy(-300)"
      >
        <ChevronLeft aria-hidden="true" />
      </Button>
    </div>
    <div v-if="scrollHints.right" data-testid="board-scroll-right" class="pointer-events-none absolute inset-y-0 right-0 z-10 flex items-center bg-gradient-to-l from-background to-transparent pr-2">
      <Button
        variant="outline"
        size="icon"
        class="pointer-events-auto"
        :aria-label="t('tickets.board.scrollRight')"
        @click="scrollBy(300)"
      >
        <ChevronRight aria-hidden="true" />
      </Button>
    </div>
  </div>
</template>
