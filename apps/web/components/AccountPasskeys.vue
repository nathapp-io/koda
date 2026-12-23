<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useForm } from 'vee-validate'
import * as z from 'zod'
import { extractApiError } from '~/composables/useApi'
import { useLocalDates } from '~/lib/local-dates'
import {
  cancelPasskeyPrompt,
  isPasskeyAlreadyRegistered,
  isPasskeyCancelled,
  pageOrigin,
  passkeysSupported,
  registerPasskey,
} from '~/lib/passkey-browser'
import type { PasskeyRegistrationOptions } from '~/lib/passkey-browser'
import { describeSessionDevice, sessionDeviceLabel } from '~/lib/session-device'
import { toTypedSchema } from '~/lib/zod-vee-adapter'

/**
 * account-passkeys US-011/US-012: the Passkeys account section. It owns its list load, lists, adds
 * and removes passkeys, and explains why a passkey cannot be added when the server has no address,
 * the browser is unsupported, or the page is not at the address the server named.
 *
 * The list is an independent read: the API serves it with or without a relying party and whatever
 * the browser supports, so a stored passkey stays visible — and removable — when adding is
 * unavailable. Removal is never gated on availability, origin or browser support.
 *
 * Adding and removing both ask for the account password and, when 2FA is on, a second factor. That
 * proof is spent at the options call: `POST /auth/passkeys` carries no password or factor, because
 * the challenge the options route issued already belongs to this user and this session.
 */
interface PasskeyDto {
  id: string
  name: string
  createdAt: string
  lastUsedAt: string | null
}
interface PasskeyOptionsAnswer {
  challengeId: string
  options: PasskeyRegistrationOptions
}
interface TwoFactorStatus {
  enabled: boolean
}

const PASSKEY_NAME_MAX = 100

const props = defineProps<{ active?: boolean }>()
const emit = defineEmits<{ 'recovery-attempt': [] }>()
const { t, ...i18n } = useI18n()
const { $api } = useApi()
const toast = useAppToast()
const { dateTime } = useLocalDates(i18n)

const passkeys = ref<PasskeyDto[]>([])
const loading = ref(true)
const loadFailed = ref(false)
/** The public availability answer; null while its read is in flight or when that read failed. */
const availability = ref<{ available: boolean; origin: string | null } | null>(null)
/**
 * Browser facts. Assumed true/empty until `onMounted` reads them, so the server-rendered HTML and
 * the first client render agree: the guidance and the add button never flash during hydration.
 */
const supported = ref(true)
const ownOrigin = ref('')

/** The name a new passkey starts with: this browser, named the way the sessions list names it. */
const defaultName = ref('')
/** Whether GET /auth/2fa says the account has 2FA on; drives the code field of both proof forms. */
const twoFactorEnabled = ref(false)
/**
 * The one 2FA read both forms share. It starts when the first proof form opens, not with the
 * section: a person who only looks at the list makes no request they do not need.
 */
let statusGeneration = 0
/** The last status read failed: the proof forms cannot know whether a code is needed. */
const twoFactorUnknown = ref(false)
/** A status read is outstanding: neither proof form may submit on an unconfirmed status. */
const twoFactorLoading = ref(false)

const adding = ref(false)
const addError = ref<string | null>(null)
const addRecoveryMode = ref(false)
const removing = ref<string | null>(null)
const removeError = ref<string | null>(null)
const removeRecoveryMode = ref(false)
const removeBusy = ref(false)
let addGeneration = 0
const addPhase = ref<'options' | 'prompt' | 'saving' | null>(null)
const busy = computed(() => removeBusy.value || addPhase.value !== null)

/**
 * Bumped by every list load, as in AccountSessions: a retry clicked while the first request is in
 * flight starts a second one, and only the newest answer may paint the list.
 */
let loadGeneration = 0
let loadPromise: Promise<void> = Promise.resolve()

function loadPasskeys(): Promise<void> {
  loadPromise = runLoad()
  return loadPromise
}

async function runLoad(): Promise<void> {
  const generation = ++loadGeneration
  loadFailed.value = false
  loading.value = true
  try {
    const list = await $api.get<PasskeyDto[]>('/auth/passkeys')
    if (generation !== loadGeneration) return
    passkeys.value = list
    loading.value = false
  } catch {
    if (generation !== loadGeneration) return
    passkeys.value = []
    loadFailed.value = true
    loading.value = false
  }
}

