<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useReminders } from '~/composables/useReminders'
import ReminderForm from '~/components/reminders/ReminderForm.vue'
import { isReminderDue, isReminderRepeat, reminderWhen } from '~/lib/reminder-types'
import type { ReminderDto, ReminderFormValues } from '~/lib/reminder-types'

definePageMeta({ layout: 'default' })

/**
 * US-011: a user's own reminders. Every signed-in user keeps their own, so nothing here is gated on a
 * permission key; the API answers only the caller's rows.
 *
 * The list is read when the page opens, again after every write, and every 60 seconds while the tab
 * is visible (`useReminders`). The open/done switch reads the other listing. Each row shows the
 * reminder's text, when it happens in its own time zone, how it repeats and its project; a due one is
 * marked and has *Done*. Deleting asks through `useConfirm` first, and a failed write toasts
 * `extractApiError` and leaves what was typed in the form.
 */
const { t, locale } = useI18n()
const toast = useAppToast()
const { confirm } = useConfirm()

const {
  state, data, rows, failed, stale, hasNext, hasPrev, page, pageCount, projects, projectsFailed,
  read, setState, nextPage, prevPage, start, stop, create, update, acknowledge, remove,
} = useReminders()

const formOpen = ref(false)
const editing = ref<ReminderDto | null>(null)
/** Which open of the form is showing; a write's answer closes only the open that sent it. */
const formInstance = ref(0)

/**
 * The writes that are out right now, by key (`form`, `ack:<id>`, `delete:<id>`). A click on a write
 * already out is dropped, its row's controls are disabled while it runs, and the key is released in a
 * `finally` so a done or refused write leaves the row usable again.
 */
const writes = ref<Record<string, boolean>>({})
const isBusy = (key: string): boolean => writes.value[key] === true

function beginWrite(key: string): boolean {
  if (isBusy(key)) return false
  writes.value = { ...writes.value, [key]: true }
  return true
}

function endWrite(key: string): void {
  const next = { ...writes.value }
  delete next[key]
  writes.value = next
}

/** The form's own write, whichever reminder (or new one) it is for. */
const FORM_WRITE = 'form'
const ackKey = (id: string): string => `ack:${id}`
const deleteKey = (id: string): string => `delete:${id}`

const rowsView = computed(() => rows.value.map((reminder) => ({
  reminder,
  due: isReminderDue(reminder),
  /** The date and time in the reminder's own time zone, never the browser's. */
  when: reminderWhen(reminder, locale.value),
  repeat: isReminderRepeat(reminder.repeat)
    ? t(`reminders.repeat.${reminder.repeat}`)
    : t('reminders.repeat.unknown', { code: reminder.repeat }),
  project: reminder.project?.slug ?? null,
  busy: isBusy(ackKey(reminder.id)) || isBusy(deleteKey(reminder.id)),
})))

const empty = computed(() => data.value !== null && rowsView.value.length === 0)

function openCreate(): void {
  editing.value = null
  formOpen.value = true
  formInstance.value += 1
}

function openEdit(reminder: ReminderDto): void {
  editing.value = reminder
  formOpen.value = true
  formInstance.value += 1
}

/**
 * Close the form. Without an instance this is the form's own dismissal; with one, only that open is
 * closed, so a write that answers after the dialog was dismissed and another one opened leaves the
 * open form and its input alone (as in `EnvironmentList`).
 */
function closeForm(instance?: number): void {
  if (instance !== undefined && instance !== formInstance.value) return
  formOpen.value = false
  editing.value = null
}

/** The form only validated and handed over the values: the write, its toast and the reload are here. */
async function onFormSubmit(payload: { id: string | null; values: ReminderFormValues }): Promise<void> {
  if (!beginWrite(FORM_WRITE)) return
  const instance = formInstance.value
  try {
    if (payload.id === null) await create(payload.values)
    else await update(payload.id, payload.values)
    closeForm(instance)
    await read()
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  } finally {
    endWrite(FORM_WRITE)
  }
}

/** *Done* acknowledges the due reminder: it clears `dueAt`, and a one-off is closed. */
async function onAcknowledge(reminder: ReminderDto): Promise<void> {
  const key = ackKey(reminder.id)
  if (!beginWrite(key)) return
  try {
    await acknowledge(reminder.id)
    await read()
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  } finally {
    endWrite(key)
  }
}

/** A reminder is deleted for good, so it asks first. */
async function askDelete(reminder: ReminderDto): Promise<void> {
  const key = deleteKey(reminder.id)
  if (isBusy(key)) return
  const ok = await confirm({
    title: t('reminders.confirmDelete.title', { text: reminder.text }),
    body: t('reminders.confirmDelete.body'),
    confirmLabel: t('reminders.confirmDelete.action'),
    destructive: true,
  })
  if (!ok) return
  // The confirm is awaited: another click may have started this same delete while it was open.
  if (!beginWrite(key)) return
  try {
    await remove(reminder.id)
    await read()
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  } finally {
    endWrite(key)
  }
}

