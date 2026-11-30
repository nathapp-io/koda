import { describe, expect, jest, test } from '@jest/globals'
import { computed, nextTick, ref } from 'vue'
import { mountSfc, webFile, type FakeNode, type Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'

// R3-42: an empty search says what was searched and what the results cover.
const page = webFile('pages', '[project]', 'code-intel.vue')

async function searchFor(query: string): Promise<Mounted> {
  const get = jest.fn(async () => ({ items: [], total: 0 }))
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

  test('says which symbols the search covers and that new ones wait for an index', async () => {
    const app = await searchFor('negate')
    const hint = app.one('[data-testid="code-intel-empty-hint"]')
    expect(hint).toBeDefined()
    expect(app.textOf(hint as FakeNode)).toContain('indexed commits')
    app.unmount()
  })
})
