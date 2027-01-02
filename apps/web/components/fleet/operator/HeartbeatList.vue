<template>
  <section class="space-y-3" data-testid="fleet-operator-heartbeats">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="text-sm font-semibold">{{ t('fleet.operator.heartbeats.title') }}</h2>
      <Button v-if="canCreate" type="button" data-testid="fleet-heartbeat-add" :disabled="isBusy(FORM_WRITE)" @click="openCreate">
        {{ t('fleet.operator.heartbeats.add') }}
      </Button>
    </div>

    <p v-if="forbidden" class="text-sm text-muted-foreground" data-testid="fleet-heartbeat-forbidden">{{ t('fleet.common.adminOnly') }}</p>
    <template v-else>
      <p v-if="stale" role="status" class="text-sm text-status-review" data-testid="fleet-heartbeat-stale">{{ t('fleet.common.stale') }}</p>
      <ErrorState v-if="loadFailed" data-testid="fleet-heartbeat-load-failed" @retry="read()" />
      <p v-if="empty" class="text-sm text-muted-foreground" data-testid="fleet-heartbeat-empty">{{ t('fleet.operator.heartbeats.empty') }}</p>

      <ul
        v-if="rows.length > 0"
        class="divide-y divide-border rounded-md border border-border"
        data-testid="fleet-heartbeat-list"
      >
        <li
          v-for="row in rows"
          :key="row.heartbeat.id"
          class="flex flex-wrap items-start gap-3 p-3"
          data-testid="fleet-heartbeat-row"
          :data-heartbeat="row.heartbeat.id"
        >
          <div class="min-w-0 flex-1 space-y-1">
            <div class="flex flex-wrap items-baseline gap-x-2">
              <span class="font-medium" data-testid="fleet-heartbeat-name">{{ row.heartbeat.name }}</span>
              <span class="text-sm" data-testid="fleet-heartbeat-state">{{ row.state }}</span>
            </div>
            <p class="text-sm" data-testid="fleet-heartbeat-ping">{{ row.ping }}</p>
            <p class="text-sm text-muted-foreground" data-testid="fleet-heartbeat-schedule">{{ row.schedule }}</p>
          </div>
          <div class="flex shrink-0 flex-wrap gap-2">
            <Button
              v-if="canUpdate"
              type="button"
              variant="outline"
              data-testid="fleet-heartbeat-edit"
              :data-heartbeat="row.heartbeat.id"
              :disabled="row.busy"
              @click="openEdit(row.heartbeat)"
            >{{ t('fleet.operator.heartbeats.edit') }}</Button>
            <Button
              v-if="canRotate"
              type="button"
              variant="outline"
              data-testid="fleet-heartbeat-token"
              :data-heartbeat="row.heartbeat.id"
              :disabled="row.busy"
              @click="askRotate(row.heartbeat)"
            >{{ t('fleet.operator.heartbeats.newToken') }}</Button>
            <Button
              v-if="canDelete"
              type="button"
              variant="outline"
              data-testid="fleet-heartbeat-delete"
              :data-heartbeat="row.heartbeat.id"
              :disabled="row.busy"
              @click="askDelete(row.heartbeat)"
            >{{ t('fleet.operator.heartbeats.delete') }}</Button>
          </div>
        </li>
      </ul>
    </template>

    <!-- The key remounts the form at every open, so its fields always start on that heartbeat's values. -->
    <HeartbeatForm
      v-if="formOpen"
      :key="formInstance"
      :heartbeat="editing"
      :busy="isBusy(FORM_WRITE)"
      @submit="onFormSubmit"
      @close="closeForm()"
    />
    <!-- One token at a time, the oldest first: a second one waits until the first was copied and closed. -->
    <HeartbeatTokenDialog
      v-if="shownToken !== null"
      :key="shownToken.token"
      :name="shownToken.name"
      :line="tokenLine"
      @close="tokens = tokens.slice(1)"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useHeartbeats } from '~/composables/useHeartbeats'
