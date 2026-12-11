<template>
  <div ref="root" class="relative px-3 pt-3" @keydown="onKeydown" @focusout="onFocusOut">
    <button
      ref="toggleButton"
      type="button"
      class="flex w-full items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-left text-sm hover:bg-muted"
      :aria-expanded="isOpen"
      :aria-controls="isOpen ? 'project-switcher-panel' : undefined"
      data-testid="project-switcher-toggle"
      @click="toggle"
    >
      <!-- The visible project name is part of the accessible name (WCAG 2.5.3); the prefix says what the button does. -->
      <span class="sr-only">{{ t('nav.switcher.label') }}:</span>
      <span class="truncate font-medium" :class="current ? 'text-foreground' : 'text-muted-foreground'">{{ currentLabel }}</span>
      <ChevronsUpDown class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>
    <div
      v-if="isOpen"
      id="project-switcher-panel"
      class="absolute left-3 right-3 top-full z-50 mt-1 rounded-md border border-border bg-popover p-2 shadow-md"
      data-testid="project-switcher-panel"
      @keydown="onKeydown"
    >
      <input
        ref="searchInput"
        type="search"
        :value="query"
        :placeholder="t('nav.switcher.search')"
        :aria-label="t('nav.switcher.search')"
        class="mb-2 h-8 w-full rounded-md border border-input bg-background px-2 text-sm"
        data-testid="project-switcher-search"
        @input="onInput"
      >
      <p v-if="loading" class="px-2 py-1 text-xs text-muted-foreground">{{ t('nav.switcher.loading') }}</p>
      <p v-else-if="visible.length === 0" class="px-2 py-1 text-xs text-muted-foreground">{{ t('nav.switcher.empty') }}</p>
      <ul v-else class="max-h-64 overflow-y-auto">
        <li v-for="project in visible" :key="project.id">
          <NuxtLink
            :to="`/${project.slug}`"
            class="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted"
            :aria-current="project.slug === current ? 'page' : undefined"
            @click="close()"
          >
            <span class="truncate">{{ project.name }}</span>
            <span v-if="recent.includes(project.slug)" class="shrink-0 text-xs text-muted-foreground">{{ t('nav.switcher.recent') }}</span>
          </NuxtLink>
        </li>
      </ul>
      <NuxtLink to="/projects" class="mt-1 block border-t border-border px-2 pt-2 text-xs text-link hover:underline" @click="close()">
        {{ t('nav.switcher.all') }}
      </NuxtLink>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ChevronsUpDown } from 'lucide-vue-next'
import { withRecentProject } from '~/lib/nav-groups'

interface ProjectOption {
  id: string
  slug: string
  name: string
}

const RECENT_KEY = 'koda.recentProjects'

const props = defineProps<{ current: string | null | undefined }>()
const emit = defineEmits<{ 'current-name': [payload: { slug: string; name: string }] }>()
const { t } = useI18n()
const { $api } = useApi()

const isOpen = ref(false)
const loading = ref(false)
const query = ref('')
const projects = ref<ProjectOption[]>([])
const recent = ref<string[]>([])
const searchInput = ref<HTMLInputElement | null>(null)
const toggleButton = ref<HTMLButtonElement | null>(null)
const root = ref<HTMLElement | null>(null)
const route = useRoute()
/** One read per layout mount; a second caller while it is in flight shares it. */
let loading$: Promise<void> | null = null
let listLoaded = false
let latestCurrent = props.current

/** localStorage is browser-only and may be unavailable (private mode); a failure only loses the recent list. */
function store(): Pick<Storage, 'getItem' | 'setItem'> | null {
  const candidate = (globalThis as { localStorage?: Pick<Storage, 'getItem' | 'setItem'> }).localStorage
  return candidate ?? null
}

