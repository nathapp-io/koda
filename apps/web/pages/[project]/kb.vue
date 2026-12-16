<script setup lang="ts">
import { ApiError, extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { useLocalDates } from '~/lib/local-dates'

definePageMeta({ layout: 'default' })

const route = useRoute()
const slug = route.params.project as string
const { $api } = useApi()
const i18n = useI18n()
const { t } = i18n
const dates = useLocalDates(i18n)
const toast = useAppToast()
const { confirm } = useConfirm()

/**
 * US-006: KB Optimize needs `kb.optimize` — the key the optimize route requires. The gate only
 * disables the button and says why; a refusal that still reaches the API is toasted as before.
 */
const { permissions: kbPermissions } = useProjectPermissions(slug)
const canOptimize = computed(() => kbPermissions.value.has('kb.optimize'))

// ─── Search ──────────────────────────────────────────────────────────────────

interface KbSearchResult {
  verdict: 'likely_duplicate' | 'possibly_related' | 'no_match' | null
  bestMatch: string | null
  results: Array<{
    id: string
    source: string
    sourceId: string
    content: string
    score: number
    similarity: 'high' | 'medium' | 'low' | 'none'
    createdAt: string
  }>
}

const searchQuery = ref('')
const isSearching = ref(false)
const searchResult = ref<KbSearchResult | null>(null)
/** The query the answer on screen belongs to: the card names it, whatever the input says now. */
const answeredQuery = ref('')
/** The query the last submitted search asked — the one the inline Retry repeats. */
const searchedQuery = ref('')
/** A failed read is not an empty result: only a successful empty answer may say "no results". */
const searchFailed = ref(false)
/** US-005: the newest search owns the result, the loading state and the failure alike. */
let searchRequestId = 0

async function runSearch(query: string): Promise<void> {
  const requestId = ++searchRequestId
  isSearching.value = true
  searchResult.value = null
  searchFailed.value = false
  searchedQuery.value = query
  try {
    const result = await $api.post<KbSearchResult>(
      apiPath`/projects/${slug}/kb/search`,
      { query },
    )
    // An older answer is not an answer to the current question: drop it whole.
    if (requestId !== searchRequestId) return
    searchResult.value = result
    answeredQuery.value = query
  }
  catch {
    if (requestId !== searchRequestId) return
    searchResult.value = null
    searchFailed.value = true
    toast.error(t('kb.toast.searchFailed'))
  }
  finally {
    if (requestId === searchRequestId) isSearching.value = false
  }
}

async function handleSearch() {
  if (!searchQuery.value.trim()) return
  await runSearch(searchQuery.value)
}

/** Retry repeats the query that failed, not whatever the input holds now. */
async function retrySearch() {
  await runSearch(searchedQuery.value)
}

// ─── Documents ───────────────────────────────────────────────────────────────

interface KbDocument {
  id: string
  source: string
  sourceId: string
  content: string
  createdAt: string
}

const { data: docsData, pending, error, refresh } = useAsyncData(
  `kb-docs-${slug}`,
  () => $api.get<{ items: KbDocument[] }>(apiPath`/projects/${slug}/kb/documents`),
)

const docs = computed(() => docsData.value?.items ?? [])

function truncate(str: string, len: number) {
  return str.length > len ? `${str.slice(0, len)}...` : str
}

function formatDate(dateStr: string) {
  return dates.date(dateStr)
}

function onDocumentAdded() {
  refresh()
}

const optimizing = ref(false)
async function optimizeKb() {
  optimizing.value = true
  try {
    await $api.post(apiPath`/projects/${slug}/kb/optimize`)
    toast.success(t('kb.toast.optimizeSuccess'))
  } catch (err: unknown) {
    // US-006/F2: the gate above only spares an obvious refusal; whatever the API answers is reported
    // as the API worded it, never replaced by a canned line.
    toast.error(extractApiError(err))
  } finally {
    optimizing.value = false
  }
}

async function deleteDocument(sourceId: string) {
  if (!(await confirm({
    title: t('kb.documents.deleteConfirm'),
    body: t('kb.documents.deleteConfirmBody'),
    confirmLabel: t('common.delete'),
    destructive: true,
  }))) return
  try {
    await $api.delete(apiPath`/projects/${slug}/kb/documents/${sourceId}`)
    toast.success(t('kb.toast.deleted'))
    await refresh()
  } catch (err: unknown) {
    if (err instanceof ApiError && err.code === 403) {
      toast.error(t('kb.toast.adminOnly'))
      return
    }
    toast.error(extractApiError(err))
  }
}
</script>

<template>
  <div class="space-y-6">
    <PageHeader
      :title="t('nav.kb')"
      :subtitle="t('kb.pageDescription', { project: slug })"
    />

    <Tabs default-value="search">
      <TabsList>
        <TabsTrigger value="search">{{ t('kb.tabs.search') }}</TabsTrigger>
        <TabsTrigger value="documents">{{ t('kb.tabs.documents') }}</TabsTrigger>
      </TabsList>

      <!-- US-006: both Optimize buttons need kb.optimize; the reason is visible, not only a tooltip. -->
      <p v-if="!canOptimize" class="text-xs text-muted-foreground" data-testid="kb-optimize-no-permission">
        {{ t('common.noPermission') }}
      </p>

      <!-- ── Search Tab ──────────────────────────────────────────────────── -->
      <TabsContent value="search" class="space-y-4">
        <div class="flex gap-2">
          <Input
            v-model="searchQuery"
            :placeholder="t('kb.search.placeholder')"
            class="flex-1"
            @keyup.enter="handleSearch"
          />
          <Button :disabled="isSearching || !searchQuery.trim()" @click="handleSearch">
            {{ isSearching ? t('common.loading') : t('kb.search.button') }}
          </Button>
          <Button variant="outline" :disabled="optimizing || !canOptimize" :title="canOptimize ? t('kb.documents.optimizeHint') : t('common.noPermission')" @click="optimizeKb">
            {{ optimizing ? t('common.loading') : t('kb.documents.optimize') }}
          </Button>
        </div>
        <p class="text-xs text-muted-foreground">{{ t('kb.scopeNote') }}</p>

        <!-- Verdict banner -->
        <KbVerdictBanner
          v-if="searchResult"
          :verdict="searchResult.verdict"
          :best-match="searchResult.bestMatch"
        />

        <!-- Result cards -->
        <div v-if="searchResult && searchResult.results.length > 0" class="space-y-3">
          <!-- 28-01: the result names the question it answers, even after the input is edited. -->
          <p class="text-sm text-muted-foreground" data-testid="kb-search-result-query">
            {{ t('kb.search.resultsFor', { query: answeredQuery }) }}
          </p>
          <KbResultCard
            v-for="r in searchResult.results"
            :key="r.id"
            :id="r.id"
            :source="r.source"
            :source-id="r.sourceId"
            :content="r.content"
            :score="r.score"
            :similarity="r.similarity"
            :created-at="r.createdAt"
          />
        </div>

        <!-- No results -->
        <div
          v-else-if="searchResult && searchResult.results.length === 0"
          class="py-12 text-center text-sm text-muted-foreground"
        >
          <p class="mb-1 text-xs" data-testid="kb-search-result-query">{{ t('kb.search.resultsFor', { query: answeredQuery }) }}</p>
          <p>{{ t('kb.search.noResults') }}</p>
        </div>

        <!-- Search failed: a failure is not an empty answer (30-01) -->
        <div
          v-else-if="searchFailed"
          data-testid="kb-search-failed"
          class="rounded-lg border border-dashed border-border py-12 text-center"
        >
          <p class="text-sm font-medium text-muted-foreground">{{ t('kb.toast.searchFailed') }}</p>
          <Button variant="outline" class="mt-3" data-testid="kb-search-retry" @click="retrySearch()">
            {{ t('common.retry') }}
          </Button>
        </div>

        <!-- Pre-search prompt -->
        <div
          v-else-if="!searchResult && !isSearching"
          data-testid="kb-search-prompt"
          class="py-12 text-center text-sm text-muted-foreground"
        >
          <p>{{ t('kb.search.promptTitle') }}</p>
          <p>{{ t('kb.search.promptHint') }}</p>
        </div>
      </TabsContent>

      <!-- ── Documents Tab ───────────────────────────────────────────────── -->
      <TabsContent value="documents" class="space-y-4">
        <LoadingState v-if="pending" />
        <ErrorState v-else-if="error" @retry="refresh()" />
        <template v-else>
          <div class="flex items-center justify-between">
            <p class="text-sm text-muted-foreground">{{ t('kb.documents.indexed', { count: docs.length }) }}</p>
            <div class="flex items-center gap-2">
              <Button variant="outline" :disabled="optimizing || !canOptimize" :title="canOptimize ? t('kb.documents.optimizeHint') : t('common.noPermission')" @click="optimizeKb">
                {{ optimizing ? t('common.loading') : t('kb.documents.optimize') }}
              </Button>
              <KbAddDocumentDialog :project-slug="slug" @added="onDocumentAdded" />
            </div>
          </div>

          <!-- Empty state -->
          <div
            v-if="docs.length === 0"
            data-testid="kb-documents-empty"
            class="rounded-lg border border-dashed border-border py-16 text-center"
          >
            <p class="text-sm font-medium text-muted-foreground">{{ t('kb.documents.empty') }}</p>
            <p class="text-sm text-muted-foreground">{{ t('kb.documents.emptyHint') }}</p>
          </div>

          <!-- Documents table -->
          <div v-else class="overflow-hidden rounded-lg border border-border">
            <table class="w-full text-sm">
              <thead class="bg-muted/50">
                <tr>
                  <th class="px-4 py-3 text-left font-medium text-muted-foreground">{{ t('kb.documents.columns.source') }}</th>
                  <th class="px-4 py-3 text-left font-medium text-muted-foreground">{{ t('kb.documents.columns.content') }}</th>
                  <th class="px-4 py-3 text-left font-medium text-muted-foreground">{{ t('kb.documents.columns.created') }}</th>
                  <th class="px-4 py-3 text-left font-medium text-muted-foreground">{{ t('labels.columns.actions') }}</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-border">
                <tr v-for="doc in docs" :key="doc.id" class="hover:bg-muted/30">
                  <td class="px-4 py-3">
                    <span class="rounded border border-border px-1.5 py-0.5 text-xs">{{ doc.source }}</span>
                    <span v-if="doc.sourceId" class="ml-2 font-mono text-xs text-muted-foreground">{{ doc.sourceId }}</span>
                  </td>
                  <td class="max-w-xs truncate px-4 py-3 text-muted-foreground">{{ truncate(doc.content, 80) }}</td>
                  <td class="whitespace-nowrap px-4 py-3 text-muted-foreground">{{ formatDate(doc.createdAt) }}</td>
                  <td class="px-4 py-3">
                    <Button size="sm" variant="destructive" @click="deleteDocument(doc.sourceId)">
                      {{ t('common.delete') }}
                    </Button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </TabsContent>
    </Tabs>
  </div>
</template>
