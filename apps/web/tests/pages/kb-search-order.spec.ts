import { describe, expect, jest, test } from '@jest/globals'
import { computed, h, nextTick, ref } from 'vue'
import { mountSfc, webFile, type FakeNode, type Mounted } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import type { ToastRecorder } from '../helpers/fleet-harness'

// US-005 (finding 28-01): a KB search answers one question, and only the newest question may put its
// answer on screen. A failure is not an empty result: it has its own inline state and a Retry.
const page = webFile('pages', '[project]', 'kb.vue')

interface KbHit {
  id: string
  source: string
  sourceId: string
  content: string
  score: number
  similarity: 'high' | 'medium' | 'low' | 'none'
  createdAt: string
}

const hit = (sourceId: string): KbHit => ({
  id: `doc-${sourceId}`,
  source: 'ticket',
  sourceId,
  content: `Matched ${sourceId}`,
  score: 0.9,
  similarity: 'high',
  createdAt: '2026-10-01T00:00:00.000Z',
})

/** One search answer whose single result is named after the query that found it. */
const answerFor = (label: string) => ({ verdict: 'possibly_related' as const, bestMatch: null, results: [hit(label)] })

/** A promise this test settles when it likes, so two searches can be answered out of order. */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** The result card, reduced to the result it came from — the page under test is the KB page itself. */
const resultCard = {
  name: 'StubKbResultCard',
  props: ['id', 'source', 'sourceId', 'content', 'score', 'similarity', 'createdAt'],
  setup(props: { sourceId: string; content: string }) {
    return () => h('x-kb-result-card', { 'data-stub': 'kb-result-card' }, `${props.sourceId} · ${props.content}`)
  },
}

const verdictBanner = {
  name: 'StubKbVerdictBanner',
  props: ['verdict', 'bestMatch'],
  setup: () => () => h('x-kb-verdict', { 'data-stub': 'kb-verdict' }),
}

interface KbMount {
  app: Mounted
  toasts: ToastRecorder
  /** Every submitted search query, in order. */
  queries: string[]
  settle: () => Promise<void>
}

/** Mounts the real KB page; `search` answers each submitted query however the test likes. */
function mountKb(search: (query: string) => Promise<unknown>): KbMount {
  const toasts = toastRecorder()
  const queries: string[] = []
  const post = jest.fn(async (_path: string, body: { query: string }) => {
    queries.push(body.query)
    return await search(body.query)
  })
  const app = mountSfc(page, {
    components: { ...uiStubs, KbResultCard: resultCard, KbVerdictBanner: verdictBanner },
    globals: {
      computed, ref, nextTick,
      definePageMeta: () => undefined,
      useRoute: () => ({ params: { project: 'acme' } }),
      useI18n: () => ({ ...enI18n(), locale: ref('en') }),
      useAppToast: () => toasts,
      useApi: () => ({ $api: { post, get: async () => ({ items: [] }), delete: async () => undefined } }),
      useAsyncData: () => ({ data: ref({ items: [] }), pending: ref(false), error: ref(null), refresh: async () => undefined }),
      useConfirm: () => ({ confirm: async () => true, settle: () => undefined, current: ref(null) }),
      // US-006: the page reads kb.optimize for its Optimize buttons.
      useProjectPermissions: () => projectPermissionsStub(['kb.optimize']),
    },
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await nextTick()
    }
  }
  return { app, toasts, queries, settle }
}

/** Types into the search box, the way a user does: the Input stub forwards `onUpdate:modelValue`. */
async function typeQuery(m: KbMount, query: string): Promise<void> {
  const input = m.app.one('[data-stub="input"]')
  expect(input).toBeDefined()
  ;((input as FakeNode).props['onUpdate:modelValue'] as (value: string) => void)(query)
  await nextTick()
}

/** The button the search form offers under `label`. */
const buttonLabeled = (m: KbMount, label: string): FakeNode | undefined =>
  m.app.find('[data-stub="button"]').find(node => m.app.textOf(node).includes(label))

/**
 * Submits the search box with Enter, the path a user takes between two quick questions (28-01) — the
 * busy button is disabled while a search runs, and Enter still fires the same handler. The submission
 * is not awaited: a search the test holds open never settles.
 */
