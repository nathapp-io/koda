<script setup lang="ts">
import { computed, ref as vueRef, onBeforeUnmount } from 'vue'
import { Check, Copy } from 'lucide-vue-next'
import { TICKET_CHIP_CLASS, TICKET_DOT_CLASS, STATUS_DOT, PRIORITY_DOT, typeChipClass } from '~/lib/ticket-chips'
import { useLocalDates } from '~/lib/local-dates'

type TicketType = 'BUG' | 'ENHANCEMENT' | 'TASK' | 'QUESTION'
type TicketPriority = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'
type TicketStatus = 'CREATED' | 'VERIFIED' | 'IN_PROGRESS' | 'VERIFY_FIX' | 'CLOSED' | 'REJECTED'

interface Ticket {
  id: string
  ref: string
  title: string
  type: TicketType
  priority: TicketPriority
  status: TicketStatus
  createdAt: string
  [key: string]: unknown
}

const props = withDefaults(defineProps<{
  ticket: Ticket
  editing: boolean
  editTitle: string
  editPriority: TicketPriority
  editType: TicketType
  /** US-006: `ticket.update`; false withdraws the Edit button (the page also blocks the E shortcut). */
  canEdit?: boolean
  /** US-006: the draft an edit held when the ticket was deleted, shown as read-only text instead of the stored title. */
  readOnlyTitle?: string | null
  /** C9 D461: where Dispatch leads; null hides it (no permission, no fleet repo, or a closed ticket). */
  dispatchHref?: { path: string; query: Record<string, string> } | null
  nextStep?: { hintKey?: string; labelKey: string; href: { path: string; query?: Record<string, string> }; fixHref?: { path: string; query: Record<string, string> } } | null
}>(), { canEdit: true, readOnlyTitle: null })

const emit = defineEmits<{
  (e: 'update:editTitle', value: string): void
  (e: 'update:editPriority', value: TicketPriority): void
  (e: 'update:editType', value: TicketType): void
  (e: 'start-edit'): void
  (e: 'cancel-edit'): void
  (e: 'save'): void
}>()

const i18n = useI18n()
const { t } = i18n
const dates = useLocalDates(i18n)

const chipClass = TICKET_CHIP_CLASS
const dotClass = TICKET_DOT_CLASS

const typeClass = computed(() => typeChipClass(props.ticket.type))

const copied = vueRef(false)
let copiedTimer: ReturnType<typeof setTimeout> | undefined

async function copyRef() {
  try {
    await navigator.clipboard.writeText(props.ticket.ref)
    copied.value = true
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => { copied.value = false }, 1500)
  } catch {
    copied.value = false
  }
}

onBeforeUnmount(() => {
  if (copiedTimer) clearTimeout(copiedTimer)
})

/** R3-18: a title is one line: Enter saves (Shift+Enter is ignored too), and pasted line breaks become spaces. */
function onTitleKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter') return
  // web-ux-p2-fixes US-007: Enter can commit an IME candidate; that is not a save.
  if (event.isComposing) return
  event.preventDefault()
  emit('save')
}
function onTitleInput(value: string | number): void {
  emit('update:editTitle', String(value).replace(/\r?\n/g, ' '))
}
</script>

