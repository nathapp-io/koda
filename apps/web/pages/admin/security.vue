<script setup lang="ts">
import { Lock } from 'lucide-vue-next'
import { extractApiError } from '~/composables/useApi'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'
import { pendingApproval } from '~/lib/approval-requests'

definePageMeta({ layout: 'default' })

const { t } = useI18n()
const { confirm } = useConfirm()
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
const confirming = ref(false)
const loadError = ref('')
const notice = ref('')

interface McpPrivateHostsResponse { hosts: string[] }
const mcpHosts = ref<string[]>([])
const newMcpHost = ref('')
const mcpHostsLoading = ref(true)
const mcpHostsError = ref('')
const mcpHostsSaving = ref(false)
const mcpHostsNotice = ref('')

/** `GET /admin/security`. A failed read is its own inline state: the page must not offer a switch it could not read. */
async function loadMcpHosts(): Promise<void> {
  mcpHostsLoading.value = true
  mcpHostsError.value = ''
  try {
    const result = await $api.get<McpPrivateHostsResponse>('/admin/security/mcp-hosts')
    mcpHosts.value = Array.isArray(result.hosts) ? [...result.hosts] : []
  }
  catch (err: unknown) {
    mcpHostsError.value = extractApiError(err)
  }
  finally {
    mcpHostsLoading.value = false
  }
}

function addMcpHost(): void {
  if (!canUpdate.value || mcpHostsSaving.value) return
  const host = newMcpHost.value.trim()
  if (!host || mcpHosts.value.includes(host)) return
  mcpHosts.value.push(host)
  newMcpHost.value = ''
  mcpHostsError.value = ''
  mcpHostsNotice.value = ''
}

function removeMcpHost(index: number): void {
  if (!canUpdate.value || mcpHostsSaving.value) return
  mcpHosts.value.splice(index, 1)
  mcpHostsError.value = ''
  mcpHostsNotice.value = ''
}

async function saveMcpHosts(): Promise<void> {
  if (!canUpdate.value || mcpHostsSaving.value) return
  mcpHostsSaving.value = true
  mcpHostsError.value = ''
  mcpHostsNotice.value = ''
  try {
    const result = await $api.patch<McpPrivateHostsResponse | ApprovalRequestSummary>('/admin/security/mcp-hosts', {
      hosts: [...mcpHosts.value],
    })
    if (pendingApproval(result, 'instance.security.update')) {
      mcpHostsNotice.value = t('admin.security.mcpHosts.pending')
      return
    }
    mcpHosts.value = Array.isArray(result.hosts) ? [...result.hosts] : [...mcpHosts.value]
    toast.success(t('admin.security.mcpHosts.saved'))
  }
  catch (err: unknown) {
    mcpHostsError.value = extractApiError(err)
  }
  finally {
    mcpHostsSaving.value = false
  }
}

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
 * The switch is confirmed before the write. After confirmation it moves optimistically and is restored on
 * both non-successes: a queued request has changed nothing yet, and a refusal changed nothing at all.
 */
async function change(next: boolean): Promise<void> {
  if (!canUpdate.value || saving.value || confirming.value) return
  const previous = requireTwoFactor.value
  confirming.value = true
  let approved: boolean
  try {
    approved = await confirm({
      title: t('admin.security.confirmTitle'),
      body: t('admin.security.confirmBody'),
    })
  }
  finally {
    confirming.value = false
  }
  if (!approved) return
  saving.value = true
  requireTwoFactor.value = next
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

onMounted(() => { void load(); void loadMcpHosts() })
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('admin.security.title')" :subtitle="t('admin.security.subtitle')">
      <template #icon>
        <Lock class="h-5 w-5" />
      </template>
    </PageHeader>

    <Tabs default-value="authentication" class="space-y-5">
      <TabsList :aria-label="t('admin.security.title')" class="flex h-auto w-fit max-w-full flex-wrap justify-start">
        <TabsTrigger value="authentication">{{ t('pageTabs.authentication') }}</TabsTrigger>
        <TabsTrigger value="mcp-hosts">{{ t('pageTabs.mcpHosts') }}</TabsTrigger>
      </TabsList>
      <TabsContent value="authentication" :force-mount="true" class="space-y-5">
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
              :disabled="!canUpdate || saving || confirming"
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

        <AdminPasskeyPinSetting />
      </TabsContent>
      <TabsContent value="mcp-hosts" class="space-y-5">
        <section class="space-y-3 rounded-lg border border-border p-4" data-testid="mcp-private-hosts">
          <div>
            <h2 class="text-sm font-medium">{{ t('admin.security.mcpHosts.title') }}</h2>
            <p class="text-xs text-muted-foreground">{{ t('admin.security.mcpHosts.hint') }}</p>
          </div>
          <LoadingState v-if="mcpHostsLoading" />
          <div v-else class="space-y-3">
            <p v-if="mcpHostsError" class="text-xs text-status-rejected" data-testid="mcp-host-error">{{ mcpHostsError }}</p>
            <ul v-if="mcpHosts.length" class="space-y-2">
              <li v-for="(host, index) in mcpHosts" :key="`${host}-${index}`" class="flex items-center justify-between gap-3">
                <code>{{ host }}</code>
                <Button
                  v-if="canUpdate"
                  size="sm"
                  variant="outline"
                  :data-testid="`mcp-host-remove-${index}`"
                  :disabled="mcpHostsSaving"
                  @click="removeMcpHost(index)"
                >{{ t('admin.security.mcpHosts.remove') }}</Button>
              </li>
            </ul>
            <p v-else class="text-xs text-muted-foreground">{{ t('admin.security.mcpHosts.empty') }}</p>
            <div v-if="canUpdate" class="flex flex-wrap items-center gap-2">
              <input
                :value="newMcpHost"
                :aria-label="t('admin.security.mcpHosts.inputLabel')"
                :placeholder="t('admin.security.mcpHosts.placeholder')"
                data-testid="mcp-host-input"
                :disabled="mcpHostsSaving"
                @input="newMcpHost = ($event.target as HTMLInputElement).value"
                @keydown.enter.prevent="addMcpHost"
              >
              <Button data-testid="mcp-host-add" size="sm" variant="outline" :disabled="mcpHostsSaving" @click="addMcpHost">{{ t('admin.security.mcpHosts.add') }}</Button>
              <Button data-testid="mcp-host-save" size="sm" :disabled="mcpHostsSaving" @click="saveMcpHosts">{{ t('admin.security.mcpHosts.save') }}</Button>
            </div>
            <p v-if="mcpHostsNotice" class="text-xs text-status-review" data-testid="mcp-host-pending">{{ mcpHostsNotice }}</p>
          </div>
        </section>
      </TabsContent>
    </Tabs>
  </div>
</template>