import { ageParts } from '~/lib/fleet-age'
import type { AgeParts } from '~/lib/fleet-age'
import { HEARTBEAT_STATES, heartbeatLine, splitDuration } from '~/lib/heartbeat-types'
import type { HeartbeatCreated, HeartbeatDto, HeartbeatFormValues } from '~/lib/heartbeat-types'
import HeartbeatForm from '~/components/fleet/operator/HeartbeatForm.vue'
import HeartbeatTokenDialog from '~/components/fleet/operator/HeartbeatTokenDialog.vue'

/**
 * US-010: the Heartbeats section of the Operator page. It holds the composable with its own poll, so
 * the route is read only by someone who holds `fleet.heartbeat.read` (the page mounts the section
 * only then): on open, every 15 seconds while the tab is visible, and after every write.
 *
 * Every age runs from the answer's `generatedAt` through the composable's `now`, never from the
 * browser's clock. Each write control is gated on its own key; a write the approval gate holds
 * answers a pending request instead of its result, which toasts and opens no token dialog. The two
 * writes a person cannot undo by hand — a new token and a delete — ask through `useConfirm` first.
 */
const { t } = useI18n()
const toast = useAppToast()
const { confirm } = useConfirm()
const { permissions } = useGlobalPermissions()

const canCreate = computed(() => permissions.value.has('fleet.heartbeat.create'))
const canUpdate = computed(() => permissions.value.has('fleet.heartbeat.update'))
const canRotate = computed(() => permissions.value.has('fleet.heartbeat.token.rotate'))
const canDelete = computed(() => permissions.value.has('fleet.heartbeat.delete'))

const { data, now, stale, loadFailed, forbidden, read, start, stop, create, update, rotateToken, remove } = useHeartbeats()

const formOpen = ref(false)
const editing = ref<HeartbeatDto | null>(null)
/** Which open of the form is showing; a write's answer closes only the open that sent it. */
const formInstance = ref(0)
/**
 * The tokens of the creates and rotations that answered, each until its dialog is closed. A queue,
 * because two rotations can answer before the first dialog is closed, and a token shown never again
 * must not be replaced by the next one.
 */
const tokens = ref<{ name: string; token: string }[]>([])
const shownToken = computed(() => tokens.value[0] ?? null)

/**
 * Review F1: the writes that are out right now, by key (`form`, `rotate:<id>`, `delete:<id>`).
 *
 * A write the API has not answered yet must never be sent twice: a second rotation would replace
 * the token the first answer is about to show, and two answers arriving in the other order would
 * leave the dialog showing a token that no longer works. So a click on a write already out is
 * dropped (no confirm, no request), its row's controls are disabled while it runs, and the key is
 * cleared in a `finally` so a done, pending or failed write all leave the row usable again.
 */
const writes = ref<Record<string, boolean>>({})
const isBusy = (key: string): boolean => writes.value[key] === true

/** Claims a write key; false when that write is already out. */
function beginWrite(key: string): boolean {
  if (isBusy(key)) return false
  writes.value = { ...writes.value, [key]: true }
  return true
}

/** Releases a write key, so the control can be used again whatever the answer was. */
function endWrite(key: string): void {
  const next = { ...writes.value }
  delete next[key]
  writes.value = next
}

/** The form's own write, whichever heartbeat (or new one) it is for. */
const FORM_WRITE = 'form'
const rotateKey = (id: string): string => `rotate:${id}`
const deleteKey = (id: string): string => `delete:${id}`

/** The address of the page: the line an operator adds is only ever pinged from inside koda's reach. */
const origin = computed(() => (typeof window === 'undefined' ? '' : window.location.origin))
const tokenLine = computed(() => (shownToken.value === null ? '' : heartbeatLine(origin.value, shownToken.value.token)))

function stateText(state: string): string {
  return (HEARTBEAT_STATES as readonly string[]).includes(state)
    ? t(`fleet.operator.heartbeats.state.${state}`)
    : t('fleet.operator.heartbeats.state.unknown', { code: state })
}

const ago = (age: AgeParts): string => t(`fleet.common.ago.${age.unit}`, { n: age.n })
/** A period as it was set: 90 minutes stays 90m, where an age would be rounded down to 1h. */
const PERIOD_UNIT = { minutes: 'm', hours: 'h', days: 'd' } as const
const span = (sec: number): string => {
  const { amount, unit } = splitDuration(sec)
  return t(`fleet.common.duration.${PERIOD_UNIT[unit]}`, { n: amount })
}

