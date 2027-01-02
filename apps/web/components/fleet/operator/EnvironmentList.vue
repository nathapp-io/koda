<template>
  <section class="space-y-3" data-testid="fleet-operator-environments">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="text-sm font-semibold">{{ t('fleet.operator.environments.title') }}</h2>
      <Button v-if="canCreate" type="button" data-testid="fleet-environment-add" :disabled="isBusy(FORM_WRITE)" @click="openCreate">
        {{ t('fleet.operator.environments.add') }}
      </Button>
    </div>
    <p class="text-sm text-muted-foreground">{{ t('fleet.operator.environments.subtitle') }}</p>

    <p v-if="forbidden" class="text-sm text-muted-foreground" data-testid="fleet-environment-forbidden">{{ t('fleet.common.adminOnly') }}</p>
    <template v-else>
      <p v-if="stale" role="status" class="text-sm text-status-review" data-testid="fleet-environment-stale">{{ t('fleet.common.stale') }}</p>
      <ErrorState v-if="loadFailed" data-testid="fleet-environment-load-failed" @retry="read()" />
      <p v-if="empty" class="text-sm text-muted-foreground" data-testid="fleet-environment-empty">{{ t('fleet.operator.environments.empty') }}</p>

      <ul
        v-if="rows.length > 0"
        class="divide-y divide-border rounded-md border border-border"
        data-testid="fleet-environment-list"
      >
        <li
          v-for="row in rows"
          :key="row.environment.id"
          class="flex flex-wrap items-start gap-3 p-3"
          data-testid="fleet-environment-row"
          :data-environment="row.environment.id"
        >
          <div class="min-w-0 flex-1 space-y-1">
            <div class="flex flex-wrap items-baseline gap-x-2">
              <span class="font-medium" data-testid="fleet-environment-name">{{ row.environment.name }}</span>
              <span class="text-sm text-muted-foreground" data-testid="fleet-environment-repo">{{ row.environment.repo }}</span>
              <Badge v-if="row.notWatched" variant="secondary" data-testid="fleet-environment-not-watched">
                {{ t('fleet.operator.environments.notWatched') }}
              </Badge>
            </div>
            <p class="text-sm" data-testid="fleet-environment-version">{{ row.version }}</p>
            <p class="text-sm text-muted-foreground" data-testid="fleet-environment-release">{{ row.release }}</p>
            <p class="text-sm text-muted-foreground" data-testid="fleet-environment-read">{{ row.lastRead }}</p>
          </div>
          <div class="flex shrink-0 flex-wrap gap-2">
            <Button
              v-if="canUpdate"
              type="button"
              variant="outline"
              data-testid="fleet-environment-edit"
              :data-environment="row.environment.id"
              :disabled="row.busy"
              @click="openEdit(row.environment)"
            >{{ t('fleet.operator.environments.edit') }}</Button>
            <Button
              v-if="canDelete"
              type="button"
              variant="outline"
              data-testid="fleet-environment-delete"
              :data-environment="row.environment.id"
              :disabled="row.busy"
              @click="askDelete(row.environment)"
            >{{ t('fleet.operator.environments.delete') }}</Button>
          </div>
        </li>
      </ul>
    </template>

    <!-- The key remounts the form for another environment, so its fields always open on that one's values. -->
    <EnvironmentForm
      v-if="formOpen"
      :key="editing?.id ?? 'new'"
      :environment="editing"
      :busy="isBusy(FORM_WRITE)"
      @submit="onFormSubmit"
      @close="closeForm()"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useFleetEnvironments } from '~/composables/useFleetEnvironments'
import { ageParts } from '~/lib/fleet-age'
import type { AgeParts } from '~/lib/fleet-age'
import type { FleetEnvironmentDto, FleetEnvironmentFormSubmit } from '~/lib/fleet-environment-types'
import EnvironmentForm from '~/components/fleet/operator/EnvironmentForm.vue'

/**
 * US-011: the Environments section of the Operator page (the model of `HeartbeatList.vue`). It holds
 * the composable with its own poll, so the route is read only by someone who holds
 * `fleet.environment.read` (the page mounts the section only then): on open, every 15 seconds while
 * the tab is visible, and after every write.
 *
 * Each write control is gated on its own key; a write the approval gate holds answers a pending
 * request instead of its result, which toasts and changes nothing. Deleting asks through
 * `useConfirm` first. A refusal toasts `extractApiError` and leaves the form open with what was typed.
 */
const { t } = useI18n()
const toast = useAppToast()
const { confirm } = useConfirm()
const { permissions } = useGlobalPermissions()

