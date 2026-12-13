<script setup lang="ts">
import { computed } from 'vue'
import { Bell, Inbox, Settings } from 'lucide-vue-next'
import { useNotifications } from '~/composables/useNotifications'
import { useInboxCounts } from '~/composables/useInboxCounts'
import { inboxHref } from '~/lib/approval-requests'

const props = defineProps<{ section: 'notifications' | 'approvals'; slug?: string }>()
const { t } = useI18n()
const { unreadCount } = useNotifications()
const counts = useInboxCounts()
const { permissions } = useGlobalPermissions()
const globalAccess = computed(() => permissions.value.mayDecide())
const projects = computed(() => (counts.value?.projects ?? []).filter(project => project.slug && project.pending > 0))
const approvalTarget = computed(() => {
  if (props.slug) return inboxHref(props.slug)
  if (globalAccess.value || props.section === 'approvals') return inboxHref(null)
  const first = projects.value[0]
  return first ? inboxHref(first.slug) : null
})
const pending = computed(() => {
  if (!counts.value) return null
  if (props.slug) return projects.value.find(p => p.slug === props.slug)?.pending ?? 0
  if (!globalAccess.value && props.section !== 'approvals') return projects.value[0]?.pending ?? null
  return counts.value.total
})
function changeScope(event: Event) {
  const slug = (event.target as HTMLSelectElement).value
  if (slug || globalAccess.value) void navigateTo(inboxHref(slug || null))
}
</script>

<template>
  <header class="space-y-4" data-testid="inbox-header">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold tracking-tight">{{ t('inbox.title') }}</h1>
      <NuxtLink to="/settings/notifications" class="inline-flex min-h-10 items-center gap-2 text-sm text-muted-foreground hover:text-foreground">
        <Settings class="h-4 w-4" aria-hidden="true" />{{ t('inbox.preferences') }}
      </NuxtLink>
    </div>
    <nav class="flex flex-wrap gap-x-4 border-b" :aria-label="t('inbox.title')">
      <NuxtLink
        to="/notifications"
        data-testid="inbox-notifications"
        class="flex min-h-11 items-center gap-2 border-b-2 px-1 text-sm font-medium"
        :class="section === 'notifications' ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'"
        :aria-label="t('inbox.unread', { count: unreadCount })"
      >
        <Bell class="h-4 w-4" aria-hidden="true" />{{ t('notifications.title') }}
        <span class="rounded-md bg-muted px-1.5 text-xs tabular-nums">{{ unreadCount }}</span>
      </NuxtLink>
      <NuxtLink
        v-if="approvalTarget"
        :to="approvalTarget"
        data-testid="inbox-approvals"
        class="flex min-h-11 items-center gap-2 border-b-2 px-1 text-sm font-medium"
        :class="section === 'approvals' ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'"
        :aria-label="pending === null ? t('approvals.inbox.title') : t('inbox.pending', { count: pending })"
      >
        <Inbox class="h-4 w-4" aria-hidden="true" />{{ t('approvals.inbox.title') }}
        <span v-if="pending !== null" class="rounded-md bg-muted px-1.5 text-xs tabular-nums">{{ pending }}</span>
      </NuxtLink>
    </nav>
    <div v-if="section === 'approvals'" class="flex flex-wrap items-center justify-between gap-2">
      <p class="text-sm text-muted-foreground">{{ t('inbox.visible') }}</p>
      <label class="flex min-w-0 items-center gap-2 text-sm">
        {{ t('inbox.scope') }}
        <select class="h-10 min-w-0 max-w-56 rounded-md border bg-background px-2" :value="slug ?? ''" data-testid="inbox-scope" @change="changeScope">
          <option v-if="globalAccess || !slug" value="">{{ t('nav.allApprovals') }}</option>
          <option v-if="slug && !projects.some(p => p.slug === slug)" :value="slug">{{ slug }}</option>
          <option v-for="project in projects" :key="project.projectId" :value="project.slug">{{ project.slug }} ({{ project.pending }})</option>
        </select>
      </label>
    </div>
  </header>
</template>
