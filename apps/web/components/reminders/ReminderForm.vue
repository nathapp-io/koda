<template>
  <Dialog :open="true" @update:open="onOpenChange">
    <DialogContent class="min-w-0 w-[calc(100vw-2rem)] max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-[520px]">
      <DialogHeader>
        <DialogTitle>{{ reminder ? t('reminders.form.editTitle') : t('reminders.form.createTitle') }}</DialogTitle>
      </DialogHeader>

      <form class="space-y-4" data-testid="reminder-form" @submit="onSubmit">
        <FormField v-slot="{ componentField }" name="text">
          <FormItem>
            <FormLabel>{{ t('reminders.form.text') }}</FormLabel>
            <FormControl>
              <Input v-bind="componentField" :aria-describedby="errors.text ? 'reminder-form-text-error' : undefined" data-testid="reminder-form-text" autocomplete="off" />
            </FormControl>
            <p v-if="errors.text" id="reminder-form-text-error" role="alert" class="text-sm text-status-rejected" data-testid="reminder-form-text-error">{{ errors.text }}</p>
          </FormItem>
        </FormField>

        <div class="flex flex-wrap gap-2">
          <FormField v-slot="{ componentField }" name="date">
            <FormItem>
              <FormLabel>{{ t('reminders.form.date') }}</FormLabel>
              <FormControl>
                <Input v-bind="componentField" :aria-describedby="errors.date ? 'reminder-form-date-error' : undefined" type="date" data-testid="reminder-form-date" />
              </FormControl>
              <p v-if="errors.date" id="reminder-form-date-error" role="alert" class="text-sm text-status-rejected" data-testid="reminder-form-date-error">{{ errors.date }}</p>
            </FormItem>
          </FormField>
          <FormField v-slot="{ componentField }" name="time">
            <FormItem>
              <FormLabel>{{ t('reminders.form.time') }}</FormLabel>
              <FormControl>
                <Input v-bind="componentField" :aria-describedby="errors.time ? 'reminder-form-time-error' : undefined" type="time" data-testid="reminder-form-time" />
              </FormControl>
              <p v-if="errors.time" id="reminder-form-time-error" role="alert" class="text-sm text-status-rejected" data-testid="reminder-form-time-error">{{ errors.time }}</p>
            </FormItem>
          </FormField>
          <FormField v-slot="{ componentField }" name="timezone">
            <FormItem>
              <FormLabel>{{ t('reminders.form.timezone') }}</FormLabel>
              <FormControl>
                <FleetNativeSelect v-bind="componentField" :aria-describedby="errors.timezone ? 'reminder-form-timezone-error' : undefined" :options="zoneOptions" testid="reminder-form-timezone" />
              </FormControl>
              <p v-if="errors.timezone" id="reminder-form-timezone-error" role="alert" class="text-sm text-status-rejected" data-testid="reminder-form-timezone-error">{{ errors.timezone }}</p>
            </FormItem>
          </FormField>
        </div>

        <FormField v-slot="{ componentField }" name="repeat">
          <FormItem>
            <FormLabel>{{ t('reminders.form.repeat') }}</FormLabel>
            <FormControl>
              <FleetNativeSelect v-bind="componentField" :options="repeatOptions" testid="reminder-form-repeat" />
            </FormControl>
          </FormItem>
        </FormField>

        <FormField v-slot="{ componentField }" name="projectId">
          <FormItem>
            <FormLabel>{{ t('reminders.form.project') }}</FormLabel>
            <FormControl>
              <!-- The extra listener records that the user moved the selector; vee-validate's own
                   update handler stays bound through componentField (Vue merges the two). -->
              <FleetNativeSelect
                v-bind="componentField"
                :options="projectOptions"
                testid="reminder-form-project"
                @update:model-value="onProjectChosen"
              />
            </FormControl>
          </FormItem>
        </FormField>

        <div class="flex justify-end gap-2">
          <Button type="button" variant="outline" data-testid="reminder-form-cancel" @click="emit('close')">{{ t('common.cancel') }}</Button>
          <Button type="submit" data-testid="reminder-form-submit" :disabled="busy">{{ reminder ? t('reminders.form.save') : t('reminders.form.submit') }}</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useForm } from 'vee-validate'
import * as z from 'zod'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import FleetNativeSelect from '~/components/fleet/NativeSelect.vue'
import { browserTimeZone, timeZoneChoices } from '~/lib/fleet-schedules'
import {
  REMINDER_DEFAULT_TIME, REMINDER_REPEATS, REMINDER_TEXT_MAX, isReminderRepeat,
} from '~/lib/reminder-types'
import type {
  ReminderDto, ReminderFormValues, ReminderProjectChoice, ReminderRepeat,
} from '~/lib/reminder-types'

