<template>
  <div class="space-y-6">
    <div class="text-center">
      <h2 class="text-[28px] font-medium tracking-tight">{{ heading }}</h2>
      <p class="mt-2 text-sm text-muted-foreground">
        {{ subtitle }}
      </p>
    </div>

    <!--
      account-passkeys US-013: the reset notice, plus the sentence that says a reset password does not
      take the account's passkeys away. That second sentence is only for /login?reset=1&passkeys=1.
    -->
    <div v-if="route.query.reset === '1'" role="status" class="space-y-1 text-sm text-muted-foreground">
      <p>{{ t('auth.reset.loginNotice') }}</p>
      <p v-if="route.query.passkeys === '1'" data-testid="login-passkeys-reset-notice">{{ t('auth.passkeys.resetNotice') }}</p>
    </div>

    <!--
      Reserved line shared by both steps: a wrong password, an expired challenge or a refused code is
      announced here, and it is empty (but keeps its height) otherwise so the card does not jump.
    -->
    <p role="alert" class="min-h-[1.25rem] text-sm text-status-rejected" data-testid="login-error">{{ loginError }}</p>

    <form v-if="step === 'password'" class="space-y-4" @submit.prevent="onSubmit">
      <FormField name="email" v-slot="{ componentField, errorMessage }">
        <!-- min-h keeps the field's height with or without its message, so the card does not jump. -->
        <FormItem class="min-h-[5.75rem]">
          <FormLabel for="login-email">{{ t('auth.login.email') }}</FormLabel>
          <FormControl>
            <Input
              id="login-email"
              type="email"
              autocomplete="username webauthn"
              :placeholder="t('auth.login.emailPlaceholder')"
              v-bind="componentField"
              :aria-invalid="errorMessage ? 'true' : undefined"
              :aria-describedby="errorMessage ? 'login-email-error' : undefined"
              @update:model-value="loginError = ''"
            />
          </FormControl>
          <FormMessage id="login-email-error" />
        </FormItem>
      </FormField>

      <FormField name="password" v-slot="{ componentField, errorMessage }">
        <FormItem class="min-h-[5.75rem]">
          <FormLabel for="login-password">{{ t('auth.login.password') }}</FormLabel>
          <FormControl>
            <Input
              id="login-password"
              type="password"
              autocomplete="current-password"
              :placeholder="t('auth.login.passwordPlaceholder')"
              v-bind="componentField"
              :aria-invalid="errorMessage ? 'true' : undefined"
              :aria-describedby="errorMessage ? 'login-password-error' : undefined"
              @update:model-value="loginError = ''"
            />
          </FormControl>
          <FormMessage id="login-password-error" />
        </FormItem>
      </FormField>

      <Button type="submit" class="w-full">
        {{ t('auth.login.signIn') }}
      </Button>
    </form>

    <PasskeySignIn
      v-if="step === 'password'"
      :password-pending="passwordPending || (!passkeyPending && sessionBusy)"
      @pending="passkeyPending = $event"
      @signed-in="onSignedIn"
      @error="showError"
    />

    <!--
      account-2fa US-011: the code step. The password was right but no session exists yet, so this form
      is the only thing that can finish the sign-in; US-013 adds the enrollment step it can demand.
    -->
    <form v-else-if="step === 'code'" class="space-y-4" data-testid="login-2fa-form" @submit.prevent="onSubmit">
      <FormField name="code" v-slot="{ componentField, errorMessage }">
        <FormItem class="min-h-[5.75rem]">
          <FormLabel :for="recoveryMode ? 'login-2fa-recovery' : 'login-2fa-code'">
            {{ recoveryMode ? t('auth.twoFactor.recoveryCode') : t('auth.twoFactor.code') }}
          </FormLabel>
          <FormControl>
            <Input
              v-if="recoveryMode"
              id="login-2fa-recovery"
              type="text"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck="false"
              :placeholder="t('auth.twoFactor.recoveryPlaceholder')"
              v-bind="componentField"
              :aria-invalid="errorMessage ? 'true' : undefined"
              :aria-describedby="errorMessage ? 'login-code-error' : undefined"
              @update:model-value="loginError = ''"
            />
            <Input
              v-else
              id="login-2fa-code"
              type="text"
              inputmode="numeric"
              autocomplete="one-time-code"
              :placeholder="t('auth.twoFactor.codePlaceholder')"
              v-bind="componentField"
              :aria-invalid="errorMessage ? 'true' : undefined"
              :aria-describedby="errorMessage ? 'login-code-error' : undefined"
              @update:model-value="loginError = ''"
            />
          </FormControl>
          <FormMessage id="login-code-error" />
        </FormItem>
      </FormField>

      <Button type="submit" class="w-full">
        {{ t('auth.twoFactor.submit') }}
      </Button>

      <div class="flex items-center justify-between text-sm">
        <button type="button" class="text-link hover:underline" data-testid="login-2fa-recovery-toggle" @click="toggleRecovery">
          {{ recoveryMode ? t('auth.twoFactor.useCode') : t('auth.twoFactor.useRecovery') }}
        </button>
        <button type="button" class="text-link hover:underline" data-testid="login-2fa-back" @click="backToPassword">
          {{ t('auth.twoFactor.back') }}
        </button>
      </div>
    </form>

    <section v-else-if="step === 'enroll'" data-testid="login-2fa-enroll" class="space-y-4">
      <p class="text-sm text-muted-foreground">{{ t('auth.twoFactor.enrollRequired') }}</p>
      <p v-if="enrollmentLoading" role="status">{{ t('auth.twoFactor.loadingSetup') }}</p>
      <!--
        A failed setup cannot be retried from the panel: there is no secret or QR code to show. The step
        keeps the challenge and offers both ways forward — ask for the setup again (a transient failure
        is worth one more call, and the challenge still has attempts left), or go back to the password
        form. The message itself is in `login-error`, which every step shares.
      -->
      <div v-else-if="enrollmentFailed" class="space-y-3" data-testid="login-2fa-enroll-failed">
        <p class="text-sm text-muted-foreground">{{ t('auth.twoFactor.setupFailed') }}</p>
        <div class="flex items-center justify-between text-sm">
          <Button type="button" data-testid="login-2fa-enroll-retry" @click="loadEnrollmentSetup">
            {{ t('common.retry') }}
          </Button>
          <button type="button" class="text-link hover:underline" data-testid="login-2fa-enroll-back" @click="backToPassword">
            {{ t('auth.twoFactor.back') }}
          </button>
        </div>
      </div>
      <RecoveryCodesPanel v-else-if="recoveryCodes" :codes="recoveryCodes" @done="continueAfterEnrollment" />
      <TwoFactorSetupPanel v-else-if="enrollmentSetup" :setup="enrollmentSetup" @submit-code="completeEnrollment" />
    </section>

    <p v-if="step === 'password'" class="text-center text-sm"><NuxtLink to="/forgot-password" class="text-link hover:underline">{{ t('auth.forgot.link') }}</NuxtLink></p>

    <p v-if="registrationOpen" class="text-center text-sm text-muted-foreground">
      {{ t('auth.login.noAccount') }}
      <NuxtLink to="/register" class="font-medium text-link hover:underline">
        {{ t('auth.login.createOne') }}
      </NuxtLink>
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useForm } from 'vee-validate'
import type { TypedSchema } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import * as z from 'zod'
import { extractApiError, extractErrorStatus } from '~/composables/useApi'
import { safeRedirectPath } from '~/lib/safe-redirect'

