<script setup lang="ts">
import { extractApiError } from '~/composables/useApi'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'
import { pendingApproval } from '~/lib/approval-requests'

/**
 * The instance-wide PIN rule for passkey sign-in, on Admin -> Security. Like the two-factor switch above
 * it, the switch shows the server's value and moves only when the server has saved a change. Turning the rule
 * off weakens sign-in for everyone, so it asks for a proof of identity first.
 */
interface PasskeySetting { requirePasskeyVerification: boolean }

const PATH = '/admin/security/passkeys'

const { t } = useI18n()
const toast = useAppToast()
const { $api } = useApi()
const { permissions } = useGlobalPermissions()

const canUpdate = computed(() => permissions.value.has('instance.security.update'))
const required = ref(true)
const loading = ref(true)
const busy = ref(false)
/** The proof dialog for turning the rule off is open. */
const asking = ref(false)
const proofError = ref('')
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

/** Turning the rule on is saved at once; turning it off first asks for a proof of identity. */
function change(next: boolean): void {
  if (!canUpdate.value || busy.value) return
  notice.value = ''
  proofError.value = ''
  if (next) void save(true)
  else asking.value = true
}

async function save(next: boolean, proof: Record<string, unknown> = {}): Promise<void> {
  if (busy.value) return
  busy.value = true
  proofError.value = ''
  try {
    const data = await $api.patch<PasskeySetting | ApprovalRequestSummary>(PATH, { requirePasskeyVerification: next, ...proof })
    asking.value = false
    if (pendingApproval(data, 'instance.security.update')) {
      notice.value = t('admin.security.pending')
      return
    }
    required.value = data.requirePasskeyVerification !== false
    toast.success(t('admin.security.saved'))
  } catch (err: unknown) {
    // The dialog stays open on a refused proof, so the person can try again or pick another one.
    if (asking.value) proofError.value = extractApiError(err)
    else toast.error(extractApiError(err))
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
        :disabled="!canUpdate || busy || asking"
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
    <IdentityProofDialog
      v-if="asking"
      :title="t('admin.security.passkeyPin.confirmTitle')"
      :body="t('admin.security.passkeyPin.confirmOff')"
      :confirm-label="t('admin.security.passkeyPin.confirmLabel')"
      :saving="busy"
      :error="proofError"
      @close="asking = false"
      @confirm="(proof: Record<string, unknown>) => save(false, proof)"
    />
  </section>
</template>
