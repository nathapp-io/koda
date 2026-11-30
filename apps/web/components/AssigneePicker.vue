<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref as vueRef } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'

interface AssigneeItem {
  type: 'user' | 'agent'
  id: string
  name: string
  secondary: string
  status?: string
}

const props = defineProps<{ projectSlug: string; disabled?: boolean }>()
const emit = defineEmits<{
  (e: 'select', value: { type: 'user' | 'agent'; id: string }): void
  (e: 'cancel'): void
}>()
const auth = useAuth()
const root = vueRef<HTMLElement | null>(null)

const { $api } = useApi()
const { t } = useI18n()
// Captured at setup: useAppToast needs the active Nuxt instance, which is not
// guaranteed inside a debounced/async callback after await.
const toast = useAppToast()

const search = vueRef('')
const items = vueRef<AssigneeItem[]>([])
const loading = vueRef(false)
// Distinguishes a failed roster load from a legitimately empty result: the
// empty text must not claim "no matching people or agents" when the request
// itself failed.
const loadError = vueRef(false)

/**
 * R3-17: the signed-in user's own roster row, when they can be assigned here. Remembered from the first
 * load that holds it, so "Assign to me" does not vanish while the user searches for someone else.
 */
const rememberedMe = vueRef<AssigneeItem | null>(null)
const meItem = computed(() => {
  const found = items.value.find((item) => item.type === 'user' && item.id === auth.user.value?.id)
  if (found) rememberedMe.value = found
  return found ?? rememberedMe.value
})
/** R3-17: the signed-in user first, then everyone else in the roster's order. */
const userItems = computed(() => {
  const users = items.value.filter((item) => item.type === 'user')
  const me = meItem.value
  return me ? [me, ...users.filter((item) => item.id !== me.id)] : users
})
const agentItems = computed(() => items.value.filter((item) => item.type === 'agent'))

let requestSeq = 0
let debounceHandle: ReturnType<typeof setTimeout> | null = null
let abortController: AbortController | null = null

function clearDebounce(): void {
  if (debounceHandle !== null) {
    clearTimeout(debounceHandle)
    debounceHandle = null
  }
}

async function fetchAssignees(query: string): Promise<void> {
  const seq = ++requestSeq
  // Superseded searches are aborted, not just discarded: the stale request
  // stops as early as possible instead of running to completion.
  abortController?.abort()
  const controller = new AbortController()
  abortController = controller
  loading.value = true
  loadError.value = false
  try {
    const response = await $api.get<{ items: AssigneeItem[] }>(apiPath`/projects/${props.projectSlug}/assignees`, {
      query: { q: query },
      signal: controller.signal,
    })
    if (seq !== requestSeq) return
    items.value = response.items ?? []
  } catch (err: unknown) {
    if (seq !== requestSeq || controller.signal.aborted) return
    items.value = []
    loadError.value = true
    toast.error(extractApiError(err))
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

function onSearchUpdate(value: string): void {
  search.value = value
  clearDebounce()
  // Empty input: show the full roster right away so the picker never sits empty
  // when a user just opens it. Non-empty input is the typing flow that needs a
  // 200 ms debounce (AC1).
  if (value === '') {
    fetchAssignees('')
    return
  }
  debounceHandle = setTimeout(() => {
    fetchAssignees(value)
  }, 200)
}

function onPick(item: AssigneeItem): void {
  emit('select', { type: item.type, id: item.id })
}

/** R3-17: Escape closes the picker without choosing anyone. */
function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  event.stopPropagation?.()
  emit('cancel')
}

function isPaused(item: AssigneeItem): boolean {
  return item.type === 'agent' && item.status === 'PAUSED'
}

// Initial load: open the picker with the full roster immediately so the user
// can pick without typing first.
onMounted(() => {
  // R3-17: the search takes focus so a keyboard user can type at once.
  const input = root.value?.querySelector?.('input')
  if (input && typeof input.focus === 'function') input.focus()
  fetchAssignees('')
})

// Drop a pending debounce and ignore/abort any in-flight response once the
// picker is gone, so no request or toast fires after unmount.
onBeforeUnmount(() => {
  clearDebounce()
  requestSeq++
  abortController?.abort()
})
</script>

<template>
  <div ref="root" class="space-y-2" data-testid="assignee-picker" @keydown="onKeydown">
    <Button
      v-if="meItem"
      type="button"
      size="sm"
      variant="outline"
      data-testid="assignee-assign-me"
      :disabled="disabled"
      @click="onPick(meItem)"
    >{{ t('tickets.assignee.assignMe') }}</Button>
    <Input
      :model-value="search"
      data-testid="assignee-search"
      :placeholder="t('tickets.assignee.searchPlaceholder')"
      :aria-label="t('tickets.assignee.searchPlaceholder')"
      :disabled="disabled"
      @update:model-value="onSearchUpdate"
    />
    <div v-if="userItems.length > 0" data-testid="assignee-group-people">
      <p class="text-xs font-medium text-muted-foreground">
        {{ t('tickets.assignee.group.people') }}
      </p>
      <ul class="mt-1 space-y-1">
        <li v-for="item in userItems" :key="item.id">
          <button
            type="button"
            class="flex w-full items-center justify-between gap-2 rounded-md border border-border bg-card px-2 py-1 text-left text-sm hover:bg-muted"
            :data-testid="`assignee-option-${item.id}`"
            :disabled="disabled"
            @click="onPick(item)"
          >
            <span class="truncate">{{ item.name }}</span>
            <span class="truncate text-xs text-muted-foreground">{{ item.secondary }}</span>
          </button>
        </li>
      </ul>
    </div>
    <div v-if="agentItems.length > 0" data-testid="assignee-group-agents">
      <p class="text-xs font-medium text-muted-foreground">
        {{ t('tickets.assignee.group.agents') }}
      </p>
      <ul class="mt-1 space-y-1">
        <li v-for="item in agentItems" :key="item.id">
          <button
            type="button"
            class="flex w-full items-center justify-between gap-2 rounded-md border border-border bg-card px-2 py-1 text-left text-sm hover:bg-muted"
            :data-testid="`assignee-option-${item.id}`"
            :disabled="disabled"
            @click="onPick(item)"
          >
            <span class="truncate">
              {{ item.name }}
              <span v-if="isPaused(item)" class="text-xs text-muted-foreground">{{ t('tickets.assignee.pausedTag') }}</span>
            </span>
            <span class="truncate text-xs text-muted-foreground">{{ item.secondary }}</span>
          </button>
        </li>
      </ul>
    </div>
    <p
      v-if="loadError"
      class="text-xs text-status-rejected"
      data-testid="assignee-load-error"
    >
      {{ t('tickets.assignee.loadError') }}
    </p>
    <p
      v-else-if="!loading && userItems.length === 0 && agentItems.length === 0"
      class="text-xs text-muted-foreground"
    >
      {{ t('tickets.assignee.empty') }}
    </p>
  </div>
</template>