definePageMeta({ layout: 'auth' })

const { t } = useI18n()

// axe document-title: authed pages get their <title> from the default
// layout's ApprovalBadge titleTemplate; the auth layout renders none.
useHead({ title: () => `${t('auth.login.signIn')} · Koda` })

const passwordSchema = toTypedSchema(
  z.object({
    email: z.string().min(1, t('auth.validation.emailRequired')).email(t('auth.validation.emailInvalid')),
    // The sign-in form only asks for the password; the length rule applies when a password is set.
    password: z.string().min(1, t('auth.validation.passwordRequired')),
  })
)

/**
 * The code step's rule: six digits from the authenticator app, or a printed recovery code
 * (`ABCDE-FGHIJ`; the API strips case, spaces and dashes, so any spelling of one is accepted here).
 */
function codeRule(recovery: boolean): z.ZodString {
  return recovery
    ? z.string().trim().regex(/^[A-Za-z2-7]{5}[-\s]?[A-Za-z2-7]{5}$/, t('auth.twoFactor.recoveryInvalid'))
    : z.string().trim().regex(/^\d{6}$/, t('auth.twoFactor.codeInvalid'))
}

/** The password step's fields, or the code step's single proof field. */
interface LoginFormValues {
  email: string
  password: string
  code: string
}

