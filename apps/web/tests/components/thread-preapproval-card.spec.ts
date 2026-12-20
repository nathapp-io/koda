import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as Vue from 'vue'
import { formatDateTime } from '~/lib/format-date-time'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, toastRecorder } from '../helpers/fleet-harness'
import type { ThreadDetailDto } from '~/lib/thread-types'

const thread = (overrides: Partial<ThreadDetailDto> = {}): ThreadDetailDto => ({
  id: 't1', kind: 'REPO', repoId: 'r1', baseRef: 'main', feature: 'f-min', title: 'Thread', createdById: 'u1',
  runnerId: null, backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: '5',
  costUsd: '0', tokens: null, specPath: '.nax/features/f-min/spec.md', pendingQuestion: null, session: null,
  lastActivityAt: '', createdAt: '', activeJob: null, sendRefusal: null,
  handoff: { plan: null, run: null }, preApproval: null, ...overrides,
})

async function mountCard(value: ThreadDetailDto, held = true) {
  const mounted = mountSfc(webFile('components', 'fleet', 'threads', 'ThreadPreApprovalCard.vue'), {
    props: { slug: 'web', thread: value },
    globals: { useI18n: () => enI18n(), useAppToast: () => toastRecorder(), useProjectPermissions: () => ({ permissions: { value: { has: () => held } } }) },
    alias: { '~/composables/useThreadPreApproval': { useThreadPreApproval: () => ({ set: async () => ({ kind: 'done' as const }), clear: async () => ({ kind: 'done' as const }) }) } },
    components: {
      Button: { template: '<button><slot /></button>' },
      Label: { template: '<label><slot /></label>' },
      Input: { template: '<input v-bind="$attrs" />' },
    },
  })
  await Vue.nextTick()
  return mounted
}

describe('ThreadPreApprovalCard', () => {
  test('AC-9: both locale JSON files define a non-empty pre-approval hint', () => {
    for (const locale of ['en', 'zh']) {
      const messages = JSON.parse(readFileSync(join(__dirname, `../../i18n/locales/${locale}.json`), 'utf8')) as {
        fleet: { flows: { preapproval: { hint: string } } }
      }
      expect(messages.fleet.flows.preapproval.hint.trim().length).toBeGreaterThan(0)
    }
  })
  test('AC-8: renders the explanatory cap hint next to the pre-approval input', async () => {
    const mounted = await mountCard(thread())
    expect(mounted.one('[data-testid="preapproval-cap-input"]')).toBeDefined()
    expect(mounted.text()).toContain('Flows the agent starts from this thread run without asking you')
    mounted.unmount()
  })

  test('AC-1, AC-2: displays Set and cap input on an authorized REPO thread without a tick', async () => {
    const mounted = await mountCard(thread())
    expect(mounted.text()).toContain('Set')
    expect(mounted.one('input')).not.toBeNull()
    mounted.unmount()
  })

  test('US-013 AC-1: renders no thread-costs element', async () => {
    const mounted = await mountCard(thread({ maxCostUsd: '5', costUsd: '1.25' }))
    expect(mounted.one('[data-testid="thread-costs"]')).toBeUndefined()
    mounted.unmount()
  })

  test('US-013 AC-2: renders no thread-costs-spending-cap element', async () => {
    const mounted = await mountCard(thread({ maxCostUsd: '5', costUsd: '1.25' }))
    expect(mounted.one('[data-testid="thread-costs-spending-cap"]')).toBeUndefined()
    expect(mounted.one('[data-testid="thread-costs-spending-cap-hint"]')).toBeUndefined()
    mounted.unmount()
  })

  test('US-013 AC-3: for an authorized viewer the auto-approve section renders as thread-preapproval', async () => {
    const mounted = await mountCard(thread())
    expect(mounted.one('[data-testid="thread-preapproval"]')).toBeDefined()
    mounted.unmount()
  })

  test('AC-3 (R3-26): without the permission there are no auto-approve controls and nothing left of Costs', async () => {
    const mounted = await mountCard(thread(), false)
    expect(mounted.one('[data-testid="preapproval-cap-input"]')).toBeUndefined()
    expect(mounted.one('[data-testid="thread-preapproval"]')).toBeUndefined()
    expect(mounted.one('[data-testid="thread-costs"]')).toBeUndefined()
    expect(mounted.one('[data-testid="thread-costs-spending-cap"]')).toBeUndefined()
    mounted.unmount()
  })

  test('US-013: the Costs panel is gone — only the auto-approve section and its hint render', async () => {
    const mounted = await mountCard(thread({ maxCostUsd: '5', costUsd: '1.25' }))
    const text = mounted.text()
    expect(text).not.toContain('Costs')
    expect(text).not.toContain('Thread spending cap')
    expect(text).not.toContain('$5')
    expect(text).not.toContain('$1.25')
    expect(text).toContain('Auto-approve flows under')
    expect(text).not.toContain('Thread pre-approval')
    expect(mounted.one('[data-testid="thread-costs-auto-approve"]')).toBeUndefined()
    expect(mounted.one('[data-testid="thread-preapproval-hint"]')).toBeDefined()
    mounted.unmount()
  })

  test('R3-26: a set auto-approve limit reads inline after its heading', async () => {
    const mounted = await mountCard(thread({ preApproval: { costCapUsd: '2.5', at: '2026-11-01T00:00:00.000Z' } } as Partial<ThreadDetailDto>))
    expect(mounted.text()).toContain('Auto-approve flows under $2.5')
    mounted.unmount()
  })

  // US-013: auto-approve stays REPO-only and live; the thread's own spending cap is no longer on this card.
  test('AC-4 (R3-26): an archived thread shows no auto-approve controls', async () => {
    const mounted = await mountCard(thread({ archivedAt: '2026-11-09T06:36:35.837Z' }))
    expect(mounted.one('[data-testid="thread-preapproval"]')).toBeUndefined()
    expect(mounted.one('[data-testid="thread-costs-spending-cap"]')).toBeUndefined()
    mounted.unmount()
  })

  test('AC-5 (R3-26): a PROJECT thread shows no auto-approve controls', async () => {
    const mounted = await mountCard(thread({ kind: 'PROJECT' }))
    expect(mounted.one('[data-testid="thread-preapproval"]')).toBeUndefined()
    expect(mounted.one('[data-testid="thread-costs-spending-cap"]')).toBeUndefined()
    mounted.unmount()
  })

  test('AC-1: displays exact cap and shared local set time with Clear, but no Set', async () => {
    const at = '2026-01-02T03:04:05.000Z'
    const mounted = await mountCard(thread({ preApproval: { userId: 'u1', at, costCapUsd: '3.0000' } }))
    expect(mounted.text()).toContain('$3.0000')
    expect(mounted.text()).toContain(formatDateTime(at, undefined))
    expect(mounted.text()).toContain('Clear')
    const button = mounted.one('button')
    expect(button).toBeDefined()
    expect(button ? mounted.textOf(button) : '').toBe('Clear')
    mounted.unmount()
  })

  test('#434: cap input is labelled and declares the API bounds', async () => {
    const mounted = await mountCard(thread())
    const input = mounted.one('input')
    expect(input?.props.id).toBe('thread-preapproval-cap')
    expect(mounted.find('label').some(n => n.props.for === 'thread-preapproval-cap')).toBe(true)
    expect(input?.props.min).toBe(0.0001)
    expect(input?.props.max).toBe(1000)
    expect(input?.props.step).toBe(0.0001)
    mounted.unmount()
  })
})
