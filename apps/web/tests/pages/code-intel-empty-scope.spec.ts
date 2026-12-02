import { describe, expect, jest, test } from '@jest/globals'
import { computed, nextTick, ref } from 'vue'
import { mountSfc, webFile, type FakeNode, type Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { formatDateTime } from '../../lib/format-date-time'

// R3-42: an empty search says what was searched and what the results cover.
const page = webFile('pages', '[project]', 'code-intel.vue')

async function searchFor(query: string): Promise<Mounted> {
  const get = jest.fn(async (path: string) => path === '/code-intel/status' ? { symbolCount: 0, repos: [] } : { items: [], total: 0 })
  const app = mountSfc(page, {
    components: uiStubs,
    globals: {
      computed, ref, nextTick, definePageMeta: () => undefined,
      useRoute: () => ({ params: { project: 'web' } }),
      useI18n: () => enI18n(),
      useApi: () => ({ $api: { get } }),
      useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
      apiPath: (parts: TemplateStringsArray, ...values: string[]) => parts.reduce((s, p, i) => s + p + (values[i] ?? ''), ''),
      extractApiError: String,
    },
  })
  const input = app.find('[data-stub="input"]')[0]
  ;(input.props['onUpdate:modelValue'] as (value: string) => void)(query)
  await nextTick()
  const button = app.find('[data-stub="button"]').find(node => app.textOf(node).includes('Search')) as FakeNode
  await (button.props.onClick as () => Promise<void>)()
  for (let i = 0; i < 4; i += 1) {
    await new Promise(resolve => setImmediate(resolve))
    await nextTick()
  }
  return app
}

describe('Code Intel empty search (R3-42)', () => {
  test('names the query that found nothing in this project', async () => {
    const app = await searchFor('negate')
    expect(app.text()).toContain('No symbols match "negate" in this project.')
    app.unmount()
  })

  test('requests project index status and renders repo metadata for an empty result set', async () => {
    const calls: Array<{ path: string; opts?: { query?: Record<string, string> } }> = []
    const status = { symbolCount: 12, repos: [{ repoId: 'r1', symbolCount: 12, lastIndexedAt: '2026-12-01T09:12:00.000Z', commitHash: 'abc' }] }
    const app = mountSfc(page, {
      components: uiStubs,
      globals: {
        computed, ref, nextTick, definePageMeta: () => undefined,
        useRoute: () => ({ params: { project: 'web' } }),
        useI18n: () => enI18n(),
        useApi: () => ({ $api: { get: async (path: string, opts?: { query?: Record<string, string> }) => { calls.push({ path, opts }); return path === '/code-intel/status' ? status : { items: [], total: 0 } } } }),
        useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
        apiPath: (parts: TemplateStringsArray, ...values: string[]) => parts.reduce((s, p, i) => s + p + (values[i] ?? ''), ''),
        extractApiError: String,
      },
    })
    const input = app.find('[data-stub="input"]')[0]
    ;(input.props['onUpdate:modelValue'] as (value: string) => void)('absent')
    await nextTick()
    const button = app.find('[data-stub="button"]').find(node => app.textOf(node).includes('Search')) as FakeNode
    await (button.props.onClick as () => Promise<void>)()
    await nextTick()
    expect(calls).toContainEqual({ path: '/code-intel/status', opts: { query: { projectSlug: 'web' } } })
    expect(app.text()).toContain('r1')
    expect(app.text()).toContain('12')
    // B5: the timestamp renders through the shared localized formatter, never as raw ISO text.
    const formatted = formatDateTime('2026-12-01T09:12:00.000Z', undefined).replace(/\s+/g, ' ')
    expect(app.text()).toContain(formatted)
    expect(app.text()).not.toContain('2026-12-01T09:12:00.000Z')
    app.unmount()
  })

  test('status failure preserves the original search empty text without a toast', async () => {
    const toast = { error: jest.fn(), success: jest.fn() }
    const app = mountSfc(page, {
      components: uiStubs,
      globals: {
        computed, ref, nextTick, definePageMeta: () => undefined,
        useRoute: () => ({ params: { project: 'web' } }), useI18n: () => enI18n(),
        useApi: () => ({ $api: { get: async (path: string) => { if (path === '/code-intel/status') throw new Error('offline'); return { items: [], total: 0 } } } }),
        useAppToast: () => toast,
        apiPath: (parts: TemplateStringsArray, ...values: string[]) => parts.reduce((s, p, i) => s + p + (values[i] ?? ''), ''),
        extractApiError: String,
      },
    })
    const input = app.find('[data-stub="input"]')[0]
    ;(input.props['onUpdate:modelValue'] as (value: string) => void)('absent')
    await nextTick()
    const button = app.find('[data-stub="button"]').find(node => app.textOf(node).includes('Search')) as FakeNode
    await (button.props.onClick as () => Promise<void>)()
    expect(app.text()).toContain('No symbols match "absent" in this project.')
    expect(toast.error).not.toHaveBeenCalled()
    app.unmount()
  })

  test('says not indexed when status has no repositories', async () => {
    const app = mountSfc(page, {
      components: uiStubs,
      globals: {
        computed, ref, nextTick, definePageMeta: () => undefined,
        useRoute: () => ({ params: { project: 'web' } }), useI18n: () => enI18n(),
        useApi: () => ({ $api: { get: async (path: string) => path === '/code-intel/status' ? { symbolCount: 0, repos: [] } : { items: [], total: 0 } } }),
        useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
        apiPath: (parts: TemplateStringsArray, ...values: string[]) => parts.reduce((s, p, i) => s + p + (values[i] ?? ''), ''),
        extractApiError: String,
      },
    })
    const input = app.find('[data-stub="input"]')[0]
    ;(input.props['onUpdate:modelValue'] as (value: string) => void)('absent')
    await nextTick()
    const button = app.find('[data-stub="button"]').find(node => app.textOf(node).includes('Search')) as FakeNode
    await (button.props.onClick as () => Promise<void>)()
    expect(app.text()).toContain('No repositories are indexed yet.')
    app.unmount()
  })

  test('says which symbols the search covers and that new ones wait for an index', async () => {
    const app = await searchFor('negate')
    const hint = app.one('[data-testid="code-intel-empty-hint"]')
    expect(hint).toBeDefined()
    expect(app.textOf(hint as FakeNode)).toContain('indexed commits')
    app.unmount()
  })
})
