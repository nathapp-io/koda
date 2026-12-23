<script setup lang="ts">
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { useForm } from 'vee-validate'
import * as z from 'zod'
import { ApiError, extractApiError, extractErrorStatus } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'

definePageMeta({ layout: 'auth' })

interface InvitePreview {
  projectName: string
  projectSlug: string
  email: string
  roleKey?: string | null
  /** Permissions P1 US-014: the project role's label, as the API resolved it — the only role copy. */
  roleName?: string | null
  inviterName?: string | null
  expiresAt?: string
}

const route = useRoute()
const token = route.params.token as string
const { $api } = useApi()
const { isAuthenticated, acceptInvite } = useAuth()
const { t } = useI18n()
const toast = useAppToast()
useHead({ title: () => `${t('invite.title')} · Koda` })

const preview = ref<InvitePreview | null>(null)
const loading = ref(true)
const invalid = ref(false)
const accountExists = ref(false)
const loadFailed = ref(false)

const errorCode = (err: unknown): number | undefined => err instanceof ApiError ? err.code : extractErrorStatus(err)

async function loadPreview(): Promise<void> {
  loading.value = true
  invalid.value = false
  loadFailed.value = false
  preview.value = null
  try {
    preview.value = await $api.get<InvitePreview>(apiPath`/invites/${token}`)
  } catch (err: unknown) {
    if ([404, 410].includes(errorCode(err) ?? 0)) invalid.value = true
    else loadFailed.value = true
  } finally {
    loading.value = false
  }
}
onMounted(loadPreview)

const formSchema = toTypedSchema(z.object({
  name: z.string().min(1, t('invite.validation.nameRequired') || 'Name is required'),
  password: z.string().min(8, t('invite.validation.passwordMin') || 'Password must be at least 8 characters'),
}))

const { handleSubmit, defineField, errors } = useForm({
  validationSchema: formSchema,
  // Without explicit empty initial values the fields start as undefined, and zod reports its own
  // "Required" invalid_type error instead of the nameRequired / passwordMin copy (US-007, 37-01).
  initialValues: { name: '', password: '' },
})
const [name] = defineField('name')
const [password] = defineField('password')

const onSubmit = handleSubmit(async (values) => {
  if (loading.value || !preview.value || invalid.value || loadFailed.value) return
  accountExists.value = false
  try {
    const destination = `/${preview.value.projectSlug ?? ''}`
    await acceptInvite(token, { name: values.name, password: values.password }, destination)
    await navigateTo(destination)
  } catch (err: unknown) {
    if (errorCode(err) === 409) accountExists.value = true
    else if ([404, 410].includes(errorCode(err) ?? 0)) { invalid.value = true; preview.value = null }
    else toast.error(extractApiError(err))
  }
})
</script>

<template>
  <div class="w-full max-w-md space-y-6">
    <LoadingState v-if="loading" />

    <div v-else-if="invalid" data-testid="invite-invalid" class="rounded-md border border-border p-6 text-center">
      <h2 class="text-xl font-semibold">{{ t('invite.title') }}</h2>
      <p class="mt-2 text-sm text-muted-foreground">{{ t('invite.invalid') }}</p>
    </div>

    <div v-else-if="loadFailed" data-testid="invite-load-error" class="space-y-4 text-center">
      <p role="alert" class="text-sm text-muted-foreground">{{ t('invite.loadFailed') }}</p>
      <Button variant="outline" data-testid="invite-retry" @click="loadPreview">{{ t('common.retry') }}</Button>
    </div>

    <div v-else-if="isAuthenticated" data-testid="invite-signed-in" class="rounded-md border border-border p-6 text-center space-y-2">
      <h2 class="text-xl font-semibold">{{ t('invite.title') }}</h2>
      <p class="text-sm text-muted-foreground">{{ t('invite.signedIn') }}</p>
      <NuxtLink v-if="preview" :to="`/${preview.projectSlug}`" class="font-medium text-link hover:underline">
        {{ preview.projectName }}
      </NuxtLink>
    </div>

    <template v-else-if="preview">
      <div class="text-center">
        <h2 class="text-[28px] font-medium tracking-tight">{{ t('invite.title') }}</h2>
        <p v-if="preview" class="mt-2 text-sm text-muted-foreground">
          {{ t('invite.subtitle', { projectName: preview.projectName }) }}
        </p>
        <!-- Permissions P1 US-014: the invite grants a project role, so the visitor sees which. -->
        <p v-if="preview && preview.roleName" data-testid="invite-role-name" class="mt-1 text-sm text-muted-foreground">
          {{ t('invite.role', { roleName: preview.roleName }) }}
        </p>
      </div>

      <form data-testid="invite-accept-form" class="space-y-4" @submit.prevent="onSubmit">
        <div class="space-y-1">
          <Label for="name">{{ t('invite.name') }}</Label>
          <Input
            id="name"
            v-model="name"
            type="text"
            :placeholder="t('invite.namePlaceholder')"
            :aria-invalid="errors.name ? 'true' : undefined"
            :aria-describedby="errors.name ? 'name-error' : undefined"
          />
          <p v-if="errors.name" id="name-error" data-testid="invite-name-error" class="text-sm text-status-rejected">{{ errors.name }}</p>
        </div>
        <div class="space-y-1">
          <Label for="password">{{ t('invite.password') }}</Label>
          <Input
            id="password"
            v-model="password"
            type="password"
            :placeholder="t('invite.passwordPlaceholder')"
            :aria-invalid="errors.password ? 'true' : undefined"
            :aria-describedby="errors.password ? 'password-error' : undefined"
          />
          <p v-if="errors.password" id="password-error" data-testid="invite-password-error" class="text-sm text-status-rejected">{{ errors.password }}</p>
        </div>

        <p v-if="accountExists" data-testid="invite-account-exists" class="text-sm text-status-rejected">
          {{ t('invite.accountExists') }}
        </p>

        <Button type="submit" class="w-full">{{ t('invite.accept') }}</Button>
      </form>
    </template>
  </div>
</template>