/** The step a password answer selects: the code form, or (US-013) the enrollment form. */
type LoginStep = 'password' | 'code' | 'enroll'

// Declared before `validationSchema`: `useForm` reads the schema while it is set up, so the refs it
// follows must exist by then.
const step = ref<LoginStep>('password')
const recoveryMode = ref(false)
const challengeToken = ref('')
const enrollmentSetup = ref<{ secret: string; otpauthUrl: string; qrCodeDataUrl: string } | null>(null)
const enrollmentLoading = ref(false)
/** The setup call failed and there is nothing to render: the step offers Retry and Back instead. */
const enrollmentFailed = ref(false)
const recoveryCodes = ref<string[] | null>(null)

/**
 * account-2fa US-011: one form context for both steps, whose rules follow the step.
 *
 * A page cannot hold two `useForm()` instances: both provide vee-validate's form context, so the
 * second would take over the first step's `FormField`s. One context whose schema follows the step
 * keeps the password rules pinned to the password form and the code rules to the code form — and the
 * code schema is only built when that step is first shown.
 */
const validationSchema = computed<TypedSchema>(() =>
  step.value === 'password'
    ? passwordSchema
    : toTypedSchema(z.object({ code: codeRule(recoveryMode.value) }))
)

const { handleSubmit, setFieldValue } = useForm({
  validationSchema,
  initialValues: { email: '', password: '', code: '' },
})

const auth = useAuth()
const route = useRoute()
const toast = useAppToast()
const loginError = ref('')

const heading = computed(() => (step.value === 'password' ? t('auth.login.title') : t('auth.twoFactor.title')))
const subtitle = computed(() => (step.value === 'password' ? t('auth.login.subtitle') : t('auth.twoFactor.subtitle')))

const { open: registrationOpen, load: loadRegistrationStatus } = useRegistrationStatus()
onMounted(loadRegistrationStatus)

/** Suspend both forms during a password submit and through successful navigation. */
const passwordPending = ref(false)
/** True while a passkey sign-in is outstanding (the password form waits for it). */
const passkeyPending = ref(false)

// Stay suspended while any successful issuer (including register/invite) navigates away.
const sessionBusy = computed(() => !!auth.sessionIssuing?.value || !!auth.isAuthenticated?.value)
let disposed = false

// Follow only a login whose original page has left. Its answer may already have
// arrived between the route middleware's auth check and this page mounting.
const previous = auth.loginAttempt?.value
if (previous) {
  const finish = () => {
    if (!previous.released) return
    previous.released = false
    if (previous.status === 'completed' && auth.isAuthenticated.value) onSignedIn()
    else if (previous.status === 'refused' && previous.operation === 'passkey') showError(t('auth.passkeys.failed'))
  }
  if (previous.status === 'pending') watch(() => previous.status, finish, { once: true })
  else onMounted(finish)
}

onBeforeUnmount(() => {
  disposed = true
  const attempt = auth.loginAttempt?.value
  if (attempt && attempt !== previous && attempt.status === 'pending') attempt.released = true
})

function onSignedIn(): void {
  if (disposed) return
  passwordPending.value = true
  toast.success(t('toast.loggedIn'))
  navigateTo(safeRedirectPath(route.query.redirect))
}

const onSubmit = handleSubmit(async (values: LoginFormValues) => {
  if (step.value === 'password') {
    if (passwordPending.value || passkeyPending.value || sessionBusy.value) return
    passwordPending.value = true
    // Let the child cancel its browser prompt before starting the password request.
    await nextTick()
    await signIn(values)
  } else await verifyStep(values)
}, async () => {
  await nextTick()
  globalThis.document?.querySelector<HTMLInputElement>('input[id^="login-"][aria-invalid="true"]')?.focus()
})

