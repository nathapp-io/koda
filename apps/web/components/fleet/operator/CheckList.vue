<script setup lang="ts">
import { computed } from 'vue'
import { ageParts } from '~/lib/fleet-age'
import type { AgeParts } from '~/lib/fleet-age'
import { humanizeCode } from '~/lib/humanize-code'
import { CHECK_OUTCOMES } from '~/lib/fleet-operator-types'
import type { OperatorCheck } from '~/lib/fleet-operator-types'

/**
 * US-007: one row per check — its name, the sentence on what it looks at, how many of its findings
 * are open, when it last ran and how that ended, and a switch.
 *
 * Names and sentences are `fleet.operator.checks.<id>.name` / `.description`; a check this web does
 * not know shows `humanizeCode(id)` and no sentence, so a newer API check stays readable without
 * saying its id twice. The age of the last run is measured from the page's `now` (server time), never
 * from the browser's clock. The switch only asks: the page answers the confirm, the write and the toast.
 */
const props = withDefaults(defineProps<{
  checks: readonly OperatorCheck[]
  /** Server time, from `serverNow` of the last `generatedAt`. */
  now: Date
  /** The viewer may switch a check (`fleet.operator.check.update`); the switches are disabled otherwise. */
  disabled?: boolean
}>(), { disabled: false })
const emit = defineEmits<{ (e: 'toggle', payload: { id: string; name: string; enabled: boolean }): void }>()

const { t, te } = useI18n()

function checkName(id: string): string {
  const key = `fleet.operator.checks.${id}.name`
  return te(key) ? t(key) : humanizeCode(id)
}

function checkDescription(id: string): string | null {
  const key = `fleet.operator.checks.${id}.description`
  return te(key) ? t(key) : null
}

function ago(age: AgeParts): string {
  return t(`fleet.common.ago.${age.unit}`, { n: age.n })
}

/** `ok`, `partial` and `failed` each have their text; a newer outcome degrades to a readable code. */
function outcomeText(outcome: string | null, age: string): string {
  const known = outcome !== null && (CHECK_OUTCOMES as readonly string[]).includes(outcome)
  return known
    ? t(`fleet.operator.checks.outcome.${outcome}`, { age })
    : t('fleet.operator.checks.outcome.unknown', { code: humanizeCode(outcome ?? 'unknown'), age })
}

const rows = computed(() => props.checks.map((check) => {
  // A time the browser cannot read is no answer at all: the check reads as one that never ran.
  const age = check.lastRunAt === null ? null : ageParts(check.lastRunAt, props.now)
  return {
    check,
    name: checkName(check.id),
    description: checkDescription(check.id),
    // A check that is off says so first, then when it last ran and how that ended.
    lastRun: [
      ...(check.enabled ? [] : [t('fleet.operator.checks.off')]),
      age === null ? t('fleet.operator.checks.neverRan') : outcomeText(check.lastOutcome, ago(age)),
    ].join(' '),
  }
}))
</script>

<template>
  <ul
    v-if="checks.length > 0"
    class="divide-y divide-border rounded-md border border-border"
    data-testid="fleet-operator-checks-list"
  >
    <li
      v-for="row in rows"
      :key="row.check.id"
      class="flex items-start gap-3 p-3"
      data-testid="fleet-operator-check"
      :data-check="row.check.id"
    >
      <div class="min-w-0 flex-1 space-y-1">
        <div class="flex flex-wrap items-baseline gap-x-2">
          <span class="font-medium" data-testid="fleet-operator-check-name">{{ row.name }}</span>
          <span class="text-xs text-muted-foreground" data-testid="fleet-operator-check-open">
            {{ t('fleet.operator.checks.openFindings', { n: row.check.openFindings }) }}
          </span>
        </div>
        <p
          v-if="row.description"
          class="text-sm text-muted-foreground"
          data-testid="fleet-operator-check-description"
        >{{ row.description }}</p>
        <p class="text-sm" data-testid="fleet-operator-check-last-run">{{ row.lastRun }}</p>
      </div>
      <Switch
        class="mt-0.5 shrink-0"
        :checked="row.check.enabled"
        :disabled="disabled"
        :aria-label="row.name"
        :data-check="row.check.id"
        data-testid="fleet-operator-check-switch"
        @update:checked="emit('toggle', { id: row.check.id, name: row.name, enabled: $event })"
      />
    </li>
  </ul>
</template>
