<script setup lang="ts">
import { BookOpen, Brain, Code2, Files, Search, Ticket } from 'lucide-vue-next'
import { useProjectSearch, type SearchSource } from '~/composables/useProjectSearch'

definePageMeta({ layout: 'default', key: route => route.path })
const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const slug = String(route.params.project)
const { permissions, pending, error, refresh } = useProjectPermissions(slug)
const { allowed, groups, submitted, search, retry } = useProjectSearch(slug, permissions)
const icons = { documents: BookOpen, repositories: Files, memory: Brain, code: Code2, tickets: Ticket }
const query = computed(() => typeof route.query.q === 'string' ? route.query.q.trim() : '')
const draft = ref(query.value)
/**
 * US-010 (finding 25-01): the selected source is URL state, beside `q`, so reloading or sharing a
 * narrowed search shows the same group. A source the URL names but the viewer may not read — or one
 * no source here answers to — narrows nothing: every available source is shown, as before.
 */
const sourceParam = computed(() => {
  const raw = Array.isArray(route.query.source) ? route.query.source[0] : route.query.source
  return typeof raw === 'string' ? raw.trim() : ''
})
const selected = computed<SearchSource | null>(() => allowed.value.find(source => source === sourceParam.value) ?? null)
/** Clicking a source chip (or All) narrows through the URL: `q` stays, only `source` moves. */
function selectSource(source: SearchSource | null): void {
  const { source: _source, ...rest } = route.query ?? {}
  void router.replace({ query: { ...rest, ...(source === null ? {} : { source }) } })
}
const visible = computed(() => groups.value.filter(group => {
  if (selected.value) return group.source === selected.value
  return group.state !== 'ready' || group.hits.length || group.limited || group.unindexed || group.lexicalOnly || group.disabled
}))
const loading = computed(() => groups.value.some(group => group.state === 'loading'))
const failed = computed(() => groups.value.filter(group => group.state === 'failed' || group.state === 'denied').length)
const empty = computed(() => !selected.value && visible.value.length === 0)

onMounted(() => {
  watch([query, allowed], ([value]) => {
    // A new search reads every source again; the URL's `source` (if it has one) still narrows it.
    draft.value = value
    search(value)
  }, { immediate: true })
})

function submit() {
  const q = draft.value.trim()
  if (!q || q.length > 100) return
  if (q === query.value) {
    // Re-submitting the same query re-reads every source, so the narrowing goes back to all of them.
    selectSource(null)
    search(q)
  } else {
    void router.push({ path: route.path, query: { q } })
  }
}
</script>