/**
 * US-011: the reminder form — its text, the date and local time, the time zone of that pair, how it
 * repeats and an optional project. A new one starts on the browser's own zone and 09:00.
 *
 * The form only validates and emits: the page owns the write, its toast and the confirmation, so a
 * failed write keeps what was typed here (the page keeps this form mounted). `busy` says a write
 * this form asked for is still out, so a second submit cannot send a second create.
 */
const props = withDefaults(defineProps<{
  reminder: ReminderDto | null
  projects: readonly ReminderProjectChoice[]
  busy?: boolean
}>(), { busy: false })
const emit = defineEmits<{
  (e: 'submit', payload: { id: string | null; values: ReminderFormValues }): void
  (e: 'close'): void
}>()

const { t } = useI18n()

/** The zones the select offers: the browser's, the common ones, and the stored one when it is neither. */
const zoneOptions = computed(() => timeZoneChoices(props.reminder?.timezone ?? '', browserTimeZone())
  .map((zone) => ({ value: zone, label: zone })))

const repeatOptions = computed(() => REMINDER_REPEATS.map((repeat) => ({
  value: repeat, label: t(`reminders.repeat.${repeat}`),
})))

/** *No project* is the empty value: a reminder may belong to no project at all. */
const projectOptions = computed(() => [
  { value: '', label: t('reminders.form.noProject') },
  ...props.projects.map((project) => ({ value: project.id, label: project.slug })),
])

/** A repeat the select sent; anything else (a value a newer web sent) reads as `none`. */
function repeatOf(value: string): ReminderRepeat {
  return isReminderRepeat(value) ? value : 'none'
}

function initialValues(): Record<string, string> {
  const reminder = props.reminder
  if (reminder === null) {
    return {
      text: '', date: '', time: REMINDER_DEFAULT_TIME, timezone: browserTimeZone(), repeat: 'none', projectId: '',
    }
  }
  return {
    text: reminder.text,
    date: reminder.date,
    time: reminder.time,
    timezone: reminder.timezone,
    repeat: reminder.repeat,
    projectId: reminder.project?.id ?? '',
  }
}

const initial = initialValues()

/**
 * Whether the user moved the project selector themselves (branch review B6).
 *
 * A flag, not a comparison with the opening value: a reminder whose project is hidden opens on
 * *No project*, and choosing another project and then *No project* again returns to that same empty
 * value. Comparing values would read that sequence as untouched and keep the hidden association.
 */
const projectChosen = ref(false)

function onProjectChosen(): void {
  projectChosen.value = true
}

/**
 * The project a write sends, or `undefined` when it must leave the stored one alone.
 *
 * The API answers `project: null` for a project the user can no longer read while keeping the stored
 * `projectId`, so the selector opens on *No project* for a reminder that still has one. Sending that
 * empty selection back would clear the association on a text-only edit (branch review B6). So an
 * untouched selector sends no `projectId` at all, and only a selector the user moved sends one:
 * *No project* chosen by the user is an explicit `null`, any other project its id. A new reminder
 * has nothing stored, so its choice is always sent (`null` for none).
 */
function projectForSubmit(chosen: string, chosenByUser: boolean): string | null | undefined {
  if (props.reminder === null) return chosen === '' ? null : chosen
  if (!chosenByUser) return undefined
  return chosen === '' ? null : chosen
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

const schema = computed(() => toTypedSchema(z.object({
  text: z.string(),
  date: z.string(),
  time: z.string(),
  timezone: z.string(),
  repeat: z.string(),
  projectId: z.string(),
}).superRefine((values, ctx) => {
  const text = values.text.trim()
  if (text.length === 0) ctx.addIssue({ code: 'custom', path: ['text'], message: t('reminders.form.textRequired') })
  else if (text.length > REMINDER_TEXT_MAX) ctx.addIssue({ code: 'custom', path: ['text'], message: t('reminders.form.textTooLong') })
  if (!DATE_RE.test(values.date.trim())) ctx.addIssue({ code: 'custom', path: ['date'], message: t('reminders.form.dateRequired') })
  if (!TIME_RE.test(values.time.trim())) ctx.addIssue({ code: 'custom', path: ['time'], message: t('reminders.form.timeRequired') })
  if (values.timezone.trim() === '') ctx.addIssue({ code: 'custom', path: ['timezone'], message: t('reminders.form.timezoneRequired') })
})))

const { handleSubmit, errors } = useForm({
  validationSchema: schema,
  initialValues: initial,
})

const onSubmit = handleSubmit((values) => {
  const projectId = projectForSubmit(values.projectId, projectChosen.value)
  emit('submit', {
    id: props.reminder?.id ?? null,
    values: {
      text: values.text.trim(),
      date: values.date.trim(),
      time: values.time.trim(),
      timezone: values.timezone.trim(),
      repeat: repeatOf(values.repeat),
      ...(projectId === undefined ? {} : { projectId }),
    },
  })
})

function onOpenChange(value: boolean): void {
  if (!value) emit('close')
}
</script>
