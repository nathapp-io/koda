<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useFleetOperator } from '~/composables/useFleetOperator'

definePageMeta({ layout: 'default' })

/**
 * US-006: what koda's own checks found, across every project (global admins; others see the 403 note).
 * US-007 adds the Checks section: switching a check off asks first, because it closes that check's
 * open findings; the write is approval-gated, so it can answer a pending approval instead of a check.
 * US-013 adds the Actions section between Findings and Checks: one switch per action the operator
 * may do by itself (neither direction asks first, because switching off closes nothing) and the log
 * of what it did.
 *
 * Both sections wait for the overview's `generatedAt`: ages are measured from the server's time, and
 * until that reference arrives — or when the overview fails — the browser's clock is never used in its
 * place, so no finding, action or check renders an age at all (B2).
 */
const { t } = useI18n()
const toast = useAppToast()
const { confirm } = useConfirm()
const {
  data, findings, actionLog, findingState, projectId, page, actionPage, forbidden, stale, loadFailed, now, hasActions,
  start, stop, setFindingState, setProjectId, setPage, setActionPage, refresh, setCheckEnabled, setActionEnabled,
} = useFleetOperator()

/** The secret store subject links to the admin secrets page, which needs its own permission. */
const { permissions } = useGlobalPermissions()
const canReadSecrets = computed(() => permissions.value.has('fleet.secret.read'))
/** The check switch's own key: without it a switch is shown disabled (`useConfirm` and the write both need it). */
const canUpdateChecks = computed(() => permissions.value.has('fleet.operator.check.update'))
/** US-013: the action switch's own key; without it the action switches are shown disabled. */
const canUpdateActions = computed(() => permissions.value.has('fleet.operator.action.update'))
/**
 * US-010: the Heartbeats section is its own component with its own poll, so it is mounted only for a
 * viewer who may read heartbeats — nothing is ever read from `/fleet/heartbeats` without the key.
 */
const canReadHeartbeats = computed(() => permissions.value.has('fleet.heartbeat.read'))
/**
 * US-011: the same for the Environments section below the heartbeats — nothing is ever read from
 * `/fleet/environments` without `fleet.environment.read`.
 */
const canReadEnvironments = computed(() => permissions.value.has('fleet.environment.read'))

const checks = computed(() => data.value?.checks ?? [])
/** US-013: the switches come from the overview; an overview without `actions` shows no section. */
const actionSwitches = computed(() => data.value?.actions ?? [])

const projectOptions = computed(() => [
  { value: '', label: t('fleet.operator.findings.allProjects') },
  ...(data.value?.projects ?? []).map((project) => ({ value: project.id, label: project.slug })),
])

/**
 * US-007: switch one check. Switching off closes the check's open findings, so it asks through
 * `useConfirm` first; switching on does not ask. A pending approval changes nothing and a failure
 * changes nothing either, so the switch keeps the value the overview still carries — a done write is
 * the check itself, applied in `useFleetOperator`, and both routes are read again after it.
 */
