<script setup lang="ts">
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'

interface VcsConnection {
  provider: string
  repoOwner: string
  repoName: string
  syncMode: 'off' | 'polling' | 'webhook'
  lastSyncedAt?: string | null
}

defineProps<{ connection: VcsConnection | null }>()
const emit = defineEmits<{ (e: 'changed'): void }>()
const route = useRoute()
const slug = route.params.project as string
const { $api } = useApi()
const { t } = useI18n()
const { confirm } = useConfirm()
const toast = useAppToast()
const { permissions } = useProjectPermissions(slug)
const canDelete = computed(() => permissions.value.has('vcs.connection.delete'))

/**
 * B5: the label of a stored sync mode, keyed by a **complete** translation key.
 *
 * Joining a prefix and the mode to build the key at render time is not a literal key: the i18n gate reads
 * the prefix as a key of its own, reports it missing in both locales, and a mode without a key renders as a
 * raw dotted path on screen. This map is fixed, and a mode it does not know (an older record, a newer
 * value) falls back to the raw value instead of a missing key.
 */
function syncModeLabel(mode: VcsConnection['syncMode'] | string): string {
  switch (mode) {
    case 'off': return t('vcs.legacy.modes.off')
    case 'polling': return t('vcs.legacy.modes.polling')
    case 'webhook': return t('vcs.legacy.modes.webhook')
    default: return String(mode)
  }
}

async function disconnect() {
  if (!(await confirm({
    title: t('vcs.legacy.deleteConfirm'),
    body: t('vcs.legacy.deleteConfirmBody'),
    confirmLabel: t('vcs.legacy.delete'),
    destructive: true,
  }))) return
  try {
    const result = await $api.delete(apiPath`/projects/${slug}/vcs`)
    if (pendingApproval(result, 'vcs.connection.delete')) return
    emit('changed')
  } catch {
    toast.error(t('vcs.legacy.deleteFailed'))
  }
}
</script>

<template>
  <div class="space-y-4">
    <template v-if="connection">
      <dl class="grid gap-3 text-sm sm:grid-cols-2">
        <div><dt class="text-muted-foreground">{{ t('vcs.legacy.provider') }}</dt><dd>{{ connection.provider }}</dd></div>
        <div><dt class="text-muted-foreground">{{ t('vcs.legacy.repository') }}</dt><dd>{{ connection.repoOwner }}/{{ connection.repoName }}</dd></div>
        <div><dt class="text-muted-foreground">{{ t('vcs.legacy.syncMode') }}</dt><dd>{{ syncModeLabel(connection.syncMode) }}</dd></div>
        <div><dt class="text-muted-foreground">{{ t('vcs.legacy.lastSync') }}</dt><dd>{{ connection.lastSyncedAt || t('vcs.legacy.never') }}</dd></div>
      </dl>
      <p class="text-sm text-muted-foreground">{{ t('vcs.legacy.moved') }} <NuxtLink :to="'/' + slug + '/repos'" class="text-link hover:underline">{{ t('vcs.legacy.repositories') }}</NuxtLink></p>
      <Button v-if="canDelete" type="button" variant="destructive" @click="disconnect">{{ t('vcs.legacy.delete') }}</Button>
    </template>
    <template v-else>
      <p class="text-sm text-muted-foreground">{{ t('vcs.legacy.none') }}</p>
      <NuxtLink :to="'/' + slug + '/repos'" class="text-link hover:underline">{{ t('vcs.legacy.repositories') }}</NuxtLink>
    </template>
  </div>
</template>