/** The password step: a session starts, or the API hands back a challenge this page must finish. */
async function signIn(values: LoginFormValues): Promise<void> {
  loginError.value = ''
  try {
    const outcome = await auth.login({ email: values.email, password: values.password })
    if (outcome.status === 'twoFactor') {
      startChallenge(outcome.challengeToken, outcome.enrollmentRequired)
      passwordPending.value = false
      return
    }
    onSignedIn()
  } catch (err: unknown) {
    passwordPending.value = false
    showError(extractApiError(err))
  }
}

/**
 * The code step. Nothing is hydrated and no cookie exists until this succeeds, so a refusal keeps the
 * page on a step it can still finish: an expired challenge (401) cannot be retried, so the password
 * form comes back with `challengeExpired`; a wrong code (403) leaves the code form in place.
 */
async function verifyStep(values: LoginFormValues): Promise<void> {
  loginError.value = ''
  try {
    await auth.verifyTwoFactor(
      challengeToken.value,
      recoveryMode.value ? { recoveryCode: values.code } : { code: values.code },
    )
    onSignedIn()
  } catch (err: unknown) {
    if (extractErrorStatus(err) === 401) {
      backToPassword()
      showError(t('auth.twoFactor.challengeExpired'))
      return
    }
    showError(extractApiError(err))
  }
}

/** Show the step a password answer selected. US-013 renders the enrollment form for `enroll`. */
function startChallenge(token: string, enrollmentRequired: boolean): void {
  challengeToken.value = token
  recoveryMode.value = false
  enrollmentSetup.value = null
  enrollmentFailed.value = false
  recoveryCodes.value = null
  step.value = enrollmentRequired ? 'enroll' : 'code'
  if (enrollmentRequired) void loadEnrollmentSetup()
}

async function loadEnrollmentSetup(): Promise<void> {
  enrollmentLoading.value = true
  enrollmentFailed.value = false
  // The shared alert belongs to the attempt that is about to run, not to the one before it: a retry that
  // succeeds would otherwise leave the previous failure announced over the panel it now shows (branch fix B6).
  loginError.value = ''
  try {
    enrollmentSetup.value = await auth.startEnrollment(challengeToken.value)
  } catch (err: unknown) {
    // An expired or spent challenge cannot be retried, so the password form is the only way forward.
    if (extractErrorStatus(err) === 401) {
      backToPassword()
      showError(t('auth.twoFactor.challengeExpired'))
      return
    }
    // Anything else leaves the challenge usable: the step shows Retry and Back instead of a blank
    // enrollment panel nobody could complete (branch fix B6). The message falls back to the step's own
    // copy when the answer carried none (an unwrapped payload that was not a setup).
    enrollmentFailed.value = true
    showError(extractApiError(err) || t('auth.twoFactor.setupFailed'))
  } finally {
    enrollmentLoading.value = false
  }
}

async function completeEnrollment(code: string): Promise<void> {
  loginError.value = ''
  try {
    recoveryCodes.value = await auth.enrollTwoFactor(challengeToken.value, code)
  } catch (err: unknown) {
    if (extractErrorStatus(err) === 401) {
      backToPassword()
      showError(t('auth.twoFactor.challengeExpired'))
      return
    }
    showError(extractApiError(err))
  }
}

function continueAfterEnrollment(): void {
  toast.success(t('toast.loggedIn'))
  navigateTo(safeRedirectPath(route.query.redirect))
}

/** Drop the challenge and ask for the password again; the challenge is single-use, so it is gone. */
function backToPassword(): void {
  step.value = 'password'
  enrollmentSetup.value = null
  enrollmentLoading.value = false
  enrollmentFailed.value = false
  recoveryCodes.value = null
  challengeToken.value = ''
  recoveryMode.value = false
  loginError.value = ''
}

function toggleRecovery(): void {
  recoveryMode.value = !recoveryMode.value
  // One field holds whichever proof the step asks for, so switching kinds starts it empty: a code
  // typed a moment ago can never be a recovery code.
  setFieldValue('code', '')
  loginError.value = ''
}

function showError(message: string): void {
  loginError.value = message
  toast.error(message)
}
</script>
