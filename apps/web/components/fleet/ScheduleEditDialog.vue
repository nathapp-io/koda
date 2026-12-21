<template>
  <Dialog :open="open" @update:open="$emit('update:open', $event)">
    <DialogContent class="max-h-[90vh] overflow-y-auto sm:max-w-[560px]">
      <DialogHeader>
        <DialogTitle>{{ schedule ? t('fleet.schedules.form.editTitle') : t('fleet.schedules.form.createTitle') }}</DialogTitle>
      </DialogHeader>

      <form ref="formRef" class="space-y-4" data-testid="fleet-schedule-form" @submit="onSubmit">
        <FormField v-slot="{ componentField }" name="name">
          <FormItem>
            <FormLabel>{{ t('fleet.schedules.form.name') }}</FormLabel>
            <FormControl><Input v-bind="componentField" data-testid="fleet-schedule-name" /></FormControl>
            <FormMessage />
          </FormItem>
        </FormField>

        <template v-if="!schedule">
          <FormField v-slot="{ componentField }" name="repoId">
            <FormItem>
              <FormLabel>{{ t('fleet.schedules.form.repo') }}</FormLabel>
              <FormControl>
                <FleetNativeSelect v-bind="componentField" :options="repoOptions" :placeholder="t('fleet.schedules.form.repoPlaceholder')" testid="fleet-schedule-repo" />
              </FormControl>
              <FormMessage />
            </FormItem>
          </FormField>
          <FormField v-slot="{ componentField }" name="feature">
            <FormItem>
              <FormLabel>{{ t('fleet.schedules.form.feature') }}</FormLabel>
              <FormControl><Input v-bind="componentField" data-testid="fleet-schedule-feature" /></FormControl>
              <FormMessage />
            </FormItem>
          </FormField>
        </template>
        <p v-else class="text-sm text-muted-foreground" data-testid="fleet-schedule-fixed-hint">{{ t('fleet.schedules.form.fixedHint') }}</p>

        <div class="grid gap-4 sm:grid-cols-2">
          <FormField v-slot="{ componentField }" name="cron">
            <FormItem>
              <FormLabel>{{ t('fleet.schedules.form.cron') }}</FormLabel>
              <FormControl><Input v-bind="componentField" class="font-mono" data-testid="fleet-schedule-cron" /></FormControl>
              <div class="flex flex-wrap gap-1" data-testid="fleet-schedule-cron-presets">
                <Button
                  v-for="preset in CRON_PRESETS"
                  :key="preset.id"
                  type="button"
                  size="sm"
                  :variant="cronPresetOf(formValues.cron ?? '') === preset.id ? 'secondary' : 'outline'"
                  :data-testid="`fleet-schedule-cron-preset-${preset.id}`"
                  @click="setFieldValue('cron', preset.cron)"
                >
                  {{ t(`fleet.schedules.form.cronPreset.${preset.id}`) }}
                </Button>
              </div>
              <p class="text-xs text-muted-foreground" data-testid="fleet-schedule-cron-description">{{ cronDescription }}</p>
              <FormMessage />
              <p v-if="!canPreview" class="text-sm text-muted-foreground">{{ t('fleet.schedules.form.previewUnavailable') }}</p>
              <p v-else-if="previewError" class="text-sm text-status-rejected" data-testid="fleet-schedule-preview-error">{{ previewError }}</p>
            </FormItem>
          </FormField>
          <FormField v-slot="{ componentField }" name="timezone">
            <FormItem>
              <FormLabel>{{ t('fleet.schedules.form.timezone') }}</FormLabel>
              <FormControl>
                <FleetNativeSelect :model-value="timezoneSelect" :options="zoneOptions" testid="fleet-schedule-timezone" @update:model-value="onZoneSelect" />
              </FormControl>
              <Input v-if="customZone" v-bind="componentField" class="mt-2" list="fleet-schedule-timezones" data-testid="fleet-schedule-timezone-custom" />
              <FormMessage />
            </FormItem>
          </FormField>
        </div>
        <datalist id="fleet-schedule-timezones">
          <option v-for="zone in zones" :key="zone" :value="zone" />
        </datalist>
        <p class="text-xs text-muted-foreground">{{ t('fleet.schedules.form.cronHint') }} {{ t('fleet.schedules.form.timezoneHint') }}</p>
        <section v-if="previewFires.length > 0 || previewPending" class="space-y-1" data-testid="fleet-schedule-preview">
          <h3 class="text-sm font-medium">{{ t('fleet.schedules.form.previewHeading') }}</h3>
          <p v-if="previewPending" class="text-xs text-muted-foreground">{{ t('fleet.schedules.form.previewLoading') }}</p>
          <ol v-else class="list-inside list-decimal text-xs text-muted-foreground">
            <li v-for="fire in previewFires" :key="fire">{{ formatPreviewFire(fire) }}</li>
          </ol>
        </section>

        <FormField v-slot="{ componentField }" name="ref">
          <FormItem>
            <FormLabel>{{ t('fleet.schedules.form.ref') }}</FormLabel>
            <FormControl><Input v-bind="componentField" data-testid="fleet-schedule-ref" /></FormControl>
            <p class="text-xs text-muted-foreground">{{ schedule ? t('fleet.schedules.form.refHintEdit') : t('fleet.schedules.form.refHintCreate') }}</p>
            <FormMessage />
          </FormItem>
        </FormField>

        <WorkProfiles
          schedule
          :model-value="formValues.profiles ?? []"
          :suggestions="profileSuggestions"
          :descriptions="profileDescriptions"
          @update:model-value="setFieldValue('profiles', $event)"
        />

        <div class="grid gap-4 sm:grid-cols-2">
          <FormField v-slot="{ componentField }" name="maxCostUsd">
            <FormItem>
              <FormLabel>{{ t('fleet.schedules.form.maxCost') }}</FormLabel>
              <FormControl><Input v-bind="componentField" inputmode="decimal" data-testid="fleet-schedule-max-cost" /></FormControl>
              <FormMessage />
            </FormItem>
          </FormField>
          <FormField v-slot="{ componentField }" name="noProgressLimit">
            <FormItem>
              <FormLabel>{{ t('fleet.schedules.form.noProgressLimit') }}</FormLabel>
              <FormControl><Input v-bind="componentField" inputmode="numeric" data-testid="fleet-schedule-no-progress-limit" /></FormControl>
              <FormMessage />
            </FormItem>
          </FormField>
        </div>
        <p class="text-xs text-muted-foreground">{{ t('fleet.schedules.form.noProgressHint') }}</p>

        <FormField v-slot="{ componentField }" name="placement">
          <FormItem>
            <FormLabel>{{ t('fleet.schedules.form.placement') }}</FormLabel>
            <FormControl>
              <FleetNativeSelect v-bind="componentField" :options="placementOptions" testid="fleet-schedule-placement" />
            </FormControl>
            <FormMessage />
          </FormItem>
        </FormField>

        <FormField v-if="formValues.placement === 'labels'" name="selectorLabels">
          <FormItem>
            <FleetTokenListInput
              :model-value="formValues.selectorLabels ?? []"
              :suggestions="labelSuggestions"
              :placeholder="t('fleet.schedules.form.labelPlaceholder')"
              test-id="fleet-schedule-labels"
              @update:model-value="setFieldValue('selectorLabels', $event)"
            />
            <FormMessage />
          </FormItem>
        </FormField>

        <FormField v-if="formValues.placement === 'pin'" v-slot="{ componentField }" name="pinnedRunnerId">
          <FormItem>
            <FormControl>
              <FleetNativeSelect v-bind="componentField" :options="runnerOptions" :placeholder="t('fleet.schedules.form.pinPlaceholder')" testid="fleet-schedule-pin" />
            </FormControl>
            <FormMessage />
          </FormItem>
        </FormField>

        <FormField v-slot="{ componentField }" name="bashMode">
          <FormItem>
            <FormLabel>{{ t('fleet.bash.modeLabel') }}</FormLabel>
            <FormControl>
              <FleetNativeSelect v-bind="componentField" :options="bashOptions" testid="fleet-schedule-bash-mode" />
            </FormControl>
            <p class="text-xs text-muted-foreground">{{ t('fleet.bash.modeHint') }}</p>
            <FormMessage />
          </FormItem>
        </FormField>

        <template v-if="formValues.bashMode && formValues.bashMode !== 'raw'">
          <FormField v-slot="{ componentField }" name="approvalTimeoutMinutes">
            <FormItem>
              <FormLabel>{{ t('fleet.bash.timeout') }}</FormLabel>
              <FormControl><Input v-bind="componentField" inputmode="decimal" data-testid="fleet-schedule-approval-timeout" /></FormControl>
              <p class="text-xs text-muted-foreground">{{ t('fleet.bash.timeoutHint') }}</p>
              <FormMessage />
            </FormItem>
          </FormField>
          <p class="text-xs text-muted-foreground" data-testid="fleet-schedule-bash-warning">{{ t('fleet.bash.scheduleWarning') }}</p>
        </template>

        <div class="flex justify-end gap-2">
          <Button type="button" variant="outline" @click="$emit('update:open', false)">{{ t('common.cancel') }}</Button>
          <Button type="submit" :disabled="isSubmitting" data-testid="fleet-schedule-submit">
            {{ isSubmitting ? t('fleet.schedules.form.submitting') : t('fleet.schedules.form.submit') }}
          </Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { extractApiError } from '~/composables/useApi'