const guidance = computed<'unsupported' | 'unavailable' | 'otherAddress' | null>(() => {
  if (!supported.value) return 'unsupported'
  const answer = availability.value
  if (answer === null) return null
  if (!answer.available) return 'unavailable'
  if (answer.origin !== null && answer.origin !== ownOrigin.value) return 'otherAddress'
  return null
})

const canAdd = computed(() => supported.value
  && availability.value?.available === true
  && availability.value.origin !== null
  && availability.value.origin === ownOrigin.value)

const otherOrigin = computed(() => availability.value?.origin ?? '')
/** A passkey works only at the server's own address, so the person goes to the account page there. */
const otherAddressLink = computed(() => `${otherOrigin.value}/settings/account?section=passkeys`)

function lastUsedLabel(passkey: PasskeyDto): string {
  if (passkey.lastUsedAt === null) return t('auth.account.passkeys.neverUsed')
  return t('auth.account.passkeys.lastUsed', { time: dateTime(passkey.lastUsedAt) })
}

/** The proof body a proof route reads: the password, and the factor only when 2FA is on. */
function proofBody(password: string, factor: string, recoveryMode: boolean): Record<string, string> {
  if (!twoFactorEnabled.value) return { password }
  return recoveryMode
    ? { password, recoveryCode: factor }
    : { password, '2fa': factor }
}

async function postProof<T>(path: string, body: Record<string, string>): Promise<T> {
  try {
    return await $api.post<T>(path, body)
  } finally {
    // The guard can spend a code even if a later step fails or the user cancels the prompt.
    if (body.recoveryCode) emit('recovery-attempt')
  }
}

async function readTwoFactorStatus(): Promise<void> {
  const mine = ++statusGeneration
  twoFactorLoading.value = true
  try {
    const status = await $api.get<TwoFactorStatus>('/auth/2fa')
    if (mine !== statusGeneration) return
    twoFactorUnknown.value = typeof status?.enabled !== 'boolean'
    if (!twoFactorUnknown.value) twoFactorEnabled.value = status.enabled
  } catch {
    if (mine === statusGeneration) twoFactorUnknown.value = true
  } finally {
    if (mine === statusGeneration) twoFactorLoading.value = false
  }
}

// Returning with a form open must start a new read even if the previous one is still pending.
watch(() => props.active, (active) => {
  if (!active) {
    if (addPhase.value !== 'saving') invalidateAdd()
  } else if (adding.value || removing.value !== null) void readTwoFactorStatus()
})

const addSchema = computed(() => toTypedSchema(z.object({
  name: z.string().trim()
    .min(1, t('auth.account.passkeys.nameRequired'))
    .max(PASSKEY_NAME_MAX, t('auth.account.passkeys.nameTooLong')),
  password: z.string().min(1, t('auth.account.passkeys.passwordRequired')),
  factor: twoFactorEnabled.value ? z.string().min(1, t('auth.account.passkeys.codeRequired')) : z.string(),
})))
const {
  defineField: defineAddField,
  errors: addErrors,
  handleSubmit: handleAddSubmit,
  resetForm: resetAddForm,
} = useForm({
  validationSchema: addSchema,
  initialValues: { name: '', password: '', factor: '' },
})
const [addName] = defineAddField('name')
const [addPassword] = defineAddField('password')
const [addFactor] = defineAddField('factor')

const removeSchema = computed(() => toTypedSchema(z.object({
  password: z.string().min(1, t('auth.account.passkeys.passwordRequired')),
  factor: twoFactorEnabled.value ? z.string().min(1, t('auth.account.passkeys.codeRequired')) : z.string(),
})))
const {
  defineField: defineRemoveField,
  errors: removeErrors,
  handleSubmit: handleRemoveSubmit,
  resetForm: resetRemoveForm,
  isSubmitting: removeSubmitting,
} = useForm({
  validationSchema: removeSchema,
  initialValues: { password: '', factor: '' },
})
const [removePassword] = defineRemoveField('password')
const [removeFactor] = defineRemoveField('factor')

