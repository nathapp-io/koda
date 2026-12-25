<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { OFFERED_LEVELS, nameProblem, offeredDeliveries } from '~/lib/secrets'
import type { SecretLevel } from '~/lib/secrets'
import type { SecretInput } from '~/composables/useSecrets'
import type { SecretFormError, SecretFormField } from '~/lib/secret-errors'

/**
 * The add and rotate form of a secret. The value is held in one local ref and leaves only in `submit`;
 * it is emptied on cancel, on unmount, and whenever the parent raises `resetKey` (a write that finished,
 * failed or was abandoned). Rotating replaces the value and nothing else.
 */
const props = defineProps<{
  mode: 'add' | 'rotate'
  /** The secret being rotated. */
  name?: string
  /** Its level: a Low secret is warned about on rotation too. */
  rotatingLevel?: SecretLevel
  /** A project's repo choices; none hides the choice. */
  repos: ReadonlyArray<{ id: string; label: string }>
  /** The API's refusal of the last write. */
  error: SecretFormError | null
  /** A write is waiting for its proof or in flight: the form cannot be left. */
  locked: boolean
  resetKey: number
}>()
const emit = defineEmits<{ close: []; submit: [input: SecretInput | { value: string }] }>()

const { t } = useI18n()

/** The select item for "no repo": radix forbids an empty item value. */
const PROJECT_CHOICE = 'project'

const name = ref('')
const level = ref<SecretLevel>(OFFERED_LEVELS[0] ?? 'STANDARD')
const deliver = ref(false)
const repo = ref(PROJECT_CHOICE)
const value = ref('')
const nameError = ref('')
const valueError = ref('')

const adding = computed(() => props.mode === 'add')
/** Kept in a key or certificate file, but usually a paste slip in a token, which the mask hides. */
const endsWithBreak = computed(() => /[\r\n]$/.test(value.value))
const canDeliver = computed(() => offeredDeliveries(level.value).includes('JOB_VARIABLE'))
const hasRepos = computed(() => props.repos.length > 0)

/** The fields on screen; an error about any other one shows at the top. */
const shown = computed<Record<SecretFormField, boolean>>(() => ({
  name: adding.value,
  value: true,
  level: adding.value,
  deliveries: adding.value && canDeliver.value,
  repoId: adding.value && hasRepos.value,
}))
const topError = computed(() => {
  const field = props.error?.field
  return props.error && (field === undefined || !shown.value[field]) ? props.error.message : ''
})
function errorOf(field: SecretFormField): string {
  if (field === 'name' && nameError.value) return nameError.value
  if (field === 'value' && valueError.value) return valueError.value
  return props.error?.field === field ? props.error.message : ''
}

const showsLowHint = computed(() => (adding.value ? level.value : props.rotatingLevel) === 'LOW')
/** The name rules are the API's; this only points from a refused delivery back to the name. */
const reservedAdvice = computed(() => deliver.value && props.error?.field === 'deliveries')

const describedBy = (...ids: Array<string | false>): string | undefined => ids.filter(Boolean).join(' ') || undefined
const invalid = (field: SecretFormField): 'true' | undefined => (errorOf(field) ? 'true' : undefined)
const errorId = (field: SecretFormField, id: string): string | false => errorOf(field) !== '' && id

function chooseLevel(next: SecretLevel): void {
  level.value = next
  if (!offeredDeliveries(next).includes('JOB_VARIABLE')) deliver.value = false
}

const valueField = ref<HTMLTextAreaElement | null>(null)

/** Puts the person at the end of the value. */
function focusValue(): void {
  const field = valueField.value
  if (!field || typeof field.focus !== 'function') return
  field.focus()
  field.setSelectionRange(field.value.length, field.value.length)
}
defineExpose({ focusValue })

/** The pressed button goes with the breaks, so the focus moves to the value. */
async function removeTrailingBreaks(): Promise<void> {
  value.value = value.value.replace(/(?<![\r\n])[\r\n]+$/, '')
  await nextTick()
  focusValue()
}