/** When it last pinged and whether that ping failed; a heartbeat never pinged says so. */
function pingText(heartbeat: HeartbeatDto, at: Date): string {
  const age = ageParts(heartbeat.lastPingAt, at)
  if (age === null) return t('fleet.operator.heartbeats.neverPinged')
  return heartbeat.lastPingOk === false
    ? t('fleet.operator.heartbeats.lastPingFailed', { age: ago(age) })
    : t('fleet.operator.heartbeats.lastPing', { age: ago(age) })
}

const scheduleText = (heartbeat: HeartbeatDto): string =>
  t('fleet.operator.heartbeats.schedule', { interval: span(heartbeat.intervalSec), grace: span(heartbeat.graceSec) })

const rows = computed(() => {
  const at = now.value
  if (at === null) return []
  return (data.value?.heartbeats ?? []).map((heartbeat) => ({
    heartbeat,
    state: stateText(heartbeat.state),
    ping: pingText(heartbeat, at),
    schedule: scheduleText(heartbeat),
    /** A write of this row is out: Edit, New token and Delete wait for its answer. */
    busy: isBusy(rotateKey(heartbeat.id)) || isBusy(deleteKey(heartbeat.id)),
  }))
})

const empty = computed(() => data.value !== null && now.value !== null && rows.value.length === 0)

function openCreate(): void {
  editing.value = null
  formOpen.value = true
  formInstance.value += 1
}

function openEdit(heartbeat: HeartbeatDto): void {
  editing.value = heartbeat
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

/**
 * The form only validated and handed over the values: the write, its toast and the token dialog are
 * here. A refusal toasts `extractApiError` and leaves the form open with what was typed; a pending
 * approval changes nothing and shows no token. A second submit while one is out is dropped (F1).
 */
async function onFormSubmit(payload: { id: string | null; values: HeartbeatFormValues }): Promise<void> {
  if (!beginWrite(FORM_WRITE)) return
  const instance = formInstance.value
  try {
    const answer = payload.id === null
      ? await create(payload.values)
      : await update(payload.id, payload.values)
    if (answer.kind === 'pending') {
      toast.success(t('fleet.operator.checks.pending'))
      closeForm(instance)
      return
    }
    if ('token' in answer.value) showToken(answer.value)
    closeForm(instance)
    await read()
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  } finally {
    endWrite(FORM_WRITE)
  }
}

function showToken(created: HeartbeatCreated): void {
  tokens.value = [...tokens.value, { name: created.heartbeat.name, token: created.token }]
}

/** A new token replaces the old one at once, so it asks first, and only one is ever asked for. */
async function askRotate(heartbeat: HeartbeatDto): Promise<void> {
  const key = rotateKey(heartbeat.id)
  if (isBusy(key)) return
  const ok = await confirm({
    title: t('fleet.operator.heartbeats.confirmTokenTitle', { name: heartbeat.name }),
    body: t('fleet.operator.heartbeats.confirmTokenBody'),
    confirmLabel: t('fleet.operator.heartbeats.confirmTokenAction'),
    destructive: true,
  })
  if (!ok) return
  // The confirm is awaited: another click may have started this same rotation while it was open.
  if (!beginWrite(key)) return
  try {
    const answer = await rotateToken(heartbeat.id)
    if (answer.kind === 'pending') {
      toast.success(t('fleet.operator.checks.pending'))
      return
    }
    showToken(answer.value)
    await read()
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  } finally {
    endWrite(key)
  }
}

async function askDelete(heartbeat: HeartbeatDto): Promise<void> {
  const key = deleteKey(heartbeat.id)
  if (isBusy(key)) return
  const ok = await confirm({
    title: t('fleet.operator.heartbeats.confirmDeleteTitle', { name: heartbeat.name }),
    body: t('fleet.operator.heartbeats.confirmDeleteBody'),
    confirmLabel: t('fleet.operator.heartbeats.confirmDeleteAction'),
    destructive: true,
  })
  if (!ok) return
  if (!beginWrite(key)) return
  try {
    const answer = await remove(heartbeat.id)
    if (answer.kind === 'pending') {
      toast.success(t('fleet.operator.checks.pending'))
      return
    }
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
