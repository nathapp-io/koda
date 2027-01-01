<script setup lang="ts">
import { computed } from 'vue'
import { ageParts } from '~/lib/fleet-age'
import type { AgeParts } from '~/lib/fleet-age'
import { httpsUrl, jobPath, secParts } from '~/lib/fleet-dashboard'
import { FAILED_ACTION_OUTCOMES } from '~/lib/fleet-operator-types'
import type { OperatorAction, OperatorActionSwitch } from '~/lib/fleet-operator-types'
import type { FleetPage } from '~/lib/fleet-types'
import { humanizeCode } from '~/lib/humanize-code'

/**
 * US-013: the Actions section of the Operator page — one switch per action the operator may do by
 * itself, and the log of what it did.
 *
 * Names and sentences of an action are `fleet.operator.actions.switch.<id>.name` / `.description`; an
 * action this web does not know shows `humanizeCode(id)` and no sentence, so a newer API action stays
 * readable. The switch only emits: the page answers the write, the toast and the confirm (neither
 * direction asks one here, because switching off closes nothing).
 *
 * A log row shows its subject, its project, the age of `startedAt` (measured from the page's `now`,
 * server time, never the browser's clock) and one sentence for its kind and outcome. A failure is
 * marked as an error; a job links to its page and a runner to the runners page; an outcome this web
 * does not know is worded with `humanizeCode`.
 */
const props = withDefaults(defineProps<{
  actions: readonly OperatorActionSwitch[]
  /** The page of the log the overview's first read brought; null before that read has answered. */
  log: FleetPage<OperatorAction> | null
  /** Server time, from `serverNow` of the last `generatedAt`. */
  now: Date
  /** The viewer may switch an action (`fleet.operator.action.update`); the switches are disabled otherwise. */
  disabled?: boolean
}>(), { disabled: false })
const emit = defineEmits<{
  (e: 'toggle', payload: { id: string; name: string; enabled: boolean }): void
  (e: 'newer'): void
  (e: 'older'): void
}>()

const { t, te } = useI18n()

function actionName(id: string): string {
  const key = `fleet.operator.actions.switch.${id}.name`
  return te(key) ? t(key) : humanizeCode(id)
}

function actionDescription(id: string): string | null {
  const key = `fleet.operator.actions.switch.${id}.description`
  return te(key) ? t(key) : null
}

const switches = computed(() => props.actions.map((action) => ({
  action,
  name: actionName(action.id),
  description: actionDescription(action.id),
})))

const ago = (age: AgeParts): string => t(`fleet.common.ago.${age.unit}`, { n: age.n })
const span = (sec: number): string => {
  const parts = secParts(sec)
  return t(`fleet.common.duration.${parts.unit}`, { n: parts.n })
}

/**
 * A job links to its page (it needs its project's slug); a runner links to the runners page; a CI
 * rerun links to the run on GitHub, and only over https, like the finding of that run.
 */
function linkOf(action: OperatorAction): string | null {
  if (action.kind === 'restart_runner') return '/admin/fleet/runners'
  if ((action.kind === 'stop_job' || action.kind === 'stop_leftovers') && action.projectSlug !== null) return jobPath(action.projectSlug, action.subjectId)
  if (action.kind === 'rerun_ci') return httpsUrl(action.url)
  return null
}

/** The CI jobs a rerun retried, as the log names them; a dash when the action carries none. */
function jobsOf(action: OperatorAction): string {
  const jobs = action.ciJobs ?? []
  return jobs.length > 0 ? jobs.join(t('fleet.common.listSeparator')) : '—'
}

/** One sentence for its kind and outcome; an outcome this web does not know keeps its code readable. */
function sentenceOf(action: OperatorAction): string {
  const key = `fleet.operator.actions.log.${action.kind}.${action.outcome}`
  if (!te(key)) return t('fleet.operator.actions.log.unknown', { code: humanizeCode(action.outcome) })
  return t(key, {
    silent: action.silentSec === null ? '—' : span(action.silentSec),
    n: action.ignoredCancels ?? 0,
    jobs: jobsOf(action),
    processes: action.processes ?? 0,
    programs: (action.programs ?? []).join(t('fleet.common.listSeparator')),
  })
}

