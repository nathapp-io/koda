<template>
  <Dialog :open="open" @update:open="onOpenChange">
    <DialogContent class="min-w-0 w-[calc(100vw-2rem)] max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-[600px]" @interact-outside="guardClose" @escape-key-down="guardClose">
      <DialogHeader>
        <DialogTitle>{{ t('fleet.runners.enrollment.title') }}</DialogTitle>
      </DialogHeader>

      <form v-if="!created" class="space-y-4" @submit="onSubmit">
        <FormField v-slot="{ componentField }" name="labels">
          <FormItem>
            <FormLabel>{{ t('fleet.runners.enrollment.labels') }}</FormLabel>
            <FormControl><Input v-bind="componentField" :placeholder="t('fleet.runners.enrollment.labelsPlaceholder')" /></FormControl>
            <p class="text-xs text-muted-foreground">{{ t('fleet.runners.enrollment.labelsHint') }}</p>
            <FormMessage />
          </FormItem>
        </FormField>
        <div class="flex justify-end gap-2">
          <Button type="button" variant="outline" :disabled="isSubmitting" @click="onOpenChange(false)">{{ t('common.cancel') }}</Button>
          <Button type="submit" :disabled="isSubmitting">
            {{ isSubmitting ? t('fleet.runners.enrollment.submitting') : t('fleet.runners.enrollment.submit') }}
          </Button>
        </div>
      </form>

      <div v-else class="enrollment-results space-y-4">
        <!-- US-004: the result heading is where focus lands once the token replaces the form. The
             token itself stays out of any live region: it is shown once and read only on purpose. -->
        <h3 id="enrollment-token-result-heading" tabindex="-1" class="text-base font-medium">{{ t('fleet.runners.enrollment.resultHeading') }}</h3>
        <p class="text-sm text-muted-foreground">
          {{ t('fleet.runners.enrollment.tokenOnce', { expiresAt: dates.dateTime(created.expiresAt) }) }}
        </p>
        <div class="enrollment-result-group space-y-1">
          <div class="flex min-w-0 items-center justify-between gap-2">
            <Label for="enrollment-token-value">{{ t('fleet.runners.enrollment.token') }}</Label>
            <Button type="button" variant="outline" :aria-label="`${t('fleet.common.copy')} ${t('fleet.runners.enrollment.token')}`" @click="copy(created.token, 'token')">{{ copied === 'token' ? t('fleet.common.copied') : t('fleet.common.copy') }}</Button>
          </div>
          <textarea id="enrollment-token-value" :value="created.token" readonly rows="8" class="enrollment-value w-full select-text resize-none break-all rounded-md border border-input bg-background px-3 py-2 font-mono text-sm [overflow-wrap:anywhere]" data-testid="enrollment-token" @focus="selectAll" />
        </div>
        <div class="enrollment-result-group space-y-1">
          <div class="flex min-w-0 items-center justify-between gap-2">
            <Label>{{ t('fleet.runners.enrollment.command') }}</Label>
            <Button type="button" variant="outline" :aria-label="`${t('fleet.common.copy')} ${t('fleet.runners.enrollment.command')}`" @click="copy(command, 'command')">{{ copied === 'command' ? t('fleet.common.copied') : t('fleet.common.copy') }}</Button>
          </div>
          <pre class="enrollment-value w-full select-text whitespace-pre-wrap break-all rounded-md border border-border bg-muted p-2 font-mono text-xs">{{ command }}</pre>
          <p class="enrollment-hint text-xs text-muted-foreground">{{ t('fleet.runners.enrollment.commandHint') }}</p>
        </div>
        <div class="flex justify-end">
          <Button type="button" @click="onOpenChange(false)">{{ t('common.done') }}</Button>
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import * as z from 'zod'
import { extractApiError } from '~/composables/useApi'
import { focusById } from '~/lib/focus-target'
import { parseLabels } from '~/lib/fleet-validation'
import { enrollCommand } from '~/lib/fleet-enroll'
import { useLocalDates } from '~/lib/local-dates'
import type { FleetEnrollmentCreated } from '~/lib/fleet-types'

defineProps<{ open: boolean }>()

const emit = defineEmits<{ (e: 'update:open', value: boolean): void }>()

const i18n = useI18n()
const { t } = i18n
const dates = useLocalDates(i18n)
const toast = useAppToast()
const { createEnrollment } = useFleetRunners()

const created = ref<FleetEnrollmentCreated | null>(null)
const copied = ref<'token' | 'command' | null>(null)
// Bumped on every close: a token request that answers after the dialog closed must not
// reappear when it is opened again.
let generation = 0

const formSchema = toTypedSchema(z.object({
  labels: z.string().superRefine((value, ctx) => {
    const parsed = parseLabels(value)
    if (parsed.ok) return
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: parsed.error === 'tooMany' ? t('fleet.validation.labelsTooMany') : t('fleet.validation.labelInvalid', { label: parsed.label }),
    })
  }),
}))

const { handleSubmit, isSubmitting, resetForm } = useForm({ validationSchema: formSchema, initialValues: { labels: '' } })

const command = computed(() => (created.value ? enrollCommand(window.location.origin, created.value.token) : ''))

const onSubmit = handleSubmit(async (values) => {
  const parsed = parseLabels(values.labels)
  if (!parsed.ok) return
  const started = generation
  try {
    const result = await createEnrollment(parsed.labels)
    // Unreachable while closing is blocked during the request (see guardClose), but a token that
    // arrives late must never be dropped silently: the server has already minted it, shown once.
    if (started !== generation) {
      toast.error(t('fleet.runners.enrollment.tokenLost'))
      return
    }
    created.value = result
    // US-004: the form the reader submitted is replaced by the token, which is shown once — name it.
    await nextTick()
    focusById('enrollment-token-result-heading')
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
})

/** navigator.clipboard is undefined on a plain-http origin (the VPN phase): say so, the text stays selectable. */
async function copy(text: string, which: 'token' | 'command'): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    copied.value = which
  } catch {
    toast.error(t('fleet.common.copyFailed'))
  }
}

function selectAll(event: FocusEvent): void {
  (event.target as HTMLInputElement | HTMLTextAreaElement | null)?.select()
}

/**
 * Only Done closes the dialog in two states, because both would lose a token the API already minted
 * and shows once: while one is showing, and while the create request is in flight.
 */
function guardClose(event: Event): void {
  if (created.value || isSubmitting.value) event.preventDefault()
}

/** Closing forgets the token: it is shown once (S1 spec §11). */
function onOpenChange(value: boolean): void {
  if (!value) {
    generation += 1
    created.value = null
    copied.value = null
    resetForm()
  }
  emit('update:open', value)
}
</script>