function clearAddProof(): void {
  addRecoveryMode.value = false
  resetAddForm({ values: { name: defaultName.value, password: '', factor: '' } })
}
function clearRemoveProof(): void {
  removeRecoveryMode.value = false
  resetRemoveForm({ values: { password: '', factor: '' } })
}

async function openAddForm(): Promise<void> {
  adding.value = true
  addError.value = null
  clearAddProof()
  await readTwoFactorStatus()
}
function invalidateAdd(): void {
  addGeneration++
  if (addPhase.value === 'prompt') cancelPasskeyPrompt()
  addPhase.value = null
}
onBeforeUnmount(invalidateAdd)

function closeAddForm(): void {
  invalidateAdd()
  adding.value = false
  addError.value = null
  clearAddProof()
}

async function openRemoveForm(id: string): Promise<void> {
  removing.value = id
  removeError.value = null
  clearRemoveProof()
  await readTwoFactorStatus()
}
function closeRemoveForm(): void {
  removing.value = null
  removeError.value = null
  clearRemoveProof()
}

/**
 * A refusal the person must see: the message where they were typing, and the toast every other
 * account refusal uses. Never called for a cancelled browser prompt — that is not an error.
 */
function showAddError(message: string): void {
  addError.value = message
  toast.error(message)
}
function showRemoveError(message: string): void {
  removeError.value = message
  toast.error(message)
}

function submitAdd(event: Event): void {
  if (!adding.value || busy.value || twoFactorUnknown.value || twoFactorLoading.value) return
  const mine = ++addGeneration
  // Capture ownership before asynchronous form validation, not just before the options call.
  void handleAddSubmit(async values => {
    if (mine !== addGeneration || busy.value || twoFactorUnknown.value || twoFactorLoading.value) return
    addPhase.value = 'options'
    addError.value = null
    try {
      const started = await postProof<PasskeyOptionsAnswer>(
        '/auth/passkeys/options',
        proofBody(values.password, values.factor, addRecoveryMode.value),
      )
      if (mine !== addGeneration) return
      addPhase.value = 'prompt'
      const credential = await registerPasskey(started.options)
      if (mine !== addGeneration) return
      // A write already sent cannot be cancelled. Wait for its outcome before closing the form.
      addPhase.value = 'saving'
      const stored = await $api.post<PasskeyDto>('/auth/passkeys', {
        challengeId: started.challengeId,
        name: values.name.trim(),
        credential,
      })
      if (mine !== addGeneration) return
      if (loading.value) await loadPromise
      if (mine !== addGeneration) return
      if (loadFailed.value) await loadPasskeys()
      else if (!passkeys.value.some(passkey => passkey.id === stored.id)) passkeys.value = [...passkeys.value, stored]
      if (mine !== addGeneration) return
      closeAddForm()
      toast.success(t('auth.account.passkeys.added'))
    } catch (err: unknown) {
      if (mine !== addGeneration) return
      if (addPhase.value === 'prompt' && isPasskeyCancelled(err)) return
      showAddError(addPhase.value === 'prompt' && isPasskeyAlreadyRegistered(err)
        ? t('auth.passkeys.alreadyOnDevice')
        : extractApiError(err))
    } finally {
      if (mine === addGeneration) addPhase.value = null
    }
  })(event)
}

const submitRemove = handleRemoveSubmit(async (values) => {
  const id = removing.value
  if (id === null || busy.value || twoFactorUnknown.value || twoFactorLoading.value) return
  removeBusy.value = true
  removeError.value = null
  try {
    await postProof(
      `/auth/passkeys/${encodeURIComponent(id)}/remove`,
      proofBody(values.password, values.factor, removeRecoveryMode.value),
    )
    loadGeneration++
    loading.value = false
    loadFailed.value = false
    passkeys.value = passkeys.value.filter(passkey => passkey.id !== id)
    closeRemoveForm()
    toast.success(t('auth.account.passkeys.removed'))
  } catch (err: unknown) {
    // The passkey stays listed: the API refused the proof or the removal, nothing was deleted.
    showRemoveError(extractApiError(err))
  } finally {
    removeBusy.value = false
  }
})

