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
        <div><dt class="text-muted-foreground">{{ t('vcs.legacy.syncMode') }}</dt><dd>{{ t('vcs.legacy.modes.' + connection.syncMode) }}</dd></div>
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
