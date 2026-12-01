<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useLocalDates } from '~/lib/local-dates'
import { describeSessionDevice, sessionDeviceLabel } from '~/lib/session-device'
import { apiPath } from '~/lib/api-path'
import { extractApiError } from '~/composables/useApi'

interface SessionDto {
  id: string
  userAgent: string | null
  ip: string | null
  createdAt: string
  lastActiveAt: string
  current: boolean
}

const { t, ...i18n } = useI18n()
const { $api } = useApi()
const toast = useAppToast()
const { confirm } = useConfirm()
const { dateTime } = useLocalDates(i18n)
const sessions = ref<SessionDto[]>([])
const loadFailed = ref(false)
/**
 * Bumped by every list load. Two loads overlap whenever two actions are confirmed in quick
 * succession (or a retry is clicked while the first request is in flight), and the requests can
 * answer out of order: without this counter the older answer — read before the later revoke — would
 * repaint a signed-out device. Only the newest load may touch the rendered list.
 */
let loadGeneration = 0

async function loadSessions(): Promise<void> {
  const generation = ++loadGeneration
  loadFailed.value = false
  try {
    const list = await $api.get<SessionDto[]>('/auth/sessions')
    if (generation !== loadGeneration) return
    sessions.value = list
  } catch {
    if (generation !== loadGeneration) return
    sessions.value = []
    loadFailed.value = true
  }
}

function deviceLabel(userAgent: string | null): string {
  return sessionDeviceLabel(describeSessionDevice(userAgent), t)
}

async function revokeSession(session: SessionDto): Promise<void> {
  const label = deviceLabel(session.userAgent)
  const approved = await confirm({
    title: t('auth.account.sessions.revokeTitle'),
    body: label,
    confirmLabel: t('auth.account.sessions.revoke'),
    destructive: true,
  })
  if (!approved) return

  try {
    await $api.delete(apiPath`/auth/sessions/${session.id}`)
    toast.success(t('auth.account.sessions.revoked'))
    await loadSessions()
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}

async function revokeOtherSessions(): Promise<void> {
  const approved = await confirm({
    title: t('auth.account.sessions.revokeOthersTitle'),
    confirmLabel: t('auth.account.sessions.revokeOthers'),
    destructive: true,
  })
  if (!approved) return

  try {
    const { revoked } = await $api.post<{ revoked: number }>('/auth/sessions/revoke-others')
    toast.success(t('auth.account.sessions.othersRevoked', { count: revoked }))
    await loadSessions()
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}

onMounted(loadSessions)

/**
 * The account page drives this after a successful password change: that request revokes every other
 * session server-side, so the rows this component is showing are already gone (B1). Exposed rather
 * than re-read through a store, because the list belongs to this component and nothing else renders it.
 */
defineExpose({ reload: loadSessions })
</script>

<template>
  <section class="space-y-4">
    <h2 class="text-lg font-semibold">{{ t('auth.account.sessions.title') }}</h2>
    <div v-if="loadFailed" role="alert" class="space-y-2 text-sm text-status-rejected">
      <p>{{ t('auth.account.sessions.loadFailed') }}</p>
      <Button type="button" @click="loadSessions">{{ t('common.retry') }}</Button>
    </div>
    <ul v-else class="space-y-3">
      <li v-for="session in sessions" :key="session.id" data-testid="account-session-row" class="flex flex-wrap items-start justify-between gap-4 rounded-md border border-border p-4">
        <div class="min-w-0 space-y-1">
          <div class="flex flex-wrap items-center gap-2">
            <p class="font-medium">{{ deviceLabel(session.userAgent) }}</p>
            <Badge v-if="session.current">{{ t('auth.account.sessions.thisDevice') }}</Badge>
          </div>
          <p class="text-sm text-muted-foreground">{{ session.ip ?? t('auth.account.sessions.unknownIp') }}</p>
          <p class="text-sm text-muted-foreground">{{ t('auth.account.sessions.lastActive', { time: dateTime(session.lastActiveAt) }) }}</p>
          <p class="text-sm text-muted-foreground">{{ t('auth.account.sessions.signedIn', { time: dateTime(session.createdAt) }) }}</p>
        </div>
        <Button v-if="!session.current" data-testid="account-session-revoke" type="button" @click="revokeSession(session)">{{ t('auth.account.sessions.revoke') }}</Button>
      </li>
    </ul>
    <Button v-if="sessions.some(session => !session.current)" data-testid="account-sessions-revoke-others" type="button" @click="revokeOtherSessions">{{ t('auth.account.sessions.revokeOthers') }}</Button>
  </section>
</template>
