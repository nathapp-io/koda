<template>
  <Dialog :open="true" @update:open="onOpenChange">
    <DialogContent class="min-w-0 w-[calc(100vw-2rem)] max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-[520px]">
      <DialogHeader>
        <DialogTitle>{{ heartbeat ? t('fleet.operator.heartbeats.form.editTitle') : t('fleet.operator.heartbeats.form.createTitle') }}</DialogTitle>
      </DialogHeader>

      <form class="space-y-4" data-testid="fleet-heartbeat-form" @submit="onSubmit">
        <FormField v-slot="{ componentField }" name="name">
          <FormItem>
            <FormLabel>{{ t('fleet.operator.heartbeats.form.name') }}</FormLabel>
            <FormControl>
              <Input v-bind="componentField" :aria-describedby="errors.name ? 'fleet-heartbeat-form-name-error' : undefined" data-testid="fleet-heartbeat-form-name" autocomplete="off" />
            </FormControl>
            <p v-if="errors.name" id="fleet-heartbeat-form-name-error" role="alert" class="text-sm text-status-rejected" data-testid="fleet-heartbeat-form-name-error">{{ errors.name }}</p>
          </FormItem>
        </FormField>

        <div class="space-y-2" role="group" aria-labelledby="fleet-heartbeat-interval-label">
          <Label id="fleet-heartbeat-interval-label">{{ t('fleet.operator.heartbeats.form.interval') }}</Label>
          <div class="flex flex-wrap gap-2">
            <FormField v-slot="{ componentField }" name="intervalAmount">
              <FormItem>
                <FormControl>
                  <Input
                    v-bind="componentField"
                    :aria-describedby="errors.intervalAmount ? 'fleet-heartbeat-interval-error' : undefined"
                    type="number"
                    inputmode="numeric"
                    min="1"
                    class="w-28"
                    :aria-label="t('fleet.operator.heartbeats.form.amountOf', { period: t('fleet.operator.heartbeats.form.interval') })"
                    data-testid="fleet-heartbeat-interval-amount"
                  />
                </FormControl>
              </FormItem>
            </FormField>
            <FormField v-slot="{ componentField }" name="intervalUnit">
              <FormItem>
                <FormControl>
                  <FleetNativeSelect
                    v-bind="componentField"
                    :options="unitOptions"
                    :aria-label="t('fleet.operator.heartbeats.form.unitOf', { period: t('fleet.operator.heartbeats.form.interval') })"
                    testid="fleet-heartbeat-interval-unit"
                  />
                </FormControl>
              </FormItem>
            </FormField>
          </div>
          <p v-if="errors.intervalAmount" id="fleet-heartbeat-interval-error" role="alert" class="text-sm text-status-rejected" data-testid="fleet-heartbeat-interval-error">{{ errors.intervalAmount }}</p>
        </div>

        <div class="space-y-2" role="group" aria-labelledby="fleet-heartbeat-grace-label">
          <Label id="fleet-heartbeat-grace-label">{{ t('fleet.operator.heartbeats.form.grace') }}</Label>
          <div class="flex flex-wrap gap-2">
            <FormField v-slot="{ componentField }" name="graceAmount">
              <FormItem>
                <FormControl>
                  <Input
                    v-bind="componentField"
                    :aria-describedby="errors.graceAmount ? 'fleet-heartbeat-grace-error' : undefined"
                    type="number"
                    inputmode="numeric"
                    min="1"
                    class="w-28"
                    :aria-label="t('fleet.operator.heartbeats.form.amountOf', { period: t('fleet.operator.heartbeats.form.grace') })"
                    data-testid="fleet-heartbeat-grace-amount"
                  />
                </FormControl>
              </FormItem>
            </FormField>
            <FormField v-slot="{ componentField }" name="graceUnit">
              <FormItem>
                <FormControl>
                  <FleetNativeSelect
                    v-bind="componentField"
                    :options="unitOptions"
                    :aria-label="t('fleet.operator.heartbeats.form.unitOf', { period: t('fleet.operator.heartbeats.form.grace') })"
                    testid="fleet-heartbeat-grace-unit"
                  />
                </FormControl>
              </FormItem>
            </FormField>
          </div>
          <p v-if="errors.graceAmount" id="fleet-heartbeat-grace-error" role="alert" class="text-sm text-status-rejected" data-testid="fleet-heartbeat-grace-error">{{ errors.graceAmount }}</p>
        </div>

        <div class="flex justify-end gap-2">
          <Button type="button" variant="outline" data-testid="fleet-heartbeat-form-cancel" @click="emit('close')">{{ t('common.cancel') }}</Button>
          <Button type="submit" data-testid="fleet-heartbeat-form-submit" :disabled="busy">{{ heartbeat ? t('fleet.operator.heartbeats.form.save') : t('fleet.operator.heartbeats.form.submit') }}</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useForm } from 'vee-validate'
import * as z from 'zod'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import FleetNativeSelect from '~/components/fleet/NativeSelect.vue'
import {
  HEARTBEAT_GRACE, HEARTBEAT_INTERVAL, HEARTBEAT_NAME_MAX, HEARTBEAT_UNITS,
  parseAmount, splitDuration, toSec,
} from '~/lib/heartbeat-types'
import type { HeartbeatDto, HeartbeatFormValues, HeartbeatUnit } from '~/lib/heartbeat-types'