import { inboxHref } from '~/lib/approval-requests'
import { focusFirstInvalid } from '~/lib/focus-target'
import { useFleetSchedules } from '~/composables/useFleetSchedules'
import { useSchedulePreview } from '~/composables/useSchedulePreview'
import { BASH_MODES } from '~/lib/fleet-bash-mode'
import {
  browserTimeZone, buildScheduleSchema, CRON_PRESETS, cronPresetOf, initialScheduleValues, PLACEMENT_MODES, timeZoneChoices,
  timeZoneOptions, toCreateScheduleBody, toSchedulePatchBody,
} from '~/lib/fleet-schedules'
import type { ScheduleDto } from '~/lib/fleet-types'
import WorkProfiles from './WorkProfiles.vue'
import type { ScheduleSeed } from '~/lib/fleet-schedules'
import FleetTokenListInput from '~/components/fleet/FleetTokenListInput.vue'

const props = withDefaults(defineProps<{
  open: boolean
  slug: string
  /** null creates; a schedule edits it (repo and feature stay fixed, 3a D203). Pages key the dialog by it. */
  schedule: ScheduleDto | null
  repoOptions?: Array<{ value: string; label: string }>
  runnerOptions?: Array<{ value: string; label: string }>
  canPreview?: boolean
  seed?: ScheduleSeed
  profileDescriptions?: Record<string, string>
  profileSuggestions?: string[]
  labelSuggestions?: string[]
}>(), { canPreview: true, repoOptions: () => [], runnerOptions: () => [], profileSuggestions: () => [], labelSuggestions: () => [] })

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  (e: 'saved', schedule: ScheduleDto): void
  (e: 'failed'): void
}>()