const canCreate = computed(() => permissions.value.has('fleet.environment.create'))
const canUpdate = computed(() => permissions.value.has('fleet.environment.update'))
const canDelete = computed(() => permissions.value.has('fleet.environment.delete'))

const { data, now, stale, loadFailed, forbidden, read, start, stop, create, update, remove } = useFleetEnvironments()

const formOpen = ref(false)
const editing = ref<FleetEnvironmentDto | null>(null)
/**
 * Which open of the form is on screen. A write belongs to the form that sent it: the dialog can be
 * dismissed and another environment opened while the request is still out, and the first answer
 * must not close that other form or throw away what was typed in it.
 */
let openedForm = 0
const formInstance = ref(0)

/**
 * The writes that are out right now, by key (`form`, `delete:<id>`), as in `HeartbeatList`: a write
 * the API has not answered yet is never sent twice, its controls are disabled while it runs, and
 * the key is cleared in a `finally` so a done, pending or failed write leaves them usable again.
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

/** The form's own write, whichever environment (or new one) it is for. */
const FORM_WRITE = 'form'
const deleteKey = (id: string): string => `delete:${id}`

const ago = (age: AgeParts): string => t(`fleet.common.ago.${age.unit}`, { n: age.n })

const rows = computed(() => {
  const at = now.value
  return (data.value?.environments ?? []).map((environment) => ({
    environment,
    version: environment.version ?? t('fleet.operator.environments.notReadYet'),
    release: t('fleet.operator.environments.latestRelease', {
      tag: environment.releaseTag ?? t('fleet.operator.environments.noRelease'),
    }),
    lastRead: readText(environment, at),
    /** The repository's release watch is off: koda reads nothing from this environment. */
    notWatched: environment.watching === false,
    /** A write of this row is out: Edit and Delete wait for its answer. */
    busy: isBusy(deleteKey(environment.id)),
  }))
})

/** When the version was last read; an environment never read says so. */
function readText(environment: FleetEnvironmentDto, at: Date): string {
  const age = ageParts(environment.readAt, at)
  if (age === null) return t('fleet.operator.environments.neverRead')
  return t('fleet.operator.environments.lastRead', { age: ago(age) })
}

const empty = computed(() => data.value !== null && rows.value.length === 0)

function openCreate(): void {
  editing.value = null
  formOpen.value = true
  formInstance.value = ++openedForm
}

function openEdit(environment: FleetEnvironmentDto): void {
  editing.value = environment
  formOpen.value = true
  formInstance.value = ++openedForm
}

/**
 * Close the form. Without an instance this is the form's own dismissal; with one, only that open is
 * closed, so a write that finishes after the dialog was dismissed and another one opened leaves the
 * open form and its input alone.
 */
function closeForm(instance?: number): void {
  if (instance !== undefined && instance !== formInstance.value) return
  formOpen.value = false
  editing.value = null
}

/**
 * The form only validated and handed over the values: the write and its toast are here. An edit that
 * changed nothing sends nothing at all and just closes; a refusal toasts `extractApiError` and keeps
 * the form open with what was typed; a pending approval changes nothing and toasts its notice.
 */
async function onFormSubmit(payload: FleetEnvironmentFormSubmit): Promise<void> {
  if (!beginWrite(FORM_WRITE)) return
  // The form that sent this write: its answer closes that open only.
  const instance = formInstance.value
  try {
    if (payload.id !== null && Object.keys(payload.values).length === 0) {
      closeForm(instance)
      return
    }
    const answer = payload.id === null
      ? await create(payload.values)
      : await update(payload.id, payload.values)
    if (answer.kind === 'pending') {
      toast.success(t('fleet.operator.environments.pending'))
      closeForm(instance)
      return
    }
    closeForm(instance)
    await read()
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  } finally {
    endWrite(FORM_WRITE)
  }
}

/** A delete cannot be undone, so it asks first, and only one is ever asked for. */
async function askDelete(environment: FleetEnvironmentDto): Promise<void> {
  const key = deleteKey(environment.id)
  if (isBusy(key)) return
  const ok = await confirm({
    title: t('fleet.operator.environments.confirmDeleteTitle', { name: environment.name }),
    body: t('fleet.operator.environments.confirmDeleteBody'),
    confirmLabel: t('fleet.operator.environments.confirmDeleteAction'),
    destructive: true,
  })
  if (!ok) return
  // The confirm is awaited: another click may have started this same delete while it was open.
  if (!beginWrite(key)) return
  try {
    const answer = await remove(environment.id)
    if (answer.kind === 'pending') {
      toast.success(t('fleet.operator.environments.pending'))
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
