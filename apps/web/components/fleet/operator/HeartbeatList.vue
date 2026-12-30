<template>
  <section class="space-y-3" data-testid="fleet-operator-heartbeats">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="text-sm font-semibold">{{ t('fleet.operator.heartbeats.title') }}</h2>
      <Button v-if="canCreate" type="button" data-testid="fleet-heartbeat-add" @click="openCreate">
        {{ t('fleet.operator.heartbeats.add') }}
      </Button>
    </div>

    <p v-if="forbidden" class="text-sm text-muted-foreground" data-testid="fleet-heartbeat-forbidden">{{ t('fleet.common.adminOnly') }}</p>
    <template v-else>
      <p v-if="stale" role="status" class="text-sm text-status-review" data-testid="fleet-heartbeat-stale">{{ t('fleet.common.stale') }}</p>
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
              @click="openEdit(row.heartbeat)"
            >{{ t('fleet.operator.heartbeats.edit') }}</Button>
            <Button
              v-if="canRotate"
              type="button"
              variant="outline"
              data-testid="fleet-heartbeat-token"
              :data-heartbeat="row.heartbeat.id"
              @click="askRotate(row.heartbeat)"
            >{{ t('fleet.operator.heartbeats.newToken') }}</Button>
            <Button
              v-if="canDelete"
              type="button"
              variant="outline"
              data-testid="fleet-heartbeat-delete"
              :data-heartbeat="row.heartbeat.id"
              @click="askDelete(row.heartbeat)"
            >{{ t('fleet.operator.heartbeats.delete') }}</Button>
          </div>
        </li>
      </ul>
    </template>

    <!-- The key remounts the form for another heartbeat, so its fields always open on that one's values. -->
    <HeartbeatForm v-if="formOpen" :key="editing?.id ?? 'new'" :heartbeat="editing" @submit="onFormSubmit" @close="closeForm" />
    <HeartbeatTokenDialog v-if="token !== null" :line="tokenLine" @close="token = null" />
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useHeartbeats } from '~/composables/useHeartbeats'
import { ageParts } from '~/lib/fleet-age'
import type { AgeParts } from '~/lib/fleet-age'
import { secParts } from '~/lib/fleet-dashboard'
import { HEARTBEAT_STATES, heartbeatLine } from '~/lib/heartbeat-types'
import type { HeartbeatDto, HeartbeatFormValues } from '~/lib/heartbeat-types'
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

const { data, now, stale, forbidden, read, start, stop, create, update, rotateToken, remove } = useHeartbeats()

const formOpen = ref(false)
const editing = ref<HeartbeatDto | null>(null)
/** The one token of the last create or rotation, until its dialog is closed. */
const token = ref<string | null>(null)

/** The address of the page: the line an operator adds is only ever pinged from inside koda's reach. */
const origin = computed(() => (typeof window === 'undefined' ? '' : window.location.origin))
const tokenLine = computed(() => (token.value === null ? '' : heartbeatLine(origin.value, token.value)))

function stateText(state: string): string {
  return (HEARTBEAT_STATES as readonly string[]).includes(state)
    ? t(`fleet.operator.heartbeats.state.${state}`)
    : t('fleet.operator.heartbeats.state.unknown', { code: state })
}

const ago = (age: AgeParts): string => t(`fleet.common.ago.${age.unit}`, { n: age.n })
const span = (sec: number): string => {
  const parts = secParts(sec)
  return t(`fleet.common.duration.${parts.unit}`, { n: parts.n })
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
  }))
})

const empty = computed(() => data.value !== null && now.value !== null && rows.value.length === 0)

function openCreate(): void {
  editing.value = null
  formOpen.value = true
}

function openEdit(heartbeat: HeartbeatDto): void {
  editing.value = heartbeat
  formOpen.value = true
}

function closeForm(): void {
  formOpen.value = false
  editing.value = null
}

/**
 * The form only validated and handed over the values: the write, its toast and the token dialog are
 * here. A refusal toasts `extractApiError` and leaves the form open with what was typed; a pending
 * approval changes nothing and shows no token.
 */
async function onFormSubmit(payload: { id: string | null; values: HeartbeatFormValues }): Promise<void> {
  try {
    const answer = payload.id === null
      ? await create(payload.values)
      : await update(payload.id, payload.values)
    if (answer.kind === 'pending') {
      toast.success(t('fleet.operator.checks.pending'))
      closeForm()
      return
    }
    if ('token' in answer.value) token.value = answer.value.token
    closeForm()
    await read()
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}

/** A new token replaces the old one at once, so it asks first. */
async function askRotate(heartbeat: HeartbeatDto): Promise<void> {
  const ok = await confirm({
    title: t('fleet.operator.heartbeats.confirmTokenTitle', { name: heartbeat.name }),
    body: t('fleet.operator.heartbeats.confirmTokenBody'),
    confirmLabel: t('fleet.operator.heartbeats.confirmTokenAction'),
    destructive: true,
  })
  if (!ok) return
  try {
    const answer = await rotateToken(heartbeat.id)
    if (answer.kind === 'pending') {
      toast.success(t('fleet.operator.checks.pending'))
      return
    }
    token.value = answer.value.token
    await read()
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}

async function askDelete(heartbeat: HeartbeatDto): Promise<void> {
  const ok = await confirm({
    title: t('fleet.operator.heartbeats.confirmDeleteTitle', { name: heartbeat.name }),
    body: t('fleet.operator.heartbeats.confirmDeleteBody'),
    confirmLabel: t('fleet.operator.heartbeats.confirmDeleteAction'),
    destructive: true,
  })
  if (!ok) return
  try {
    const answer = await remove(heartbeat.id)
    if (answer.kind === 'pending') {
      toast.success(t('fleet.operator.checks.pending'))
      return
    }
    await read()
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}

onMounted(start)
onBeforeUnmount(stop)
</script>