const rows = computed(() => (props.log?.records ?? []).map((action) => {
  const age = ageParts(action.startedAt, props.now)
  return {
    action,
    link: linkOf(action),
    failed: (FAILED_ACTION_OUTCOMES as readonly string[]).includes(action.outcome),
    age: age === null ? '—' : ago(age),
    sentence: sentenceOf(action),
  }
}))

/** A page the API answered as empty: before that answer the log simply has nothing to show yet. */
const logAnswered = computed(() => props.log !== null)
const logEmpty = computed(() => logAnswered.value && rows.value.length === 0)
</script>

<template>
  <p class="text-sm text-muted-foreground" data-testid="fleet-operator-actions-subtitle">
    {{ t('fleet.operator.actions.subtitle') }}
  </p>

  <ul
    v-if="switches.length > 0"
    class="divide-y divide-border rounded-md border border-border"
    data-testid="fleet-operator-actions-list"
  >
    <li
      v-for="row in switches"
      :key="row.action.id"
      class="flex items-start gap-3 p-3"
      data-testid="fleet-operator-action"
      :data-action="row.action.id"
    >
      <div class="min-w-0 flex-1 space-y-1">
        <span class="font-medium" data-testid="fleet-operator-action-name">{{ row.name }}</span>
        <p
          v-if="row.description"
          class="text-sm text-muted-foreground"
          data-testid="fleet-operator-action-description"
        >{{ row.description }}</p>
      </div>
      <Switch
        class="mt-0.5 shrink-0"
        :checked="row.action.enabled"
        :disabled="disabled"
        :aria-label="row.name"
        :data-action="row.action.id"
        data-testid="fleet-operator-action-switch"
        @update:checked="emit('toggle', { id: row.action.id, name: row.name, enabled: $event })"
      />
    </li>
  </ul>

  <h3 class="text-sm font-semibold" data-testid="fleet-operator-actions-log-title">
    {{ t('fleet.operator.actions.log.title') }}
  </h3>
  <p
    v-if="logEmpty"
    class="text-sm text-muted-foreground"
    data-testid="fleet-operator-actions-empty"
  >{{ t('fleet.operator.actions.log.empty') }}</p>
  <ul
    v-else-if="rows.length > 0"
    class="divide-y divide-border rounded-md border border-border"
    data-testid="fleet-operator-actions-log"
  >
    <li
      v-for="row in rows"
      :key="row.action.id"
      class="flex items-start gap-3 p-3"
      data-testid="fleet-operator-action-log-row"
      :data-id="row.action.id"
      :data-kind="row.action.kind"
      :data-outcome="row.action.outcome"
    >
      <Badge
        v-if="row.failed"
        variant="destructive"
        class="shrink-0"
        data-testid="fleet-operator-action-log-error"
      >{{ t('fleet.operator.severity.error') }}</Badge>
      <div class="min-w-0 flex-1 space-y-1">
        <div class="flex flex-wrap items-baseline gap-x-2">
          <NuxtLink
            v-if="row.link"
            :to="row.link"
            class="break-all font-medium text-link underline-offset-4 hover:underline"
            data-testid="fleet-operator-action-log-link"
          >{{ row.action.subjectName }}</NuxtLink>
          <span
            v-else
            class="break-all font-medium"
            data-testid="fleet-operator-action-log-subject"
          >{{ row.action.subjectName }}</span>
          <span
            v-if="row.action.projectSlug"
            class="text-xs text-muted-foreground"
            data-testid="fleet-operator-action-log-project"
          >{{ row.action.projectSlug }}</span>
          <span class="text-xs text-muted-foreground" data-testid="fleet-operator-action-log-age">
            {{ row.age }}
          </span>
        </div>
        <p class="text-sm" data-testid="fleet-operator-action-log-sentence">{{ row.sentence }}</p>
      </div>
    </li>
  </ul>
  <!-- The paging controls stay on an empty page too: a page can empty under the reader, and the way back is Newer. -->
  <div v-if="logAnswered" class="flex justify-end gap-2">
    <Button
      :disabled="!(log?.hasPrev ?? false)"
      data-testid="fleet-operator-actions-newer"
      @click="emit('newer')"
    >{{ t('fleet.operator.actions.log.newer') }}</Button>
    <Button
      :disabled="!(log?.hasNext ?? false)"
      data-testid="fleet-operator-actions-older"
      @click="emit('older')"
    >{{ t('fleet.operator.actions.log.older') }}</Button>
  </div>
</template>
