<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useLocalDates } from '~/lib/local-dates'
import { describeSessionDevice, sessionDeviceLabel } from '~/lib/session-device'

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
const { dateTime } = useLocalDates(i18n)
const sessions = ref<SessionDto[]>([])
const loadFailed = ref(false)

async function loadSessions(): Promise<void> {
  loadFailed.value = false
  try {
    sessions.value = await $api.get<SessionDto[]>('/auth/sessions')
  } catch {
    sessions.value = []
    loadFailed.value = true
  }
}

function deviceLabel(userAgent: string | null): string {
  return sessionDeviceLabel(describeSessionDevice(userAgent), t)
}

onMounted(loadSessions)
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
        <Button v-if="!session.current" data-testid="account-session-revoke" type="button">{{ t('auth.account.sessions.revoke') }}</Button>
      </li>
    </ul>
  </section>
</template>