async function toggleCheck(payload: { id: string; name: string; enabled: boolean }): Promise<void> {
  if (!canUpdateChecks.value) return
  if (!payload.enabled) {
    const ok = await confirm({
      title: t('fleet.operator.checks.confirmTitle', { name: payload.name }),
      body: t('fleet.operator.checks.confirmBody'),
      confirmLabel: t('fleet.operator.checks.confirmAction'),
      destructive: true,
    })
    if (!ok) return
  }
  try {
    const result = await setCheckEnabled(payload.id, payload.enabled)
    if (result.kind === 'pending') {
      toast.success(t('fleet.operator.checks.pending'))
      return
    }
    await refresh()
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}

/**
 * US-013: switch one action. Unlike a check, neither direction asks first: switching an action off
 * starts nothing new and closes nothing. A pending approval changes nothing and a failure changes
 * nothing either, so the switch keeps the value the overview still carries — a done write is the
 * action itself, applied in `useFleetOperator`, and the page's routes are read again after it.
 */
async function toggleAction(payload: { id: string; name: string; enabled: boolean }): Promise<void> {
  if (!canUpdateActions.value) return
  try {
    const result = await setActionEnabled(payload.id, payload.enabled)
    if (result.kind === 'pending') {
      toast.success(t('fleet.operator.actions.pending'))
      return
    }
    await refresh()
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}

onMounted(start)
onBeforeUnmount(stop)
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('fleet.operator.title')" :subtitle="t('fleet.operator.subtitle')" />
    <p v-if="forbidden" class="text-sm text-muted-foreground" data-testid="fleet-operator-forbidden">{{ t('fleet.common.adminOnly') }}</p>
    <template v-else>
      <p v-if="stale" role="status" class="text-sm text-status-review" data-testid="fleet-operator-stale">{{ t('fleet.operator.stale') }}</p>
      <ErrorState v-if="loadFailed" data-testid="fleet-operator-load-failed" @retry="refresh()" />

      <section class="space-y-3" data-testid="fleet-operator-findings">
        <h2 class="text-sm font-semibold">{{ t('fleet.operator.findings.title') }}</h2>
        <div class="flex flex-wrap items-end gap-4">
          <div class="flex items-center gap-2" role="group" :aria-label="t('fleet.operator.findings.stateLabel')">
            <Button
              :variant="findingState === 'open' ? 'secondary' : 'ghost'"
              :aria-pressed="findingState === 'open'"
              data-testid="fleet-operator-findings-open"
              @click="setFindingState('open')"
            >{{ t('fleet.operator.findings.open') }}</Button>
            <Button
              :variant="findingState === 'closed' ? 'secondary' : 'ghost'"
              :aria-pressed="findingState === 'closed'"
              data-testid="fleet-operator-findings-closed"
              @click="setFindingState('closed')"
            >{{ t('fleet.operator.findings.closed') }}</Button>
          </div>
          <label class="flex flex-col gap-1 text-xs text-muted-foreground">
            {{ t('fleet.operator.findings.project') }}
            <FleetNativeSelect
              :model-value="projectId ?? ''"
              :options="projectOptions"
              testid="fleet-operator-project"
              @update:model-value="setProjectId($event === '' ? null : $event)"
            />
          </label>
        </div>

        <FleetOperatorFindingList
          v-if="findings !== null && now !== null"
          :findings="findings.records"
          :state="findingState"
          :now="now"
          :has-prev="findings.hasPrev"
          :has-next="findings.hasNext"
          :can-read-secrets="canReadSecrets"
          @newer="setPage(page - 1)"
          @older="setPage(page + 1)"
        />
        <LoadingState v-else-if="!loadFailed" />
      </section>

      <!-- US-013: only an overview that carries `actions` has this section; an API without it never is asked for the log. -->
      <section v-if="hasActions && now !== null" class="space-y-3" data-testid="fleet-operator-actions">
        <h2 class="text-sm font-semibold">{{ t('fleet.operator.actions.title') }}</h2>
        <FleetOperatorActionList
          :actions="actionSwitches"
          :log="actionLog"
          :now="now"
          :disabled="!canUpdateActions"
          @toggle="toggleAction"
          @newer="setActionPage(actionPage - 1)"
          @older="setActionPage(actionPage + 1)"
        />
      </section>

      <section class="space-y-3" data-testid="fleet-operator-checks">
        <h2 class="text-sm font-semibold">{{ t('fleet.operator.checks.title') }}</h2>
        <FleetOperatorCheckList
          v-if="data !== null && now !== null"
          :checks="checks"
          :now="now"
          :disabled="!canUpdateChecks"
          @toggle="toggleCheck"
        />
      </section>

      <!-- US-010: the section holds the heartbeat poll of its own, so it is mounted only with its key. -->
      <FleetOperatorHeartbeatList v-if="canReadHeartbeats" />

      <!-- US-011: the Environments section, after the heartbeats, mounted only with its own key. -->
      <FleetOperatorEnvironmentList v-if="canReadEnvironments" />
    </template>
  </div>
</template>
