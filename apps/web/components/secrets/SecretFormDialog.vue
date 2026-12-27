<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import SecretHostsField from '~/components/secrets/SecretHostsField.vue'
import SecretValueField from '~/components/secrets/SecretValueField.vue'
import { mayBeJobVariable } from '~/lib/job-variable-names'
import { DELIVERY_KEYS, OFFERED_LEVELS, hostProblem, nameProblem, offeredDeliveries, parseHostLines } from '~/lib/secrets'
import type { SecretLevel } from '~/lib/secrets'
import type { SecretInput } from '~/composables/useSecrets'
import type { SecretFormError, SecretFormField } from '~/lib/secret-errors'

/**
 * The add, rotate and hosts form of a secret. The value is held in one local ref and leaves only in `submit`;
 * it is emptied on cancel, on unmount, and whenever the parent raises `resetKey` (a write that finished,
 * failed or was abandoned). Rotating replaces the value and nothing else; the hosts form sends only the hosts
 * of the masked delivery, whether it is being turned on or edited.
 */
const props = defineProps<{
  mode: 'add' | 'rotate' | 'hosts'
  /** The hosts the secret has, for the hosts form. */
  hosts?: readonly string[]
  /** The hosts form of a secret that is masked already. */
  masked?: boolean
  /** The secret being changed. */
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
const emit = defineEmits<{ close: []; submit: [input: SecretInput | { value: string } | { maskHosts: string[] }] }>()

const { t } = useI18n()

/** The select item for "no repo": radix forbids an empty item value. */
const PROJECT_CHOICE = 'project'

const name = ref('')
const level = ref<SecretLevel>(OFFERED_LEVELS[0] ?? 'STANDARD')
const deliver = ref(false)
const mask = ref(false)
const hostLines = ref((props.hosts ?? []).join('\n'))
const hostsError = ref('')
const repo = ref(PROJECT_CHOICE)
const value = ref('')
const nameError = ref('')
const valueError = ref('')

const adding = computed(() => props.mode === 'add')
const editingHosts = computed(() => props.mode === 'hosts')
/** The delivery of this level that has a plain tick; masking has its own. */
const offered = computed(() => offeredDeliveries(level.value).find((delivery) => delivery !== 'MASKED_VARIABLE'))
const maskable = computed(() => offeredDeliveries(level.value).includes('MASKED_VARIABLE'))
const hasRepos = computed(() => props.repos.length > 0)

/** The fields on screen; an error about any other one shows at the top. */
const shown = computed<Record<SecretFormField, boolean>>(() => ({
  name: adding.value,
  value: !editingHosts.value,
  level: adding.value,
  deliveries: adding.value && offered.value !== undefined,
  maskHosts: editingHosts.value || (adding.value && mask.value),
  repoId: adding.value && hasRepos.value,
}))
/** The API refuses a delivery of a masked secret for its name or for its stored value, in the same words. */
const refusedMasking = computed(() => editingHosts.value && !props.masked && props.error?.field === 'deliveries')
const reservedName = computed(() => !mayBeJobVariable(props.name ?? ''))
const topError = computed(() => {
  if (refusedMasking.value && !reservedName.value) return t('secrets.masked.valueNotMaskable')
  const field = props.error?.field
  return props.error && (field === undefined || !shown.value[field]) ? props.error.message : ''
})
function errorOf(field: SecretFormField): string {
  if (field === 'name' && nameError.value) return nameError.value
  if (field === 'value' && valueError.value) return valueError.value
  if (field === 'maskHosts') return hostsError.value || (props.error?.field === field ? t('secrets.masked.hostRefused') : '')
  return props.error?.field === field ? props.error.message : ''
}

const showsLowHint = computed(() => (adding.value ? level.value : props.rotatingLevel) === 'LOW')
/** The name rules are the API's; this only points from a refused delivery back to the name. */
const reservedAdvice = computed(() => {
  if (editingHosts.value) return refusedMasking.value && reservedName.value
  return props.error?.field === 'deliveries' && (mask.value || (deliver.value && offered.value === 'JOB_VARIABLE'))
})

const describedBy = (...ids: Array<string | false>): string | undefined => ids.filter(Boolean).join(' ') || undefined
const invalid = (field: SecretFormField): 'true' | undefined => (errorOf(field) ? 'true' : undefined)
const errorId = (field: SecretFormField, id: string): string | false => errorOf(field) !== '' && id

function chooseLevel(next: SecretLevel): void {
  // A tick made for one kind of delivery is no consent to another.
  if (next !== level.value) {
    deliver.value = false
    mask.value = false
  }
  level.value = next
}

const valueField = ref<InstanceType<typeof SecretValueField> | null>(null)

const hostsField = ref<InstanceType<typeof SecretHostsField> | null>(null)

/** Puts the person at the end of the value, or at the hosts when the form has no value. */
function focusValue(): void {
  if (editingHosts.value) hostsField.value?.focus()
  else valueField.value?.focus()
}
defineExpose({ focusValue })

/** What is wrong with the hosts as typed, or empty. */
function hostsProblemText(): string {
  const hosts = parseHostLines(hostLines.value)
  if (hosts.length === 0) return t('secrets.masked.hostsRequired')
  const problem = hostProblem(hosts)
  if (problem === null) return ''
  if (problem.kind === 'tooMany') return t('secrets.masked.hostsTooMany')
  return problem.kind === 'repeated'
    ? t('secrets.masked.hostRepeated', { host: problem.host })
    : t('secrets.masked.hostNotPlain', { host: problem.host })
}

/** The local rules: a name's presence and length, a value at all, and hosts without a plain mistake. */
function accepted(): boolean {
  const problem = adding.value ? nameProblem(name.value) : null
  nameError.value = problem === null ? '' : t(problem === 'empty' ? 'secrets.errors.nameRequired' : 'secrets.errors.nameTooLong')
  valueError.value = !editingHosts.value && value.value === '' ? t('secrets.errors.valueRequired') : ''
  hostsError.value = shown.value.maskHosts ? hostsProblemText() : ''
  return nameError.value === '' && valueError.value === '' && hostsError.value === ''
}

function newSecret(): SecretInput {
  const plain = deliver.value && offered.value ? [offered.value] : []
  return {
    name: name.value,
    level: level.value,
    value: value.value,
    deliveries: mask.value ? ['MASKED_VARIABLE', ...plain] : plain,
    ...(mask.value ? { maskHosts: parseHostLines(hostLines.value) } : {}),
    ...(hasRepos.value && repo.value !== PROJECT_CHOICE ? { repoId: repo.value } : {}),
  }
}

function submit(): void {
  if (props.locked || !accepted()) return
  if (editingHosts.value) return emit('submit', { maskHosts: parseHostLines(hostLines.value) })
  emit('submit', adding.value ? newSecret() : { value: value.value })
}

const title = computed(() => {
  if (adding.value) return t('secrets.form.addTitle')
  if (!editingHosts.value) return t('secrets.form.rotateTitle')
  return t(props.masked ? 'secrets.masked.editTitle' : 'secrets.masked.check')
})
const submitLabel = computed(() => {
  if (adding.value) return t('secrets.form.submitAdd')
  if (!editingHosts.value) return t('secrets.form.submitRotate')
  return t(props.masked ? 'secrets.masked.saveHosts' : 'secrets.masked.actionOn')
})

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
        <DialogTitle>{{ title }}</DialogTitle>
      </DialogHeader>
      <DialogDescription>{{ editingHosts ? t('secrets.masked.hint') : t('secrets.form.writeOnly') }}</DialogDescription>
      <form class="space-y-4" data-testid="secret-form" @submit.prevent="submit">
        <p v-if="topError" role="alert" class="text-sm text-status-rejected" data-testid="secret-form-error">{{ topError }}</p>
        <p v-if="editingHosts && reservedAdvice" role="alert" class="text-sm text-status-rejected" data-testid="secret-form-delivery-reserved">{{ t('secrets.masked.reservedName') }}</p>
        <div v-if="!editingHosts" class="space-y-2">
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
        <div v-if="!editingHosts" class="space-y-2">
          <Label for="secret-value">{{ adding ? t('secrets.value') : t('secrets.newValue') }}</Label>
          <SecretValueField
            id="secret-value"
            ref="valueField"
            test-id="secret-form-value"
            :model-value="value"
            :hint="t('secrets.valueHint')"
            :break-warning="t('secrets.trailingBreak')"
            :invalid="errorOf('value') !== ''"
            :described-by="[!adding && showsLowHint && 'secret-level-hint', errorId('value', 'secret-value-error')]"
            @update:model-value="(next: string) => { value = next; valueError = '' }"
          />
          <p v-if="!adding && showsLowHint" id="secret-level-hint" class="text-xs text-muted-foreground">{{ t('secrets.lowHint') }}</p>
          <p v-if="errorOf('value')" id="secret-value-error" role="alert" class="text-sm text-status-rejected" data-testid="secret-form-value-error">{{ errorOf('value') }}</p>
        </div>
        <div v-if="adding && maskable" class="space-y-2">
          <div class="space-y-1">
            <label class="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                :checked="mask"
                :aria-invalid="invalid('deliveries')"
                :aria-describedby="describedBy('secret-mask-hint', mask && 'secret-mask-limit', errorId('deliveries', 'secret-deliveries-error'), reservedAdvice && 'secret-delivery-reserved')"
                data-testid="secret-form-mask"
                @change="mask = ($event.target as HTMLInputElement).checked"
              >
              {{ t(DELIVERY_KEYS.MASKED_VARIABLE.check) }}
            </label>
            <p id="secret-mask-hint" class="text-xs text-muted-foreground">{{ t(DELIVERY_KEYS.MASKED_VARIABLE.hint) }}</p>
          </div>
        </div>
        <template v-if="shown.maskHosts">
          <p v-if="editingHosts" class="break-all font-mono text-sm" data-testid="secret-form-rotating">{{ props.name }}</p>
          <p id="secret-mask-limit" class="text-xs text-priority-high" data-testid="secret-form-mask-limit">{{ t('secrets.masked.limit') }}</p>
          <SecretHostsField
            id="secret-hosts"
            ref="hostsField"
            test-id="secret-form-hosts"
            :model-value="hostLines"
            :error="errorOf('maskHosts')"
            :described-by="editingHosts ? 'secret-mask-limit' : undefined"
            @update:model-value="(next: string) => { hostLines = next; hostsError = '' }"
          />
        </template>
        <div v-if="adding && offered" class="space-y-1">
          <label class="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              :checked="deliver"
              :aria-invalid="invalid('deliveries')"
              :aria-describedby="describedBy('secret-deliver-hint', errorId('deliveries', 'secret-deliveries-error'), reservedAdvice && !mask && 'secret-delivery-reserved')"
              data-testid="secret-form-deliver"
              @change="deliver = ($event.target as HTMLInputElement).checked"
            >
            {{ t(DELIVERY_KEYS[offered].check) }}
          </label>
          <p id="secret-deliver-hint" class="text-xs text-muted-foreground">{{ t(DELIVERY_KEYS[offered].hint) }}</p>
        </div>
        <template v-if="shown.deliveries">
          <p v-if="errorOf('deliveries')" id="secret-deliveries-error" role="alert" class="text-sm text-status-rejected" data-testid="secret-form-deliveries-error">{{ errorOf('deliveries') }}</p>
          <p v-if="reservedAdvice" id="secret-delivery-reserved" class="text-sm text-status-rejected" data-testid="secret-form-delivery-reserved">{{ t('secrets.deliveryReserved') }}</p>
        </template>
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
          <Button type="submit" :disabled="locked" data-testid="secret-form-submit">{{ submitLabel }}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
