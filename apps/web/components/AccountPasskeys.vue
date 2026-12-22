<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useLocalDates } from '~/lib/local-dates'
import { pageOrigin, passkeysSupported } from '~/lib/passkey-browser'

/**
 * account-passkeys US-011: the Passkeys account section. It owns its list load, and explains why a
 * passkey cannot be added when the server has no address, the browser is unsupported, or the page is
 * not at the address the server named.
 *
 * The list is an independent read: the API serves it with or without a relying party and whatever
 * the browser supports, so a stored passkey stays visible (and, in US-012, removable) when adding is
 * unavailable.
 */
interface PasskeyDto {
  id: string
  name: string
  createdAt: string
  lastUsedAt: string | null
}

const { t, ...i18n } = useI18n()
const { $api } = useApi()
const { dateTime } = useLocalDates(i18n)

const passkeys = ref<PasskeyDto[]>([])
const loading = ref(true)
const loadFailed = ref(false)
/** The public availability answer; null while its read is in flight or when that read failed. */
const availability = ref<{ available: boolean; origin: string | null } | null>(null)
/**
 * Browser facts. Assumed true/empty until `onMounted` reads them, so the server-rendered HTML and
 * the first client render agree: the guidance and the add button never flash during hydration.
 */
const supported = ref(true)
const ownOrigin = ref('')

/**
 * Bumped by every list load, as in AccountSessions: a retry clicked while the first request is in
 * flight starts a second one, and only the newest answer may paint the list.
 */
let loadGeneration = 0

async function loadPasskeys(): Promise<void> {
  const generation = ++loadGeneration
  loadFailed.value = false
  loading.value = true
  try {
    const list = await $api.get<PasskeyDto[]>('/auth/passkeys')
    if (generation !== loadGeneration) return
    passkeys.value = list
    loading.value = false
  } catch {
    if (generation !== loadGeneration) return
    passkeys.value = []
    loadFailed.value = true
    loading.value = false
  }
}

const guidance = computed<'unsupported' | 'unavailable' | 'otherAddress' | null>(() => {
  if (!supported.value) return 'unsupported'
  const answer = availability.value
  if (answer === null) return null
  if (!answer.available) return 'unavailable'
  if (answer.origin !== null && answer.origin !== ownOrigin.value) return 'otherAddress'
  return null
})

const canAdd = computed(() => supported.value
  && availability.value?.available === true
  && availability.value.origin !== null
  && availability.value.origin === ownOrigin.value)

const otherOrigin = computed(() => availability.value?.origin ?? '')
/** A passkey works only at the server's own address, so the person goes to the account page there. */
const otherAddressLink = computed(() => `${otherOrigin.value}/settings/account?section=passkeys`)

function lastUsedLabel(passkey: PasskeyDto): string {
  if (passkey.lastUsedAt === null) return t('auth.account.passkeys.neverUsed')
  return t('auth.account.passkeys.lastUsed', { time: dateTime(passkey.lastUsedAt) })
}

onMounted(async () => {
  supported.value = passkeysSupported()
  ownOrigin.value = pageOrigin()
  void loadPasskeys()
  try {
    const answer = await $api.get<{ available?: boolean; origin?: string | null }>('/auth/passkeys/availability')
    availability.value = { available: answer?.available === true, origin: answer?.origin ?? null }
  } catch {
    // A failed read is not an answer: no add button, and no guidance that would blame the server's
    // address for what may have been a network error. The list keeps working.
    availability.value = null
  }
})
</script>

<template>
  <section class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="text-lg font-semibold">{{ t('auth.account.passkeys.title') }}</h2>
      <!-- The add form arrives in US-012; the button shows only where adding can work. -->
      <Button v-if="canAdd" type="button" data-testid="account-passkey-add">{{ t('auth.account.passkeys.add') }}</Button>
    </div>
    <p v-if="guidance === 'unsupported'" data-testid="account-passkeys-guidance" class="text-sm text-muted-foreground">{{ t('auth.passkeys.unsupported') }}</p>
    <p v-else-if="guidance === 'unavailable'" data-testid="account-passkeys-guidance" class="text-sm text-muted-foreground">{{ t('auth.passkeys.unavailable') }}</p>
    <p v-else-if="guidance === 'otherAddress'" data-testid="account-passkeys-guidance" class="text-sm text-muted-foreground">
      {{ t('auth.passkeys.otherAddress') }}
      <NuxtLink :to="otherAddressLink" data-testid="account-passkeys-other-address-link" class="text-link underline">{{ otherOrigin }}</NuxtLink>
    </p>
    <div v-if="loadFailed" role="alert" class="space-y-2 text-sm text-status-rejected">
      <p>{{ t('auth.account.passkeys.loadFailed') }}</p>
      <Button type="button" @click="loadPasskeys">{{ t('common.retry') }}</Button>
    </div>
    <p v-else-if="loading" class="text-sm text-muted-foreground">{{ t('auth.account.passkeys.loading') }}</p>
    <template v-else>
      <p v-if="passkeys.length === 0" data-testid="account-passkeys-empty" class="text-sm text-muted-foreground">{{ t('auth.account.passkeys.empty') }}</p>
      <ul v-else class="space-y-3">
        <li v-for="passkey in passkeys" :key="passkey.id" data-testid="account-passkey-row" class="flex flex-wrap items-start justify-between gap-4 rounded-md border border-border p-4">
          <div class="min-w-0 space-y-1">
            <p class="font-medium">{{ passkey.name }}</p>
            <p class="text-sm text-muted-foreground">{{ lastUsedLabel(passkey) }}</p>
            <p class="text-sm text-muted-foreground">{{ t('auth.account.passkeys.created', { time: dateTime(passkey.createdAt) }) }}</p>
          </div>
        </li>
      </ul>
    </template>
  </section>
</template>