/** The only local rules: a name's presence and length, and that there is a value at all. */
function accepted(): boolean {
  const problem = adding.value ? nameProblem(name.value) : null
  nameError.value = problem === null ? '' : t(problem === 'empty' ? 'secrets.errors.nameRequired' : 'secrets.errors.nameTooLong')
  valueError.value = value.value === '' ? t('secrets.errors.valueRequired') : ''
  return nameError.value === '' && valueError.value === ''
}

function submit(): void {
  if (props.locked || !accepted()) return
  if (!adding.value) return emit('submit', { value: value.value })
  emit('submit', {
    name: name.value,
    level: level.value,
    value: value.value,
    deliveries: deliver.value ? ['JOB_VARIABLE'] : [],
    ...(hasRepos.value && repo.value !== PROJECT_CHOICE ? { repoId: repo.value } : {}),
  })
}

function close(): void {
  if (props.locked) return
  value.value = ''
  emit('close')
}

watch(() => props.resetKey, () => { value.value = '' })
onBeforeUnmount(() => { value.value = '' })
</script>

<template>
  <Dialog :open="true" @update:open="(open: boolean) => { if (!open) close() }">
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{{ adding ? t('secrets.form.addTitle') : t('secrets.form.rotateTitle') }}</DialogTitle>
      </DialogHeader>
      <DialogDescription>{{ t('secrets.form.writeOnly') }}</DialogDescription>
      <form class="space-y-4" data-testid="secret-form" @submit.prevent="submit">
        <p v-if="topError" role="alert" class="text-sm text-status-rejected" data-testid="secret-form-error">{{ topError }}</p>
        <div class="space-y-2">
          <template v-if="adding">
            <Label for="secret-name">{{ t('secrets.name') }}</Label>
            <Input
              id="secret-name"
              :model-value="name"
              autocomplete="off"
              :aria-invalid="invalid('name')"
              :aria-describedby="describedBy('secret-name-hint', errorId('name', 'secret-name-error'))"
              data-testid="secret-form-name"
              @update:model-value="(next: string) => { name = next; nameError = '' }"
            />
            <p id="secret-name-hint" class="text-xs text-muted-foreground">{{ t('secrets.nameHint') }}</p>
          </template>
          <template v-else>
            <p class="text-sm font-medium">{{ t('secrets.name') }}</p>
            <p class="break-all font-mono text-sm" data-testid="secret-form-rotating">{{ props.name }}</p>
          </template>
          <p v-if="errorOf('name') && shown.name" id="secret-name-error" role="alert" class="text-sm text-status-rejected" data-testid="secret-form-name-error">{{ errorOf('name') }}</p>
        </div>
        <fieldset
          v-if="adding"
          class="space-y-2"
          :aria-invalid="invalid('level')"
          :aria-describedby="describedBy(showsLowHint && 'secret-level-hint', errorId('level', 'secret-level-error'))"
          data-testid="secret-form-level"
        >
          <legend class="mb-2 text-sm font-medium">{{ t('secrets.level') }}</legend>
          <div class="flex flex-wrap gap-2">
            <Button
              v-for="option in OFFERED_LEVELS"
              :key="option"
              type="button"
              :variant="level === option ? 'default' : 'outline'"
              :aria-pressed="level === option"
              :data-testid="`secret-form-level-${option}`"
              @click="chooseLevel(option)"
            >
              {{ t(`secrets.levels.${option}`) }}
            </Button>
          </div>
          <p v-if="showsLowHint" id="secret-level-hint" class="text-xs text-muted-foreground">{{ t('secrets.lowHint') }}</p>
          <p v-if="errorOf('level')" id="secret-level-error" role="alert" class="text-sm text-status-rejected" data-testid="secret-form-level-error">{{ errorOf('level') }}</p>
        </fieldset>
        <div class="space-y-2">
          <Label for="secret-value">{{ adding ? t('secrets.value') : t('secrets.newValue') }}</Label>
          <!-- A textarea keeps a key's or certificate's line breaks, which a single-line input drops; it is masked by style. -->
          <textarea
            id="secret-value"
            ref="valueField"
            :value="value"
            rows="3"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            data-1p-ignore
            data-lpignore="true"
            style="-webkit-text-security: disc; text-security: disc"
            class="flex w-full resize-y rounded-md border border-input bg-background px-3 py-2 font-mono text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            :aria-invalid="invalid('value')"
            :aria-describedby="describedBy('secret-value-hint', endsWithBreak && 'secret-value-trailing-break', !adding && showsLowHint && 'secret-level-hint', errorId('value', 'secret-value-error'))"
            data-testid="secret-form-value"
            @input="value = ($event.target as HTMLTextAreaElement).value; valueError = ''"
          />
          <p id="secret-value-hint" class="text-xs text-muted-foreground">{{ t('secrets.valueHint') }}</p>
          <!-- Always in the page: a screen reader announces a change to a status, not one that arrives with its text. -->
          <p
            id="secret-value-trailing-break"
            role="status"
            :class="endsWithBreak ? 'text-sm text-priority-high' : 'sr-only'"
            :data-testid="endsWithBreak ? 'secret-value-trailing-break' : undefined"
          >{{ endsWithBreak ? t('secrets.trailingBreak') : '' }}</p>
          <Button v-if="endsWithBreak" type="button" variant="outline" size="sm" data-testid="secret-value-remove-break" @click="removeTrailingBreaks">{{ t('secrets.removeBreak') }}</Button>
          <p v-if="!adding && showsLowHint" id="secret-level-hint" class="text-xs text-muted-foreground">{{ t('secrets.lowHint') }}</p>
          <p v-if="errorOf('value')" id="secret-value-error" role="alert" class="text-sm text-status-rejected" data-testid="secret-form-value-error">{{ errorOf('value') }}</p>
        </div>
        <div v-if="adding && canDeliver" class="space-y-1">
          <label class="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              :checked="deliver"
              :aria-invalid="invalid('deliveries')"
              :aria-describedby="describedBy('secret-deliver-hint', errorId('deliveries', 'secret-deliveries-error'), reservedAdvice && 'secret-delivery-reserved')"
              data-testid="secret-form-deliver"
              @change="deliver = ($event.target as HTMLInputElement).checked"
            >
            {{ t('secrets.deliver') }}
          </label>
          <p id="secret-deliver-hint" class="text-xs text-muted-foreground">{{ t('secrets.deliverHint') }}</p>
          <p v-if="errorOf('deliveries')" id="secret-deliveries-error" role="alert" class="text-sm text-status-rejected" data-testid="secret-form-deliveries-error">{{ errorOf('deliveries') }}</p>
          <p v-if="reservedAdvice" id="secret-delivery-reserved" class="text-sm text-status-rejected" data-testid="secret-form-delivery-reserved">{{ t('secrets.deliveryReserved') }}</p>
        </div>
        <div v-if="adding && hasRepos" class="space-y-2">
          <Label id="secret-repo-label">{{ t('secrets.repo') }}</Label>
          <Select :model-value="repo" data-testid="secret-form-repo" @update:model-value="(next: string) => { repo = next }">
            <SelectTrigger
              aria-labelledby="secret-repo-label"
              :aria-invalid="invalid('repoId')"
              :aria-describedby="describedBy(errorId('repoId', 'secret-repo-error'))"
              data-testid="secret-form-repo-trigger"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem :value="PROJECT_CHOICE">{{ t('secrets.wholeProject') }}</SelectItem>
              <SelectItem v-for="option in repos" :key="option.id" :value="option.id">{{ option.label }}</SelectItem>
            </SelectContent>
          </Select>
          <p v-if="errorOf('repoId')" id="secret-repo-error" role="alert" class="text-sm text-status-rejected" data-testid="secret-form-repoId-error">{{ errorOf('repoId') }}</p>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" :disabled="locked" data-testid="secret-form-cancel" @click="close">{{ t('common.cancel') }}</Button>
          <Button type="submit" :disabled="locked" data-testid="secret-form-submit">{{ adding ? t('secrets.form.submitAdd') : t('secrets.form.submitRotate') }}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