onMounted(start)
onBeforeUnmount(stop)
</script>

<template>
  <div class="max-w-3xl space-y-4">
    <PageHeader :title="t('reminders.title')" :subtitle="t('reminders.subtitle')" />

    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2" role="group" :aria-label="t('reminders.state.label')">
        <Button
          :variant="state === 'open' ? 'secondary' : 'ghost'"
          :aria-pressed="state === 'open'"
          data-testid="reminders-state-open"
          @click="setState('open')"
        >{{ t('reminders.state.open') }}</Button>
        <Button
          :variant="state === 'done' ? 'secondary' : 'ghost'"
          :aria-pressed="state === 'done'"
          data-testid="reminders-state-done"
          @click="setState('done')"
        >{{ t('reminders.state.done') }}</Button>
      </div>
      <Button type="button" data-testid="reminders-add" :disabled="isBusy(FORM_WRITE)" @click="openCreate">
        {{ t('reminders.add') }}
      </Button>
    </div>

    <p v-if="projectsFailed" role="status" class="text-sm text-muted-foreground" data-testid="reminders-projects-failed">
      {{ t('reminders.projectsUnavailable') }}
    </p>
    <p v-if="stale" role="status" class="text-sm text-status-review" data-testid="reminders-stale">
      {{ t('reminders.stale') }}
    </p>

    <ErrorState v-if="failed && data === null" @retry="read()" />
    <LoadingState v-else-if="data === null" />
    <p v-else-if="empty" class="text-sm text-muted-foreground" data-testid="reminders-empty">{{ t('reminders.empty') }}</p>
    <ul
      v-else
      class="divide-y divide-border rounded-md border border-border"
      data-testid="reminders-list"
    >
      <li
        v-for="row in rowsView"
        :key="row.reminder.id"
        class="flex flex-wrap items-start gap-3 p-3"
        data-testid="reminder-row"
        :data-reminder="row.reminder.id"
      >
        <div class="min-w-0 flex-1 space-y-1">
          <div class="flex flex-wrap items-baseline gap-x-2">
            <span class="font-medium" data-testid="reminder-text">{{ row.reminder.text }}</span>
            <span v-if="row.due" class="text-xs font-medium text-status-review" data-testid="reminder-due">{{ t('reminders.due') }}</span>
          </div>
          <p class="text-sm" data-testid="reminder-when">{{ row.when }}</p>
          <p class="flex flex-wrap gap-x-2 text-sm text-muted-foreground">
            <span data-testid="reminder-repeat">{{ row.repeat }}</span>
            <span v-if="row.project !== null" data-testid="reminder-project">{{ row.project }}</span>
          </p>
        </div>
        <div class="flex shrink-0 flex-wrap gap-2">
          <Button
            v-if="row.due"
            type="button"
            data-testid="reminder-done"
            :data-reminder="row.reminder.id"
            :disabled="row.busy"
            @click="onAcknowledge(row.reminder)"
          >{{ t('common.done') }}</Button>
          <Button
            type="button"
            variant="outline"
            data-testid="reminder-edit"
            :data-reminder="row.reminder.id"
            :disabled="row.busy"
            @click="openEdit(row.reminder)"
          >{{ t('common.edit') }}</Button>
          <Button
            type="button"
            variant="outline"
            data-testid="reminder-delete"
            :data-reminder="row.reminder.id"
            :disabled="row.busy"
            @click="askDelete(row.reminder)"
          >{{ t('common.delete') }}</Button>
        </div>
      </li>
    </ul>

    <!-- B5: the API answers 20 rows a page and a user may keep 200 open reminders, so the listing pages. -->
    <nav
      v-if="data !== null && (hasPrev || hasNext)"
      class="flex flex-wrap items-center justify-end gap-2"
      data-testid="reminders-pagination"
      :aria-label="t('reminders.page.label')"
    >
      <Button
        type="button"
        variant="outline"
        data-testid="reminders-prev"
        :disabled="!hasPrev"
        @click="prevPage()"
      >{{ t('reminders.page.prev') }}</Button>
      <span class="text-sm text-muted-foreground" data-testid="reminders-page">
        {{ t('reminders.page.current', { current: page, pages: pageCount }) }}
      </span>
      <Button
        type="button"
        variant="outline"
        data-testid="reminders-next"
        :disabled="!hasNext"
        @click="nextPage()"
      >{{ t('reminders.page.next') }}</Button>
    </nav>

    <!-- The key remounts the form for another reminder, so its fields always open on that one's values. -->
    <ReminderForm
      v-if="formOpen"
      :key="formInstance"
      :reminder="editing"
      :projects="projects"
      :busy="isBusy(FORM_WRITE)"
      @submit="onFormSubmit"
      @close="closeForm()"
    />
  </div>
</template>