const { t } = useI18n()
const toast = useAppToast()
const { create, update } = useFleetSchedules(props.slug)
const formRef = ref<HTMLFormElement | null>(null)
const schedulePreview = useSchedulePreview(props.slug)
const previewFires = ref<string[]>([])
const previewError = ref('')
const previewPending = ref(false)
let previewTimer: ReturnType<typeof setTimeout> | undefined
let previewRequestId = 0

const zones = timeZoneOptions()
const browserZone = browserTimeZone()
const placementOptions = computed(() => PLACEMENT_MODES.map((mode) => ({ value: mode, label: t(`fleet.schedules.form.placementMode.${mode}`) })))
const bashOptions = computed(() => BASH_MODES.map((mode) => ({ value: mode, label: t(`fleet.bash.mode.${mode}`) })))
const initialValues = () => initialScheduleValues(props.schedule, browserTimeZone(), props.seed)

// D218: values under v-if stay put when their input unmounts; the body mappers read only the chosen placement.
const { handleSubmit, isSubmitting, resetForm, values: formValues, setFieldValue } = useForm({
  validationSchema: toTypedSchema(buildScheduleSchema(t, props.schedule ? 'edit' : 'create')),
  initialValues: initialValues(),
  keepValuesOnUnmount: true,
})

const OTHER_ZONE = '__other__'
/** Free text for an IANA zone outside the select's list; the API canonicalises any valid name. */
const customZone = ref(false)
/** The stored zone as it was when the dialog opened; typing in "Other" must not add half-typed zones. */
const openedZone = ref(initialValues().timezone ?? '')
const zoneOptions = computed(() => [
  ...timeZoneChoices(openedZone.value, browserZone).map(zone => ({
    value: zone,
    label: zone === browserZone ? t('fleet.schedules.form.thisBrowser', { zone }) : zone,
  })),
  { value: OTHER_ZONE, label: t('fleet.schedules.form.otherZone') },
])
const timezoneSelect = computed(() => (customZone.value ? OTHER_ZONE : (formValues.timezone ?? '')))
const cronDescription = computed(() => {
  const preset = cronPresetOf(formValues.cron ?? '')
  return t(`fleet.schedules.form.cronDescription.${preset ?? 'custom'}`)
})
function onZoneSelect(value: string): void {
  if (value === OTHER_ZONE) {
    customZone.value = true
    return
  }
  customZone.value = false
  setFieldValue('timezone', value)
}

