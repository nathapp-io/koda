<script setup lang="ts">
import { Lock } from 'lucide-vue-next'
import { extractApiError } from '~/composables/useApi'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'
import { pendingApproval } from '~/lib/approval-requests'

definePageMeta({ layout: 'default' })

const { t } = useI18n()
const toast = useAppToast()
const { $api } = useApi()
const { permissions } = useGlobalPermissions()

/**
 * account-2fa US-015 — the instance-wide security setting.
 *
 * The switch is the setting, so it is bound to the server's value and never to a local toggle: a
 * refused write puts it back, and an approval request leaves it exactly where it was. Reading and
 * writing are separate keys, so a role that may see the page cannot enforce a second factor for
 * everyone.
 */
interface InstanceSecuritySetting {
  requireTwoFactor: boolean
}

const canUpdate = computed(() => permissions.value.has('instance.security.update'))

const requireTwoFactor = ref(false)
const loading = ref(true)
const saving = ref(false)
const loadError = ref('')
const notice = ref('')

/** `GET /admin/security`. A failed read is its own inline state: the page must not offer a switch it could not read. */
async function load(): Promise<void> {
  loading.value = true
  loadError.value = ''
  try {
    const setting = await $api.get<InstanceSecuritySetting>('/admin/security')
    requireTwoFactor.value = setting.requireTwoFactor === true
  }
  catch (err: unknown) {
    loadError.value = extractApiError(err)
  }
  finally {
    loading.value = false
  }
}

/**
 * `PATCH /admin/security`. The write is approval-gated, so the answer is either the updated setting or,
 * for HTTP 202, the `ApprovalRequestSummary` that `$api.patch` unwraps — told apart by its
 * `permissionKey` marker, because the envelope carries no status for the caller to read.
 *
 * The switch moves optimistically and is restored on both non-successes: a queued request has changed
 * nothing yet, and a refusal changed nothing at all.
 */
async function change(next: boolean): Promise<void> {
  if (!canUpdate.value || saving.value) return
  const previous = requireTwoFactor.value
  requireTwoFactor.value = next
  saving.value = true
  notice.value = ''
  try {
    const data = await $api.patch<InstanceSecuritySetting | ApprovalRequestSummary>('/admin/security', {
      requireTwoFactor: next,
    })
    if (pendingApproval(data, 'instance.security.update')) {
      requireTwoFactor.value = previous
      notice.value = t('admin.security.pending')
      return
    }
    requireTwoFactor.value = data.requireTwoFactor === true
    toast.success(t('admin.security.saved'))
  }
  catch (err: unknown) {
    requireTwoFactor.value = previous
    toast.error(extractApiError(err))
  }
  finally {
    saving.value = false
  }
}

onMounted(() => { void load() })
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('admin.security.title')" :subtitle="t('admin.security.subtitle')">
      <template #icon>
        <Lock class="h-5 w-5" />
      </template>
    </PageHeader>

    <LoadingState v-if="loading" />

    <div
      v-else-if="loadError"
      class="rounded-lg border border-dashed border-border p-6"
      data-testid="security-load-error"
    >
      <p class="text-sm font-medium">{{ t('admin.security.loadFailed') }}</p>
      <p class="mt-1 text-xs text-status-rejected">{{ loadError }}</p>
      <Button class="mt-3" size="sm" variant="outline" @click="load">{{ t('common.retry') }}</Button>
    </div>

    <section v-else class="space-y-3 rounded-lg border border-border p-4">
      <div class="flex items-start gap-3">
        <Switch
          :checked="requireTwoFactor"
          :disabled="!canUpdate || saving"
          :aria-label="t('admin.security.require')"
          data-testid="security-require-two-factor"
          @update:checked="change"
        />
        <div class="space-y-1">
          <p class="text-sm font-medium">{{ t('admin.security.require') }}</p>
          <p class="text-xs text-muted-foreground">{{ t('admin.security.requireHint') }}</p>
        </div>
      </div>

      <p v-if="!canUpdate" class="text-xs text-muted-foreground" data-testid="security-read-only">
        {{ t('admin.security.updateRequired') }}
      </p>
      <p v-if="notice" class="text-xs text-status-review" data-testid="security-pending">{{ notice }}</p>
    </section>
  </div>
</template>