async function search(m: KbMount, query: string): Promise<void> {
  await typeQuery(m, query)
  const input = m.app.one('[data-stub="input"]') as FakeNode
  const onKeyup = input.props.onKeyup as ((event: { key: string }) => unknown) | undefined
  expect(typeof onKeyup).toBe('function')
  void Promise.resolve(onKeyup?.({ key: 'enter' })).catch(() => undefined)
  await m.settle()
}

describe('KB search order (US-005)', () => {
  test('AC-6: a slower earlier answer does not replace the newer result', async () => {
    const slow = deferred<unknown>()
    const m = mountKb(async query => query === 'slow' ? await slow.promise : answerFor('fast-doc'))
    await search(m, 'slow')
    await search(m, 'fast')
    await m.settle()
    expect(m.app.text()).toContain('fast-doc')

    slow.resolve(answerFor('slow-doc'))
    await m.settle()

    expect(m.app.text()).toContain('fast-doc')
    expect(m.app.text()).not.toContain('slow-doc')
    m.app.unmount()
  })

  test('AC-7: an older search that rejects after a newer success toasts nothing and keeps the newer result', async () => {
    const slow = deferred<unknown>()
    const m = mountKb(async query => query === 'slow' ? await slow.promise : answerFor('fast-doc'))
    await search(m, 'slow')
    await search(m, 'fast')
    await m.settle()

    slow.reject(new Error('offline'))
    await m.settle()

    expect(m.toasts.errors).toEqual([])
    expect(m.app.text()).toContain('fast-doc')
    expect(m.app.text()).not.toContain('Search failed')
    m.app.unmount()
  })

  test('AC-8: the result card names the query it answers, even after the input is edited', async () => {
    const m = mountKb(async () => answerFor('slow-doc'))
    await search(m, 'slow')
    await m.settle()

    await typeQuery(m, 'edited-later')

    const label = m.app.one('[data-testid="kb-search-result-query"]')
    expect(label).toBeDefined()
    const text = m.app.textOf(label as FakeNode)
    expect(text).toContain('slow')
    expect(text).not.toContain('edited-later')
    m.app.unmount()
  })

  test('AC-14: an older search finishing leaves the newer one pending', async () => {
    const slow = deferred<unknown>()
    const fast = deferred<unknown>()
    const m = mountKb(async query => await (query === 'slow' ? slow.promise : fast.promise))
    await search(m, 'slow')
    await search(m, 'fast')

    slow.resolve(answerFor('slow-doc'))
    await m.settle()
    // The newer search is still in flight, so the page is still searching and shows no result.
    expect(buttonLabeled(m, 'Loading...')).toBeDefined()
    expect(m.app.text()).not.toContain('slow-doc')

    fast.resolve(answerFor('fast-doc'))
    await m.settle()
    expect(buttonLabeled(m, 'Loading...')).toBeUndefined()
    expect(m.app.text()).toContain('fast-doc')
    m.app.unmount()
  })

  test('AC-15: a failed search offers Retry instead of an empty-result message', async () => {
    const m = mountKb(async () => { throw new Error('offline') })
    await search(m, 'restore')
    await m.settle()

    const failed = m.app.one('[data-testid="kb-search-failed"]')
    expect(failed).toBeDefined()
    expect(m.app.textOf(failed as FakeNode)).toContain('Search failed')
    expect(buttonLabeled(m, 'Retry')).toBeDefined()
    expect(m.app.text()).not.toContain('No results found.')
    expect(m.app.text()).not.toContain("Search this project's knowledge")
    m.app.unmount()
  })

  test('the inline Retry repeats the query that failed, not the edited input text', async () => {
    let attempts = 0
    const m = mountKb(async () => {
      attempts += 1
      if (attempts === 1) throw new Error('offline')
      return answerFor('retried-doc')
    })
    await search(m, 'restore')
    await m.settle()
    expect(m.app.text()).toContain('Search failed')

    await typeQuery(m, 'something-else')
    const retry = m.app.one('[data-testid="kb-search-retry"]')
    expect(retry).toBeDefined()
    await ((retry as FakeNode).props.onClick as () => Promise<void>)()
    await m.settle()

    expect(m.queries).toEqual(['restore', 'restore'])
    expect(m.app.text()).toContain('retried-doc')
    expect(m.app.text()).not.toContain('Search failed')
    m.app.unmount()
  })
})