function formatPreviewFire(iso: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))
}

/**
 * The pair the preview follows. Read as one computed so a reset that changes both fields still asks
 * for a single preview, and so `onMounted` / the reopen watcher can reuse it.
 */
const previewInputs = computed(() => [formValues.cron, formValues.timezone, props.canPreview] as const)

/** Debounced (400 ms) preview of the current cron and zone; a blank field clears the list and asks nothing. */
function requestPreview(cron: unknown, timezone: unknown): void {
  if (previewTimer !== undefined) clearTimeout(previewTimer)
  const requestId = ++previewRequestId
  previewPending.value = false
  previewFires.value = []
  previewError.value = ''
  if (!props.canPreview || typeof cron !== 'string' || cron.trim() === '' || typeof timezone !== 'string' || timezone.trim() === '') return

  previewTimer = setTimeout(async () => {
    previewPending.value = true
    try {
      const fires = await schedulePreview.preview(cron, timezone)
      if (requestId === previewRequestId) previewFires.value = fires.slice(0, 3)
    }
    catch (err: unknown) {
      if (requestId === previewRequestId) {
        const message = extractApiError(err)
        previewError.value = message && message !== 'Something went wrong' ? message : t('fleet.schedules.form.previewError')
      }
    }
    finally {
      if (requestId === previewRequestId) previewPending.value = false
    }
  }, 400)
}

watch(previewInputs, ([cron, timezone]) => requestPreview(cron, timezone), { flush: 'post' })

onBeforeUnmount(() => {
  if (previewTimer !== undefined) clearTimeout(previewTimer)
  previewRequestId += 1
})

/**
 * The preview of the values the dialog opened with. A keyed dialog (the schedules list) mounts with
 * `open` already true and its values already filled, so neither watcher below ever fires for it.
 */
onMounted(() => {
  if (props.open) requestPreview(formValues.cron, formValues.timezone)
})

// Reopening shows the stored values again, not the last unsaved edit — and previews them again.
watch(() => props.open, (open) => {
  if (open) {
    customZone.value = false
    openedZone.value = initialValues().timezone ?? ''
    resetForm({ values: initialValues() })
    requestPreview(formValues.cron, formValues.timezone)
  }
})

const onSubmit = handleSubmit(async (values) => {
  try {
    const saved = props.schedule
      ? await update(props.schedule.id, toSchedulePatchBody(values))
      : await create(toCreateScheduleBody(values))
    if ('permissionKey' in saved) {
      toast.success(t('fleet.dispatch.scheduleApproval', { id: saved.id }))
      emit('update:open', false)
      await navigateTo(inboxHref(props.slug, saved.id))
      return
    }
    toast.success(t(props.schedule ? 'fleet.schedules.toast.updated' : 'fleet.schedules.toast.created'))
    emit('saved', saved)
    emit('update:open', false)
  }
  catch (err: unknown) {
    // Stay open so the input is kept (D185 pattern); the page reloads in case its view is stale.
    toast.error(extractApiError(err))
    emit('failed')
  }
}, async () => {
  // The refusal is what renders aria-invalid and the messages, so wait for that update first.
  await nextTick()
  focusFirstInvalid(formRef.value)
})
</script>