function readRecent(): string[] {
  try {
    const parsed: unknown = JSON.parse(store()?.getItem(RECENT_KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : []
  } catch {
    return []
  }
}

function remember(slug: string): void {
  recent.value = withRecentProject(readRecent(), slug)
  try { store()?.setItem(RECENT_KEY, JSON.stringify(recent.value)) } catch { /* storage full or blocked */ }
}

function emitCurrentName(slug: string | null | undefined): void {
  if (!slug) return
  const project = projects.value.find((entry) => entry.slug === slug)
  if (project) emit('current-name', { slug, name: project.name })
}

function load(): Promise<void> {
  if (loading$) return loading$
  loading.value = true
  loading$ = (async () => {
    try {
      const rows = await $api.get<ProjectOption[]>('/projects')
      projects.value = (rows ?? []).map(({ id, slug, name }) => ({ id, slug, name }))
      listLoaded = true
      pruneRecent()
      emitCurrentName(latestCurrent)
    } catch {
      // The list stays empty and the next open retries; the All projects link still works.
      loading$ = null
    } finally {
      loading.value = false
    }
  })()
  return loading$
}

/** A slug that is not a project the caller can open (mistyped, deleted, forbidden) gives up its recent slot. */
function pruneRecent(): void {
  const known = new Set(projects.value.map((project) => project.slug))
  const kept = readRecent().filter((slug) => known.has(slug))
  recent.value = kept
  try { store()?.setItem(RECENT_KEY, JSON.stringify(kept)) } catch { /* storage full or blocked */ }
}

const currentLabel = computed(() => {
  if (!props.current) return t('nav.switcher.none')
  return projects.value.find((project) => project.slug === props.current)?.name ?? props.current
})

/** Recent projects first (most recent first), then the rest by name; the search matches name or slug. */
const visible = computed(() => {
  const needle = query.value.trim().toLowerCase()
  const matches = projects.value.filter((project) =>
    needle === '' || project.name.toLowerCase().includes(needle) || project.slug.toLowerCase().includes(needle))
  const rank = (slug: string) => {
    const index = recent.value.indexOf(slug)
    return index === -1 ? Number.MAX_SAFE_INTEGER : index
  }
  return [...matches].sort((a, b) => rank(a.slug) - rank(b.slug) || a.name.localeCompare(b.name))
})

function onInput(event: Event): void {
  query.value = (event.target as HTMLInputElement).value
}

async function toggle(): Promise<void> {
  isOpen.value = !isOpen.value
  if (!isOpen.value) return
  query.value = ''
  recent.value = readRecent()
  await load()
  await nextTick()
  // Focus the search for keyboard users; guarded so a non-DOM renderer cannot throw.
  const input = searchInput.value
  if (input && typeof input.focus === 'function') input.focus()
}

/** Close the list; `restoreFocus` returns keyboard focus to the toggle instead of dropping it to the page. */
function close({ restoreFocus = false }: { restoreFocus?: boolean } = {}): void {
  if (!isOpen.value) return
  isOpen.value = false
  if (!restoreFocus) return
  void nextTick(() => {
    const button = toggleButton.value
    if (button && typeof button.focus === 'function') button.focus()
  })
}

/** Escape closes only this list: it stops here so the layout's drawer does not close too. */
function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !isOpen.value) return
  event.stopPropagation()
  close({ restoreFocus: true })
}

const contains = (target: unknown): boolean => {
  const element = root.value as { contains?: (node: unknown) => boolean } | null
  return Boolean(target && element && typeof element.contains === 'function' && element.contains(target))
}

/** Tabbing past the list closes it. */
function onFocusOut(event: FocusEvent): void {
  if (isOpen.value && !contains(event.relatedTarget)) close()
}

/** A pointer press anywhere outside the switcher closes the list. */
function onDocumentPointerDown(event: Event): void {
  if (isOpen.value && !contains(event.target)) close()
}

const doc = (): Pick<Document, 'addEventListener' | 'removeEventListener'> | null =>
  (globalThis as { document?: Pick<Document, 'addEventListener' | 'removeEventListener'> }).document ?? null

onMounted(() => {
  doc()?.addEventListener('pointerdown', onDocumentPointerDown)
  recent.value = readRecent()
  if (props.current) remember(props.current)
  // The current project's name: one read, shared with the list.
  if (props.current) void load()
})

onBeforeUnmount(() => {
  doc()?.removeEventListener('pointerdown', onDocumentPointerDown)
})

watch(() => props.current, async (slug) => {
  latestCurrent = slug
  close()
  if (slug) remember(slug)
  if (!slug) return
  if (listLoaded) {
    if (projects.value.some((project) => project.slug === slug)) emitCurrentName(slug)
    else {
      loading$ = null
      await load()
    }
  } else await load()
})

// Following any sidebar link closes the list, even within the same project.
watch(() => route.path, () => close())
</script>
