import { computed, ref, watch, type Ref } from 'vue'
import { apiPath } from '~/lib/api-path'
import { parseTicketRefQuery } from '~/lib/palette-tickets'
import type { PermissionSet } from '~/lib/permissions'
import type { MemoryResponse } from '~/composables/useMemory'

const grants = {
  documents: 'kb.search',
  repositories: 'fleet.knowledge.read',
  memory: 'memory.read',
  code: 'codeintel.read',
  tickets: 'ticket.read',
}
export type SearchSource = keyof typeof grants
const sources = Object.keys(grants) as SearchSource[]
const limit = 20

interface Hit {
  title: string
  context?: string
  text?: string
  href?: string
  ticketStatus?: string
}
interface Result {
  hits: Hit[]
  limited?: boolean
  lexicalOnly?: boolean
  unindexed?: boolean
  disabled?: boolean
}
interface Group extends Result {
  source: SearchSource
  state: 'loading' | 'ready' | 'failed' | 'denied'
}
interface DocumentHit { source: string; sourceId: string; content: string }
interface RepoHit { owner: string; name: string; path: string; title: string; headingPath: string; snippet: string; abstract: string }
interface SymbolHit { id: string; name: string; file: string; signature?: string }
interface TicketHit { ref: string; title: string; status: string }

function statusOf(err: unknown) {
  return err && typeof err === 'object' && 'status' in err ? err.status : undefined
}

/** One instance per project page. Each request owns its group, so a superseded response
 * can only change the detached group it started with, never the current results. */
export function useProjectSearch(slug: string, permissions: Ref<PermissionSet>) {
  const { $api } = useApi()
  const allowed = computed(() => sources.filter(source => permissions.value.has(grants[source])))
  const groups = ref<Group[]>([])
  const submitted = ref('')
  const project = encodeURIComponent(slug)

  function clear() {
    groups.value = []
    submitted.value = ''
  }
  watch(allowed, clear, { flush: 'sync' })

  async function lookup(source: SearchSource, q: string): Promise<Result> {
    switch (source) {
      case 'documents': {
        // The KB also ranks ticket and code chunks. Only the dedicated, separately
        // authorized endpoints below supply those groups.
        const { results } = await $api.post<{ results: DocumentHit[] }>(apiPath`/projects/${slug}/kb/search`, { query: q, limit })
        return {
          limited: results.length >= limit,
          hits: results.filter(row => row.source === 'doc' || row.source === 'manual')
            .map(row => ({ title: row.sourceId || row.content.slice(0, 80), text: row.content })),
        }
      }
      case 'repositories': {
        type RepoResult = { hits: RepoHit[]; empty: boolean; lexicalOnly: boolean }
        let result: RepoResult
        try {
          result = await $api.post<RepoResult>(apiPath`/projects/${slug}/knowledge/search`, { query: q, source: 'docs', limit })
        } catch (err) {
          // Both a disabled index and a temporary store outage return 409.
          if (statusOf(err) !== 409) throw err
          const state = await $api.get<{ enabled: boolean }>(apiPath`/projects/${slug}/knowledge/repos`)
          if (state.enabled === false) return { hits: [], disabled: true }
          throw err
        }
        return {
          unindexed: result.empty, lexicalOnly: result.lexicalOnly, limited: result.hits.length >= limit,
          hits: result.hits.map(row => ({
            title: row.headingPath || row.title || row.path,
            context: `${row.owner}/${row.name} · ${row.path}`, text: row.snippet || row.abstract,
          })),
        }
      }
      case 'memory': {
        const result = await $api.get<MemoryResponse>(apiPath`/projects/${slug}/memory`, {
          query: { text: q, scope: 'project', excludePredicate: 'status', status: 'active', size: limit },
        })
        return {
          limited: result.hasNext,
          hits: result.records.map(row => ({
            title: row.object, text: row.description,
            context: [row.ticketRef ?? (row.subject.startsWith('ticket:') ? '' : row.subject), row.predicate].filter(Boolean).join(' · '),
            href: row.ticketRef && permissions.value.has(grants.tickets) ? `/${project}/tickets/${encodeURIComponent(row.ticketRef)}` : undefined,
          })),
        }
      }
      case 'code': {
        const result = await $api.get<{ items: SymbolHit[]; total: number }>('/code-intel/symbols', {
          query: { projectSlug: slug, q, limit },
        })
        return {
          limited: result.total > result.items.length,
          hits: result.items.map(row => ({
            title: row.name, context: row.file, text: row.signature,
            href: `/${project}/code-intel?q=${encodeURIComponent(q)}&symbol=${encodeURIComponent(row.id)}`,
          })),
        }
      }
      case 'tickets': {
        const ticket = (row: TicketHit): Hit => ({
          title: `${row.ref} ${row.title}`, ticketStatus: row.status,
          href: `/${project}/tickets/${encodeURIComponent(row.ref)}`,
        })
        const parsed = parseTicketRefQuery(q)
        if (parsed) {
          const reference = `${parsed.key}-${parsed.number}`
          try {
            return { hits: [ticket(await $api.get<TicketHit>(apiPath`/projects/${slug}/tickets/${reference}`))] }
          } catch (err) {
            if (statusOf(err) !== 404) throw err
          }
        }
        const result = await $api.get<{ records: TicketHit[]; hasNext: boolean }>(apiPath`/projects/${slug}/tickets`, {
          query: { search: q, size: limit },
        })
        return { limited: result.hasNext, hits: result.records.map(ticket) }
      }
    }
  }

  async function load(group: Group) {
    if (!groups.value.includes(group) || !allowed.value.includes(group.source)) return
    group.state = 'loading'
    try {
      const result = await lookup(group.source, submitted.value)
      Object.assign(group, result, { state: 'ready' })
    } catch (err) {
      group.state = statusOf(err) === 403 ? 'denied' : 'failed'
    }
  }

  function search(value: string) {
    clear()
    const q = value.trim()
    if (!q || q.length > 100 || !allowed.value.length) return
    submitted.value = q
    groups.value = allowed.value.map(source => ({ source, state: 'loading', hits: [] }))
    for (const group of groups.value) void load(group)
  }

  function retry(group: Group) {
    if (group.state === 'failed') void load(group)
  }

  return { allowed, groups, submitted, search, retry }
}