onMounted(async () => {
  supported.value = passkeysSupported()
  ownOrigin.value = pageOrigin()
  const userAgent = typeof navigator === 'undefined' ? null : navigator.userAgent
  defaultName.value = sessionDeviceLabel(describeSessionDevice(userAgent), t)
  void loadPasskeys()
  try {
    const answer = await $api.get<{ available?: boolean; origin?: string | null }>('/auth/passkeys/availability')
    availability.value = { available: answer?.available === true, origin: answer?.origin ?? null }
  } catch {
    // A failed read is not an answer: no add button, and no guidance that would blame the server's
    // address for what may have been a network error. The list keeps working.
    availability.value = null
  }
})
</script>

<template>
  <section class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="text-lg font-semibold">{{ t('auth.account.passkeys.title') }}</h2>
      <Button v-if="canAdd && !adding" type="button" data-testid="account-passkey-add" @click="openAddForm">{{ t('auth.account.passkeys.add') }}</Button>
    </div>
    <p v-if="guidance === 'unsupported'" data-testid="account-passkeys-guidance" class="text-sm text-muted-foreground">{{ t('auth.passkeys.unsupported') }}</p>
    <p v-else-if="guidance === 'unavailable'" data-testid="account-passkeys-guidance" class="text-sm text-muted-foreground">{{ t('auth.passkeys.unavailable') }}</p>
    <p v-else-if="guidance === 'otherAddress'" data-testid="account-passkeys-guidance" class="text-sm text-muted-foreground">
      {{ t('auth.passkeys.otherAddress') }}
      <NuxtLink :to="otherAddressLink" data-testid="account-passkeys-other-address-link" class="text-link underline">{{ otherOrigin }}</NuxtLink>
    </p>
    <form v-if="adding" data-testid="account-passkey-add-form" class="space-y-4 rounded-md border border-border p-4" @submit.prevent="submitAdd">
      <label for="account-passkey-name">{{ t('auth.account.passkeys.name') }}</label>
      <input id="account-passkey-name" :value="addName" type="text" autocomplete="off" class="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" @input="addName = ($event.target as HTMLInputElement).value">
      <p v-if="addErrors.name" class="text-sm text-status-rejected">{{ addErrors.name }}</p>
      <label for="account-passkey-password">{{ t('auth.account.passkeys.password') }}</label>
      <input id="account-passkey-password" :value="addPassword" type="password" autocomplete="current-password" class="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" @input="addPassword = ($event.target as HTMLInputElement).value">
      <p v-if="addErrors.password" class="text-sm text-status-rejected">{{ addErrors.password }}</p>
      <template v-if="twoFactorEnabled">
        <label class="flex items-center gap-2">
          <input data-testid="account-passkey-recovery-toggle" type="checkbox" :checked="addRecoveryMode" @change="addRecoveryMode = ($event.target as HTMLInputElement).checked; addFactor = ''">
          {{ addRecoveryMode ? t('auth.account.passkeys.useCode') : t('auth.account.passkeys.useRecovery') }}
        </label>
        <label for="account-passkey-factor">{{ addRecoveryMode ? t('auth.account.passkeys.recoveryCode') : t('auth.account.passkeys.code') }}</label>
        <input id="account-passkey-factor" :value="addFactor" :inputmode="addRecoveryMode ? undefined : 'numeric'" :autocomplete="addRecoveryMode ? 'off' : 'one-time-code'" class="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" @input="addFactor = ($event.target as HTMLInputElement).value">
        <p v-if="addErrors.factor" class="text-sm text-status-rejected">{{ addErrors.factor }}</p>
      </template>
      <p v-if="twoFactorUnknown" role="alert" data-testid="account-passkey-2fa-unknown" class="text-sm text-status-rejected">
        {{ t('auth.account.passkeys.twoFactorUnknown') }}
        <Button type="button" data-testid="account-passkey-2fa-retry" @click="readTwoFactorStatus">{{ t('common.retry') }}</Button>
      </p>
      <p v-if="addError" role="alert" data-testid="account-passkey-add-error" class="text-sm text-status-rejected">{{ addError }}</p>
      <div class="flex flex-wrap gap-2">
        <Button type="submit" data-testid="account-passkey-add-submit" :disabled="busy || twoFactorLoading || twoFactorUnknown">{{ t('auth.account.passkeys.add') }}</Button>
        <Button type="button" data-testid="account-passkey-add-cancel" :disabled="addPhase === 'saving'" @click="closeAddForm">{{ t('common.cancel') }}</Button>
      </div>
    </form>
    <div v-if="loadFailed" role="alert" class="space-y-2 text-sm text-status-rejected">
      <p>{{ t('auth.account.passkeys.loadFailed') }}</p>
      <Button type="button" @click="loadPasskeys">{{ t('common.retry') }}</Button>
    </div>
    <p v-else-if="loading" class="text-sm text-muted-foreground">{{ t('auth.account.passkeys.loading') }}</p>
    <template v-else>
      <p v-if="passkeys.length === 0" data-testid="account-passkeys-empty" class="text-sm text-muted-foreground">{{ t('auth.account.passkeys.empty') }}</p>
      <ul v-else class="space-y-3">
        <li v-for="passkey in passkeys" :key="passkey.id" data-testid="account-passkey-row" class="space-y-4 rounded-md border border-border p-4">
          <div class="flex flex-wrap items-start justify-between gap-4">
            <div class="min-w-0 space-y-1">
              <p class="break-words font-medium">{{ passkey.name }}</p>
              <p class="text-sm text-muted-foreground">{{ lastUsedLabel(passkey) }}</p>
              <p class="text-sm text-muted-foreground">{{ t('auth.account.passkeys.created', { time: dateTime(passkey.createdAt) }) }}</p>
            </div>
            <Button type="button" data-testid="account-passkey-remove" :disabled="busy" @click="openRemoveForm(passkey.id)">{{ t('auth.account.passkeys.remove') }}</Button>
          </div>
          <form v-if="removing === passkey.id" data-testid="account-passkey-remove-form" class="space-y-4 border-t border-border pt-4" @submit.prevent="submitRemove">
            <p class="font-medium">{{ t('auth.account.passkeys.removeTitle') }}</p>
            <label for="account-passkey-remove-password">{{ t('auth.account.passkeys.password') }}</label>
            <input id="account-passkey-remove-password" :value="removePassword" type="password" autocomplete="current-password" class="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" @input="removePassword = ($event.target as HTMLInputElement).value">
            <p v-if="removeErrors.password" class="text-sm text-status-rejected">{{ removeErrors.password }}</p>
            <template v-if="twoFactorEnabled">
              <label class="flex items-center gap-2">
                <input data-testid="account-passkey-remove-recovery-toggle" type="checkbox" :checked="removeRecoveryMode" @change="removeRecoveryMode = ($event.target as HTMLInputElement).checked; removeFactor = ''">
                {{ removeRecoveryMode ? t('auth.account.passkeys.useCode') : t('auth.account.passkeys.useRecovery') }}
              </label>
              <label for="account-passkey-remove-factor">{{ removeRecoveryMode ? t('auth.account.passkeys.recoveryCode') : t('auth.account.passkeys.code') }}</label>
              <input id="account-passkey-remove-factor" :value="removeFactor" :inputmode="removeRecoveryMode ? undefined : 'numeric'" :autocomplete="removeRecoveryMode ? 'off' : 'one-time-code'" class="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" @input="removeFactor = ($event.target as HTMLInputElement).value">
              <p v-if="removeErrors.factor" class="text-sm text-status-rejected">{{ removeErrors.factor }}</p>
            </template>
            <p v-if="twoFactorUnknown" role="alert" data-testid="account-passkey-2fa-unknown" class="text-sm text-status-rejected">
              {{ t('auth.account.passkeys.twoFactorUnknown') }}
              <Button type="button" data-testid="account-passkey-2fa-retry" @click="readTwoFactorStatus">{{ t('common.retry') }}</Button>
            </p>
            <p v-if="removeError" role="alert" data-testid="account-passkey-remove-error" class="text-sm text-status-rejected">{{ removeError }}</p>
            <div class="flex flex-wrap gap-2">
              <Button type="submit" data-testid="account-passkey-remove-submit" :disabled="removeSubmitting || busy || twoFactorLoading || twoFactorUnknown">{{ t('auth.account.passkeys.remove') }}</Button>
              <Button type="button" data-testid="account-passkey-remove-cancel" :disabled="removeBusy" @click="closeRemoveForm">{{ t('common.cancel') }}</Button>
            </div>
          </form>
        </li>
      </ul>
    </template>
  </section>
</template>
