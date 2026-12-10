import { describe, expect, test } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { ThreadDetailDto, ThreadDto } from '~/lib/thread-types'

const en = require('../../i18n/locales/en.json') as Record<string, unknown>
const zh = require('../../i18n/locales/zh.json') as Record<string, unknown>

function localeI18n(tree: Record<string, unknown>, locale: 'en' | 'zh' = 'en') {
  const lookup = (key: string): unknown => key.split('.').reduce<unknown>(
    (node, part) => (node as Record<string, unknown> | undefined)?.[part], tree,
  )
  return {
    locale: { value: locale },
    t: (key: string, named: Record<string, unknown> = {}): string => {
      const value = lookup(key)
      if (typeof value !== 'string') return key
      return value.replace(/\{(\w+)\}/g, (match, name: string) => name in named ? String(named[name]) : match)
    },
  }
}

const thread = (over: Partial<ThreadDto> = {}): ThreadDto => ({
  id: 'th1', kind: 'REPO', repoId: 'r1', baseRef: 'main', feature: 'cost-demo', title: 'Cost demo',
  createdById: 'u1', runnerId: 'rn1', backend: { kind: 'acp', agent: 'codex', model: 'gpt-6-luna' },
  status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: '5', costUsd: '0',
  tokens: { input: 24000, output: 10, cacheRead: 0, cacheWrite: 0 }, specPath: null,
  pendingQuestion: null, session: null, lastActivityAt: '2026-10-14T00:00:00.000Z',
  createdAt: '2026-10-14T00:00:00.000Z', activeJob: null, writtenPaths: [], publishedSha: null,
  specPublished: false, lastWrite: null, preApproval: null, ...over,
})

const detail = (over: Partial<ThreadDetailDto> = {}): ThreadDetailDto => ({
  ...thread({ estimatedCostUsd: '0.0424' }), sendRefusal: null,
  handoff: { plan: null, run: null }, ...over,
})

const headerFile = webFile('components', 'fleet', 'threads', 'ThreadHeader.vue')
const tableFile = webFile('components', 'fleet', 'threads', 'ThreadListTable.vue')
const settle = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve() }

function mountHeader(input: { locale?: 'en' | 'zh'; estimatedCostUsd?: string | null; includeEstimate?: boolean } = {}) {
  const payload: Partial<ThreadDetailDto> = { estimatedCostUsd: input.estimatedCostUsd ?? '0.0424' }
  const value = detail(payload)
  if (input.includeEstimate === false) delete value.estimatedCostUsd
  const app = mountSfc(headerFile, {
    props: { thread: value, runners: [] },
    globals: { useI18n: () => ({ ...localeI18n(input.locale === 'zh' ? zh : en, input.locale), }) },
  })
  const estimate = app.one('[data-testid="thread-cost-estimate"]')
  return { app, estimate, text: estimate ? app.textOf(estimate) : '', title: estimate?.props.title }
}

describe('thread estimate display', () => {
  test("AC-8/9: header shows localized estimate and the API-price hint", async () => {
    const m = mountHeader()
    await settle()
    expect(m.estimate).toBeDefined()
    expect(m.text).toBe('~$0.04 estimated')
    expect(m.title).toBe('Estimated at API prices from the tokens this agent reported. This agent does not report its own cost, so the estimate counts toward the cost cap.')
    m.app.unmount()
  })

  test("AC-10/11: header keeps the old Not metered fallback for an older payload", async () => {
    const m = mountHeader({ includeEstimate: false })
    await settle()
    expect(m.app.text()).toContain('Not metered')
    expect(m.estimate).toBeUndefined()
    m.app.unmount()
  })

  test("AC-12: list row shows its localized estimate", async () => {
    const app = mountSfc(tableFile, {
      props: { threads: [thread({ estimatedCostUsd: '0.0424' })], status: 'ACTIVE', nameOf: () => 'Alice', slug: 'acme' },
      components: { NuxtLink: { template: '<a><slot /></a>' } },
      globals: { useI18n: () => localeI18n(en) },
    })
    await settle()
    const estimate = app.one('[data-testid="thread-cost-estimate"]')
    expect(estimate).toBeDefined()
    if (estimate) expect(app.textOf(estimate)).toBe('~$0.04 estimated')
    expect(estimate?.props.title).toBe('Estimated at API prices from the tokens this agent reported. This agent does not report its own cost, so the estimate counts toward the cost cap.')
    app.unmount()
  })

  test("AC-13: header uses the real Chinese locale output", async () => {
    const m = mountHeader({ locale: 'zh' })
    await settle()
    expect(m.text).toBe('~$0.04（估算）')
    m.app.unmount()
  })
})
