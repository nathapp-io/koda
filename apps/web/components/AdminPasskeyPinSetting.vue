<script setup lang="ts">
import { extractApiError } from '~/composables/useApi'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'
import { pendingApproval } from '~/lib/approval-requests'

/**
 * The instance-wide PIN rule for passkey sign-in, on Admin -> Security. Like the two-factor switch above
 * it, the switch shows the server's value: a refused or queued change puts it back. Only turning the rule
 * off is confirmed, because that is the change that weakens sign-in.
 */
interface PasskeySetting { requirePasskeyVerification: boolean }

const PATH = '/admin/security/passkeys'

const { t } = useI18n()
const { confirm } = useConfirm()
const toast = useAppToast()
const { $api } = useApi()
const { permissions } = useGlobalPermissions()

const canUpdate = computed(() => permissions.value.has('instance.security.update'))
const required = ref(true)
const loading = ref(true)
const busy = ref(false)
const loadError = ref('')
const notice = ref('')

async function load(): Promise<void> {
  loading.value = true
  loadError.value = ''
  try {
    required.value = (await $api.get<PasskeySetting>(PATH)).requirePasskeyVerification !== false
  } catch (err: unknown) {
    loadError.value = extractApiError(err)
  } finally {
    loading.value = false
  }
}

async function change(next: boolean): Promise<void> {
  if (!canUpdate.value || busy.value) return
  const previous = required.value
  busy.value = true
  notice.value = ''
  try {
    if (!next && !(await confirm({
      title: t('admin.security.passkeyPin.confirmTitle'),
      body: t('admin.security.passkeyPin.confirmOff'),
      confirmLabel: t('admin.security.passkeyPin.confirmLabel'),
      destructive: true,
    }))) return
    required.value = next
    const data = await $api.patch<PasskeySetting | ApprovalRequestSummary>(PATH, { requirePasskeyVerification: next })
    if (pendingApproval(data, 'instance.security.update')) {
      required.value = previous
      notice.value = t('admin.security.pending')
      return
    }
    required.value = data.requirePasskeyVerification !== false
    toast.success(t('admin.security.saved'))
  } catch (err: unknown) {
    required.value = previous
    toast.error(extractApiError(err))
  } finally {
    busy.value = false
  }
}

onMounted(() => { void load() })
</script>

<template>
  <LoadingState v-if="loading" />

  <div v-else-if="loadError" class="rounded-lg border border-dashed border-border p-6" data-testid="security-passkey-pin-error">
    <p class="text-sm font-medium">{{ t('admin.security.loadFailed') }}</p>
    <p class="mt-1 text-xs text-status-rejected">{{ loadError }}</p>
    <Button class="mt-3" size="sm" variant="outline" @click="load">{{ t('common.retry') }}</Button>
  </div>

  <section v-else class="space-y-3 rounded-lg border border-border p-4">
    <div class="flex items-start gap-3">
      <Switch
        :checked="required"
        :disabled="!canUpdate || busy"
        :aria-label="t('admin.security.passkeyPin.title')"
        data-testid="security-passkey-pin"
        @update:checked="change"
      />
      <div class="space-y-1">
        <p class="text-sm font-medium">{{ t('admin.security.passkeyPin.title') }}</p>
        <p class="text-xs text-muted-foreground">{{ t('admin.security.passkeyPin.hint') }}</p>
      </div>
    </div>
    <p v-if="!canUpdate" class="text-xs text-muted-foreground">{{ t('admin.security.updateRequired') }}</p>
    <p v-if="notice" class="text-xs text-status-review" data-testid="security-passkey-pin-pending">{{ notice }}</p>
  </section>
</template>