<template>
  <div class="mx-auto max-w-5xl space-y-5">
    <PageHeader :title="t('nav.projectSearch')" :subtitle="t('projectSearch.subtitle')" />
    <LoadingState v-if="pending" />
    <ErrorState v-else-if="error" @retry="refresh" />
    <p v-else-if="!allowed.length" role="status" class="text-sm text-muted-foreground">{{ t('projectSearch.noAccess') }}</p>
    <template v-else>
      <form role="search" class="flex gap-2" @submit.prevent="submit">
        <input v-model="draft" type="search" maxlength="100" :aria-label="t('nav.projectSearch')" :placeholder="t('projectSearch.placeholder')"
          class="h-11 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-ring" />
        <Button type="submit" class="h-11" :disabled="!draft.trim() || draft.trim().length > 100 || (loading && draft.trim() === submitted)">
          <Search class="mr-2 size-4" aria-hidden="true" />{{ t('kb.search.button') }}
        </Button>
      </form>
      <p v-if="draft.length > 100" role="alert" class="text-sm text-status-rejected">{{ t('projectSearch.tooLong') }}</p>
      <div v-if="!submitted" class="grid gap-3 sm:grid-cols-2">
        <div v-for="source in allowed" :key="source" class="flex items-start gap-3 rounded-lg border bg-card p-4">
          <component :is="icons[source]" class="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div>
            <h2 class="text-sm font-medium">{{ t(`projectSearch.sources.${source}`) }}</h2>
            <p class="mt-1 text-sm text-muted-foreground">{{ t(`projectSearch.hints.${source}`) }}</p>
          </div>
        </div>
      </div>
      <template v-else>
        <div role="status" class="space-y-1 break-words text-sm text-muted-foreground">
          <p>{{ t(loading ? 'projectSearch.searching' : 'projectSearch.results', { query: submitted }) }}</p>
          <p v-if="failed" class="text-status-rejected">{{ t(failed === groups.length ? 'projectSearch.unavailable' : 'projectSearch.partial') }}</p>
          <p v-if="empty">{{ t('projectSearch.empty') }}</p>
        </div>
        <div v-if="!empty && groups.length > 1" class="flex flex-wrap gap-2" role="group" :aria-label="t('projectSearch.filter')">
          <Button size="sm" :variant="selected === null ? 'default' : 'outline'" :aria-pressed="!selected" @click="selectSource(null)">
            {{ t('projectSearch.all') }}
          </Button>
          <Button v-for="group in groups" :key="group.source" size="sm" :variant="selected === group.source ? 'default' : 'outline'"
            :aria-pressed="selected === group.source" @click="selectSource(group.source)">
            {{ t(`projectSearch.sources.${group.source}`) }}
            <span class="ml-2 font-mono text-xs">{{ group.state === 'ready' ? group.hits.length : group.state === 'loading' ? '…' : '!' }}</span>
          </Button>
        </div>
        <template v-if="!empty">
          <section v-for="group in visible" :key="group.source" :data-testid="`search-${group.source}`"
            class="rounded-lg border bg-card px-4 py-3 text-sm [overflow-wrap:anywhere]">
            <h2 class="flex items-center gap-2 font-semibold">
              <component :is="icons[group.source]" class="size-4 text-muted-foreground" aria-hidden="true" />
              {{ t(`projectSearch.sources.${group.source}`) }}
            </h2>
            <p v-if="group.state === 'loading'" class="mt-2 text-muted-foreground">{{ t('common.loading') }}</p>
            <div v-else-if="group.state === 'failed'" class="mt-2 flex flex-wrap items-center gap-2">
              {{ t('projectSearch.failed') }}
              <Button size="sm" variant="outline" @click="retry(group)">{{ t('common.retry') }}</Button>
            </div>
            <p v-else-if="group.state === 'denied'" class="mt-2 text-muted-foreground">{{ t('projectSearch.denied') }}</p>
            <template v-else>
              <p v-if="group.lexicalOnly" class="mt-2 text-muted-foreground">{{ t('projectSearch.lexical') }}</p>
              <p v-if="group.disabled" class="mt-2 text-muted-foreground">{{ t('projectSearch.disabled') }}</p>
              <p v-else-if="group.unindexed" class="mt-2 text-muted-foreground">{{ t('projectSearch.unindexed') }}</p>
              <p v-else-if="!group.hits.length" class="mt-2 text-muted-foreground">{{ t('projectSearch.noHits') }}</p>
              <ul class="divide-y">
                <li v-for="(hit, index) in group.hits.slice(0, selected || groups.length === 1 ? 20 : 3)" :key="index" class="space-y-1 py-3">
                  <NuxtLink v-if="hit.href" :to="hit.href" class="font-medium text-link hover:underline">{{ hit.title }}</NuxtLink>
                  <span v-else class="font-medium">{{ hit.title }}</span>
                  <span v-if="hit.ticketStatus" class="ml-2 text-xs text-muted-foreground">{{ t(`tickets.status.${hit.ticketStatus}`) }}</span>
                  <p v-if="hit.context" class="text-xs text-muted-foreground">{{ hit.context }}</p>
                  <details v-if="hit.text && hit.text.length > 280" :key="hit.text" class="group">
                    <summary class="cursor-pointer text-link">
                      {{ t('common.details') }}
                      <span class="block text-muted-foreground group-open:hidden">{{ hit.text.slice(0, 280) }}…</span>
                    </summary>
                    <p class="mt-2 whitespace-pre-wrap">{{ hit.text }}</p>
                  </details>
                  <p v-else-if="hit.text" class="text-muted-foreground">{{ hit.text }}</p>
                </li>
              </ul>
              <Button v-if="!selected && groups.length > 1 && group.hits.length > 3" size="sm" variant="outline" @click="selectSource(group.source)">
                {{ t('projectSearch.show', { count: group.hits.length }) }}
              </Button>
              <p v-if="group.limited" class="mt-2 text-xs text-muted-foreground">{{ t('projectSearch.limited') }}</p>
            </template>
          </section>
        </template>
      </template>
    </template>
  </div>
</template>
