<script setup lang="ts">
import { Code2 } from 'lucide-vue-next'
import { extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { useLocalDates } from '~/lib/local-dates'

definePageMeta({ layout: 'default' })

const route = useRoute()
const slug = route.params.project as string
const { $api } = useApi()
const i18n = useI18n()
const { t } = i18n
/** R3-42: a repo's last index time is a timestamp, so it renders through the shared formatter (never raw ISO). */
const dates = useLocalDates(i18n)
const toast = useAppToast()

interface CodeIntelSymbol {
  id: string
  name: string
  kind: string
  file: string
  signature?: string
}

interface CodeIntelSymbolDetail {
  id: string
  name: string
  kind: string
  file: string
  signature?: string
  docComment?: string
}

interface CallerInfo {
  id: string
  name: string
  file: string
}

interface CodeIntelRepoStatus {
  repoId: string
  symbolCount: number
  lastIndexedAt: string
  commitHash: string
}

interface CodeIntelIndexStatus {
  symbolCount: number
  repos: CodeIntelRepoStatus[]
}

interface CodeIntelDetailState {
  detail: CodeIntelSymbolDetail | null
  callers: CallerInfo[]
  callees: CallerInfo[]
}

const searchQuery = ref('')
// The query the last search ran, trimmed: the empty state names it even after the input changes.
const searchedQuery = ref('')
// The query exactly as it was submitted: Retry repeats the request that failed, byte for byte.
const submittedQuery = ref('')
const isSearching = ref(false)
const hasSearched = ref(false)
/** US-005: a failed lookup is a failure, not a negative answer — only a successful empty answer says so. */
const searchError = ref(false)
const symbols = ref<CodeIntelSymbol[]>([])
const indexStatus = ref<CodeIntelIndexStatus | null>(null)
const expandedSymbolId = ref<string | null>(null)
const detailState = ref<CodeIntelDetailState | null>(null)
const isLoadingDetail = ref(false)

let searchRequestId = 0
let detailRequestId = 0

async function runSearch(query: string) {
  isSearching.value = true
  hasSearched.value = true
  searchedQuery.value = query.trim()
  submittedQuery.value = query
  searchError.value = false
  symbols.value = []
  expandedSymbolId.value = null
  detailState.value = null
  const requestId = ++searchRequestId
  try {
    const res = await $api.get<{ items: CodeIntelSymbol[]; total: number }>(
      '/code-intel/symbols',
      { query: { projectSlug: slug, q: query } },
    )
    if (requestId !== searchRequestId) return
    symbols.value = res.items ?? []
    if (symbols.value.length === 0) {
      try {
        const status = await $api.get<CodeIntelIndexStatus>('/code-intel/status', { query: { projectSlug: slug } })
        if (requestId === searchRequestId) indexStatus.value = status
      }
      catch {
        // Status is supplemental context: keep the existing search empty state without a toast.
        if (requestId === searchRequestId) indexStatus.value = null
      }
    }
  }
  catch (err) {
    if (requestId !== searchRequestId) return
    symbols.value = []
    searchError.value = true
    toast.error(extractApiError(err))
  }
  finally {
    if (requestId === searchRequestId) {
      isSearching.value = false
    }
  }
}

async function handleSearch() {
  if (!searchQuery.value.trim()) return
  await runSearch(searchQuery.value)
}

/**
 * Retry repeats the lookup for the query that failed, not whatever the input holds now — and repeats
 * it as it was submitted, so a padded query is not rewritten into a different request.
 */
async function retrySearch() {
  await runSearch(submittedQuery.value)
}

async function toggleSymbol(id: string) {
  if (expandedSymbolId.value === id) {
    expandedSymbolId.value = null
    detailState.value = null
    return
  }
  expandedSymbolId.value = id
  isLoadingDetail.value = true
  detailState.value = null
  const requestId = ++detailRequestId
  try {
    const [detail, callers, callees] = await Promise.all([
      $api.get<CodeIntelSymbolDetail>(apiPath`/code-intel/symbols/${id}`, { query: { projectSlug: slug } }),
      $api.get<CallerInfo[]>(apiPath`/code-intel/symbols/${id}/callers`, { query: { projectSlug: slug } }),
      $api.get<CallerInfo[]>(apiPath`/code-intel/symbols/${id}/callees`, { query: { projectSlug: slug } }),
    ])
    if (requestId !== detailRequestId) return
    if (expandedSymbolId.value !== id) return
    detailState.value = { detail, callers, callees }
  }
  catch (err) {
    if (requestId !== detailRequestId) return
    if (expandedSymbolId.value !== id) return
    detailState.value = null
    expandedSymbolId.value = null
    toast.error(extractApiError(err))
  }
  finally {
    if (requestId === detailRequestId) {
      isLoadingDetail.value = false
    }
  }
}

// Only expand a symbol returned by the current project's search.
onMounted(async () => {
  const { q, symbol } = route.query ?? {}
  if (typeof q !== 'string' || !q.trim() || q.length > 100) return
  searchQuery.value = q
  await handleSearch()
  if (searchedQuery.value === q && typeof symbol === 'string' && symbols.value.some(item => item.id === symbol)) {
    await toggleSymbol(symbol)
  }
})

const expandedSymbol = computed(() => detailState.value?.detail ?? null)
const expandedCallers = computed(() => detailState.value?.callers ?? [])
const expandedCallees = computed(() => detailState.value?.callees ?? [])
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('nav.codeIntel')">
      <template #icon>
        <Code2 class="h-5 w-5" />
      </template>
    </PageHeader>

    <div class="flex gap-2">
      <Input
        v-model="searchQuery"
        :placeholder="t('codeIntel.search.placeholder')"
        class="flex-1"
        @keyup.enter="handleSearch"
      />
      <Button :disabled="isSearching || !searchQuery.trim()" @click="handleSearch">
        {{ isSearching ? t('common.loading') : t('codeIntel.search.button') }}
      </Button>
    </div>

    <LoadingState v-if="isSearching" />

    <div
      v-else-if="!hasSearched"
      class="py-12 text-center text-sm text-muted-foreground"
    >
      {{ t('codeIntel.prompt') }}
    </div>

    <div
      v-else-if="searchError"
      data-testid="code-intel-search-failed"
      class="rounded-lg border border-dashed border-border py-16 text-center"
    >
      <p class="text-sm font-medium text-muted-foreground">{{ t('codeIntel.searchFailed') }}</p>
      <Button variant="outline" class="mt-3" data-testid="code-intel-search-retry" @click="retrySearch()">
        {{ t('common.retry') }}
      </Button>
    </div>

    <div
      v-else-if="symbols.length === 0"
      class="rounded-lg border border-dashed border-border py-16 text-center"
    >
      <p class="text-sm font-medium text-muted-foreground">{{ t('codeIntel.empty', { query: searchedQuery }) }}</p>
      <p class="mx-auto mt-2 max-w-md text-xs text-muted-foreground" data-testid="code-intel-empty-hint">{{ t('codeIntel.emptyHint') }}</p>
      <p v-if="indexStatus && indexStatus.repos.length === 0" class="mt-3 text-xs text-muted-foreground">{{ t('codeIntel.status.notIndexed') }}</p>
      <ul v-else-if="indexStatus" class="mx-auto mt-3 max-w-md space-y-1 text-xs text-muted-foreground" data-testid="code-intel-index-status">
        <li v-for="repo in indexStatus.repos" :key="repo.repoId">
          {{ repo.repoId }} · {{ repo.symbolCount }} {{ t('codeIntel.status.symbols') }} · {{ t('codeIntel.status.lastIndexed') }} {{ dates.dateTime(repo.lastIndexedAt) }}
        </li>
      </ul>
    </div>

    <div v-else class="space-y-3">
      <div class="overflow-hidden rounded-lg border border-border">
        <table class="w-full text-sm">
          <thead class="bg-muted/50">
            <tr>
              <th class="px-4 py-3 text-left font-medium text-muted-foreground">{{ t('codeIntel.columns.name') }}</th>
              <th class="px-4 py-3 text-left font-medium text-muted-foreground">{{ t('codeIntel.columns.kind') }}</th>
              <th class="px-4 py-3 text-left font-medium text-muted-foreground">{{ t('codeIntel.columns.file') }}</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-border">
            <tr
              v-for="symbol in symbols"
              :key="symbol.id"
              class="cursor-pointer hover:bg-muted/30"
              @click="toggleSymbol(symbol.id)"
            >
              <td class="px-4 py-3 font-mono text-xs">{{ symbol.name }}</td>
              <td class="px-4 py-3"><span class="rounded border border-border px-1.5 py-0.5 text-xs">{{ symbol.kind }}</span></td>
              <td class="px-4 py-3 font-mono text-xs text-muted-foreground">{{ symbol.file }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <LoadingState v-if="isLoadingDetail" />

      <div
        v-else-if="expandedSymbol"
        class="overflow-hidden rounded-lg border border-border bg-muted/20 p-4"
      >
        <dl class="space-y-3 text-sm">
          <div>
            <dt class="text-xs font-medium text-muted-foreground">{{ t('codeIntel.detail.signature') }}</dt>
            <dd class="mt-1 font-mono text-xs">{{ expandedSymbol.signature }}</dd>
          </div>
          <div>
            <dt class="text-xs font-medium text-muted-foreground">{{ t('codeIntel.detail.docComment') }}</dt>
            <dd class="mt-1 whitespace-pre-wrap text-muted-foreground">{{ expandedSymbol.docComment }}</dd>
          </div>
          <div>
            <dt class="text-xs font-medium text-muted-foreground">{{ t('codeIntel.detail.callers') }}</dt>
            <dd class="mt-1">
              <ul v-if="expandedCallers.length > 0" class="space-y-0.5 font-mono text-xs text-muted-foreground">
                <li v-for="caller in expandedCallers" :key="caller.id">{{ caller.name }} <span class="text-muted-foreground/60">({{ caller.file }})</span></li>
              </ul>
              <p v-else class="font-mono text-xs text-muted-foreground">—</p>
            </dd>
          </div>
          <div>
            <dt class="text-xs font-medium text-muted-foreground">{{ t('codeIntel.detail.callees') }}</dt>
            <dd class="mt-1">
              <ul v-if="expandedCallees.length > 0" class="space-y-0.5 font-mono text-xs text-muted-foreground">
                <li v-for="callee in expandedCallees" :key="callee.id">{{ callee.name }} <span class="text-muted-foreground/60">({{ callee.file }})</span></li>
              </ul>
              <p v-else class="font-mono text-xs text-muted-foreground">—</p>
            </dd>
          </div>
        </dl>
      </div>
    </div>
  </div>
</template>
