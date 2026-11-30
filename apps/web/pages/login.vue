<template>
  <div class="space-y-6">
    <div class="text-center">
      <h2 class="text-[28px] font-medium tracking-tight">{{ t('auth.login.title') }}</h2>
      <p class="mt-2 text-sm text-muted-foreground">
        {{ t('auth.login.subtitle') }}
      </p>
    </div>

    <p v-if="route.query.reset === '1'" role="status" class="text-sm text-muted-foreground">{{ t('auth.reset.loginNotice') }}</p>

    <form class="space-y-4" @submit.prevent="onSubmit">
      <FormField name="email" v-slot="{ componentField }">
        <!-- min-h keeps the field's height with or without its message, so the card does not jump. -->
        <FormItem class="min-h-[5.75rem]">
          <FormLabel for="login-email">{{ t('auth.login.email') }}</FormLabel>
          <FormControl>
            <Input
              id="login-email"
              type="email"
              autocomplete="username"
              :placeholder="t('auth.login.emailPlaceholder')"
              v-bind="componentField"
              @update:model-value="loginError = ''"
            />
          </FormControl>
          <FormMessage />
        </FormItem>
      </FormField>

      <FormField name="password" v-slot="{ componentField }">
        <FormItem class="min-h-[5.75rem]">
          <FormLabel for="login-password">{{ t('auth.login.password') }}</FormLabel>
          <FormControl>
            <Input
              id="login-password"
              type="password"
              autocomplete="current-password"
              :placeholder="t('auth.login.passwordPlaceholder')"
              v-bind="componentField"
              @update:model-value="loginError = ''"
            />
          </FormControl>
          <FormMessage />
        </FormItem>
      </FormField>

      <!-- Reserved line: a wrong password is announced here; it is empty (and takes no visible text) otherwise. -->
      <p role="alert" class="min-h-[1.25rem] text-sm text-status-rejected" data-testid="login-error">{{ loginError }}</p>

      <Button type="submit" class="w-full">
        {{ t('auth.login.signIn') }}
      </Button>
    </form>

    <p class="text-center text-sm"><NuxtLink to="/forgot-password" class="text-link hover:underline">{{ t('auth.forgot.link') }}</NuxtLink></p>

    <p v-if="registrationOpen" class="text-center text-sm text-muted-foreground">
      {{ t('auth.login.noAccount') }}
      <NuxtLink to="/register" class="font-medium text-link hover:underline">
        {{ t('auth.login.createOne') }}
      </NuxtLink>
    </p>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '@vee-validate/zod'
import * as z from 'zod'
import { extractApiError } from '~/composables/useApi'
import { safeRedirectPath } from '~/lib/safe-redirect'

definePageMeta({ layout: 'auth' })

const { t } = useI18n()

// axe document-title: authed pages get their <title> from the default
// layout's ApprovalBadge titleTemplate; the auth layout renders none.
useHead({ title: () => `${t('auth.login.signIn')} · Koda` })

const formSchema = toTypedSchema(
  z.object({
    email: z.string().min(1, t('auth.validation.emailRequired')).email(t('auth.validation.emailInvalid')),
    // The sign-in form only asks for the password; the length rule applies when a password is set.
    password: z.string().min(1, t('auth.validation.passwordRequired')),
  })
)

const { handleSubmit } = useForm({
  validationSchema: formSchema,
  initialValues: { email: '', password: '' },
})

const auth = useAuth()
const route = useRoute()
const toast = useAppToast()
const loginError = ref('')

const { open: registrationOpen, load: loadRegistrationStatus } = useRegistrationStatus()
onMounted(loadRegistrationStatus)

const onSubmit = handleSubmit(async (values) => {
  loginError.value = ''
  try {
    await auth.login(values)
    toast.success(t('toast.loggedIn'))
    navigateTo(safeRedirectPath(route.query.redirect))
  } catch (err: unknown) {
    loginError.value = extractApiError(err)
    toast.error(loginError.value)
  }
})
</script>