/**
 * US-010: the heartbeat form — a name, and two periods each typed as a number and a unit
 * (minutes, hours or days), posted in seconds. The bounds are the API's (`HEARTBEAT_INTERVAL`,
 * `HEARTBEAT_GRACE`), checked before anything is sent: a range refusal here names the bounds, never
 * a bare number.
 *
 * The form only validates and emits: the section owns the write, its toast and the token dialog, so
 * a failed write keeps what was typed here (the caller keeps this form mounted). `busy` says a write
 * this form asked for is still out (review F1): the submit button is disabled until its answer lands,
 * so a second click cannot send a second create.
 */
const props = withDefaults(defineProps<{ heartbeat: HeartbeatDto | null; busy?: boolean }>(), { busy: false })
const emit = defineEmits<{
  (e: 'submit', payload: { id: string | null; values: HeartbeatFormValues }): void
  (e: 'close'): void
}>()

const { t } = useI18n()

const unitOptions = computed(() => HEARTBEAT_UNITS.map((unit) => ({
  value: unit, label: t(`fleet.operator.heartbeats.unit.${unit}`),
})))

/** A unit the select sent; anything else (a value a newer web sent) reads as minutes. */
function unitOf(value: string): HeartbeatUnit {
  return (HEARTBEAT_UNITS as readonly string[]).includes(value) ? value as HeartbeatUnit : 'minutes'
}

function initialValues(): Record<string, string> {
  const heartbeat = props.heartbeat
  if (heartbeat === null) {
    return { name: '', intervalAmount: '1', intervalUnit: 'days', graceAmount: '2', graceUnit: 'hours' }
  }
  const interval = splitDuration(heartbeat.intervalSec)
  const grace = splitDuration(heartbeat.graceSec)
  return {
    name: heartbeat.name,
    intervalAmount: String(interval.amount),
    intervalUnit: interval.unit,
    graceAmount: String(grace.amount),
    graceUnit: grace.unit,
  }
}

const initial = initialValues()

/**
 * The seconds one period sends.
 *
 * The API stores whole seconds, but the form offers minutes, hours and days, so a stored value that
 * is not a whole number of minutes (301 s, 61 s) is shown rounded. Sending that rounded number back
 * would rewrite the stored interval and reset `expectedFrom` (and with it `dueAt`) on a write that
 * only renamed the heartbeat (branch review B4). So a period the operator did not touch is sent as
 * it was stored, and only a period they changed is computed from what they typed.
 */
function submittedSec(kind: 'interval' | 'grace', amount: string, unit: string): number {
  const heartbeat = props.heartbeat
  const stored = kind === 'interval' ? heartbeat?.intervalSec : heartbeat?.graceSec
  if (stored !== undefined && amount === initial[`${kind}Amount`] && unit === initial[`${kind}Unit`]) return stored
  const n = parseAmount(amount)
  return n === null ? 0 : toSec(n, unitOf(unit))
}

const schema = computed(() => toTypedSchema(z.object({
  name: z.string(),
  intervalAmount: z.string(),
  intervalUnit: z.string(),
  graceAmount: z.string(),
  graceUnit: z.string(),
}).superRefine((values, ctx) => {
  const name = values.name.trim()
  if (name.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['name'], message: t('fleet.operator.heartbeats.form.nameRequired') })
  } else if (name.length > HEARTBEAT_NAME_MAX) {
    ctx.addIssue({ code: 'custom', path: ['name'], message: t('fleet.operator.heartbeats.form.nameTooLong') })
  }
  const interval = parseAmount(values.intervalAmount)
  const grace = parseAmount(values.graceAmount)
  if (interval === null) {
    ctx.addIssue({ code: 'custom', path: ['intervalAmount'], message: t('fleet.operator.heartbeats.form.amountRequired') })
  } else {
    const sec = toSec(interval, unitOf(values.intervalUnit))
    if (sec < HEARTBEAT_INTERVAL.min || sec > HEARTBEAT_INTERVAL.max) {
      ctx.addIssue({ code: 'custom', path: ['intervalAmount'], message: t('fleet.operator.heartbeats.form.intervalRange') })
    }
  }
  if (grace === null) {
    ctx.addIssue({ code: 'custom', path: ['graceAmount'], message: t('fleet.operator.heartbeats.form.amountRequired') })
  } else {
    const sec = toSec(grace, unitOf(values.graceUnit))
    if (sec < HEARTBEAT_GRACE.min || sec > HEARTBEAT_GRACE.max) {
      ctx.addIssue({ code: 'custom', path: ['graceAmount'], message: t('fleet.operator.heartbeats.form.graceRange') })
    }
  }
})))

const { handleSubmit, errors } = useForm({
  validationSchema: schema,
  initialValues: initial,
})

const onSubmit = handleSubmit((values) => {
  const interval = parseAmount(values.intervalAmount)
  const grace = parseAmount(values.graceAmount)
  if (interval === null || grace === null) return
  emit('submit', {
    id: props.heartbeat?.id ?? null,
    values: {
      name: values.name.trim(),
      intervalSec: submittedSec('interval', values.intervalAmount, values.intervalUnit),
      graceSec: submittedSec('grace', values.graceAmount, values.graceUnit),
    },
  })
})

function onOpenChange(value: boolean): void {
  if (!value) emit('close')
}
</script>