<template>
  <header class="min-w-0">
    <div class="flex items-center gap-2 text-xs text-muted-foreground">
      <span class="font-mono">{{ ticket.ref }}</span>
      <Button
        variant="ghost"
        size="icon"
        class="h-6 w-6"
        :aria-label="t('tickets.detail.copyRef')"
        @click="copyRef"
      >
        <Check v-if="copied" class="h-3.5 w-3.5 text-status-done" aria-hidden="true" />
        <Copy v-else class="h-3.5 w-3.5" aria-hidden="true" />
      </Button>
      <span aria-hidden="true">·</span>
      <span>{{ t('tickets.detail.opened', { date: dates.date(ticket.createdAt) }) }}</span>
    </div>

    <div class="mt-1 flex items-start justify-between gap-3">
      <h1 v-if="!editing" class="min-w-0 break-words text-2xl font-semibold leading-tight tracking-tight">
        {{ readOnlyTitle ?? ticket.title }}
      </h1>
      <!-- R3-18: a wrapping textarea, so a long title is fully visible while editing. -->
      <Textarea
        v-else
        data-testid="ticket-title-input"
        data-ticket-editor
        :model-value="editTitle"
        rows="2"
        class="min-h-0 resize-y text-2xl font-semibold"
        @keydown="onTitleKeydown"
        :placeholder="t('tickets.form.titlePlaceholder')"
        :aria-label="t('tickets.form.titleLabel')"
        @update:model-value="onTitleInput"
      />
      <div class="flex shrink-0 gap-2">
        <Button v-if="!editing && canEdit" variant="outline" size="sm" @click="emit('start-edit')">
          {{ t('common.edit') }}
        </Button>
        <template v-else-if="editing">
          <Button variant="outline" size="sm" @click="emit('cancel-edit')">
            {{ t('common.cancel') }}
          </Button>
          <Button size="sm" @click="emit('save')">
            {{ t('common.save') }}
          </Button>
        </template>
      </div>
    </div>

    <div class="mt-2.5 flex flex-wrap items-center gap-1.5">
      <span :class="chipClass" data-testid="ticket-status-chip" :data-status="ticket.status"><span :class="[dotClass, STATUS_DOT[ticket.status]]" aria-hidden="true" />{{ t(`tickets.status.${ticket.status}`) }}</span>
      <Select
        v-if="editing"
        :model-value="editType"
        @update:model-value="emit('update:editType', $event as TicketType)"
      >
        <SelectTrigger class="w-[140px]" :aria-label="t('tickets.fields.type')">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="BUG">{{ t('tickets.type.BUG') }}</SelectItem>
          <SelectItem value="ENHANCEMENT">{{ t('tickets.type.ENHANCEMENT') }}</SelectItem>
          <SelectItem value="TASK">{{ t('tickets.type.TASK') }}</SelectItem>
          <SelectItem value="QUESTION">{{ t('tickets.type.QUESTION') }}</SelectItem>
        </SelectContent>
      </Select>
      <Select
        v-if="editing"
        :model-value="editPriority"
        @update:model-value="emit('update:editPriority', $event as TicketPriority)"
      >
        <SelectTrigger class="w-[140px]" :aria-label="t('tickets.form.priority')">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="CRITICAL">{{ t('tickets.priority.CRITICAL') }}</SelectItem>
          <SelectItem value="HIGH">{{ t('tickets.priority.HIGH') }}</SelectItem>
          <SelectItem value="MEDIUM">{{ t('tickets.priority.MEDIUM') }}</SelectItem>
          <SelectItem value="LOW">{{ t('tickets.priority.LOW') }}</SelectItem>
        </SelectContent>
      </Select>
      <span v-else :class="chipClass"><span :class="[dotClass, PRIORITY_DOT[ticket.priority]]" aria-hidden="true" />{{ t(`tickets.priority.${ticket.priority}`) }}</span>
      <span :class="typeClass">{{ t(`tickets.type.${ticket.type}`) }}</span>
    </div>
    <section
      v-if="!editing && (nextStep || dispatchHref)"
      class="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/30 p-3"
      data-testid="ticket-work"
    >
      <div class="min-w-0 flex-1 basis-48" aria-live="polite">
        <h2 class="text-xs font-medium text-muted-foreground">{{ t('fleet.tickets.work.title') }}</h2>
        <p class="mt-1 text-sm font-medium">{{ t(nextStep?.hintKey ?? 'fleet.tickets.hint.dispatch') }}</p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <NuxtLink
          v-if="!editing && nextStep"
          :to="nextStep.href"
          class="inline-flex h-9 items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          data-testid="ticket-primary-action"
        >
          {{ t(nextStep.labelKey) }}
        </NuxtLink>
        <NuxtLink
          v-if="!editing && nextStep?.fixHref"
          :to="nextStep.fixHref"
          class="inline-flex h-9 items-center rounded-md border border-input px-3 text-sm hover:bg-muted"
          data-testid="ticket-fix-pr"
        >
          {{ t('fleet.tickets.next.fix') }}
        </NuxtLink>
        <NuxtLink
          v-if="!editing && dispatchHref"
          :to="dispatchHref"
          class="inline-flex h-9 items-center rounded-md border border-input px-3 text-sm hover:bg-muted"
          data-testid="ticket-fleet-dispatch"
        >
          {{ t('fleet.tickets.dispatch') }}
        </NuxtLink>
      </div>
    </section>
  </header>
</template>
