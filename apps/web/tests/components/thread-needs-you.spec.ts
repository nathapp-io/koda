import { describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import type { ThreadDetailDto } from '~/lib/thread-types'
import type { NeedsYouItem } from '~/lib/thread-needs-you'

const file = webFile('components', 'fleet', 'threads', 'ThreadNeedsYou.vue')
const thread = { id: 't1', pendingQuestion: null, pendingActions: [], pendingApprovals: [] } as unknown as ThreadDetailDto
function mount(mode: 'section' | 'one', items: NeedsYouItem[]): Mounted {
  return mountSfc(file, {
    props: { slug: 'acme', thread, items, mode, canAnswer: true, isCreator: true, decide: async () => ({ ok: true }) },
    components: {
      ...uiStubs,
      ThreadQuestionCard: { props: ['question', 'canAnswer'], template: '<div data-testid="question-item">question</div>' },
      FleetThreadsThreadQuestionCard: { props: ['question', 'canAnswer'], template: '<div data-testid="question-item">question</div>' },
      ThreadReview: { props: ['actions', 'approvals', 'isCreator', 'canAnswer', 'decide'], template: '<div data-testid="review-item">review</div>' },
      FleetThreadsThreadReview: { props: ['actions', 'approvals', 'isCreator', 'canAnswer', 'decide'], template: '<div data-testid="review-item">review</div>' },
      NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
    },
    globals: { useI18n: () => enI18n() },
  })
}
const question: NeedsYouItem = { kind: 'question', question: { requestId: 'q1', text: 'Q?', expiresAt: '' } }
const review: NeedsYouItem = { kind: 'review', count: 1 }
const flow: NeedsYouItem = { kind: 'flow_questions', count: 2, flowId: 'flow-id' }
const click = (node: FakeNode): void => { (node.props.onClick as () => void)() }

describe('ThreadNeedsYou', () => {
  test('AC-5: section mode with no items renders nothing', () => {
    expect(mount('section', []).text()).toBe('')
  })
  test('AC-6: one mode with three items renders 1 of 3', () => {
    const app = mount('one', [question, review, flow])
    expect(app.text()).toContain('1 of 3')
  })
  test('AC-7: one mode with three items renders only the first item', () => {
    const app = mount('one', [question, review, flow])
    expect(app.find('[data-testid="question-item"]')).toHaveLength(1)
    expect(app.find('[data-testid="review-item"]')).toHaveLength(0)
  })
  test('AC-8: next moves one mode to 2 of 3', async () => {
    const app = mount('one', [question, review, flow])
    const next = app.one('[data-testid="needs-you-next"]')
    if (!next) throw new Error('next button missing')
    click(next)
    await Vue.nextTick()
    expect(app.text()).toContain('2 of 3')
    expect(app.find('[data-testid="review-item"]')).toHaveLength(1)
  })
  test('AC-9: flow questions link to /acme/flows/flow-id', () => {
    const app = mount('section', [flow])
    expect(app.find('a').some(link => link.props.href === '/acme/flows/flow-id')).toBe(true)
  })
  test('AC-10: first rendered item wrapper has needs-you-first id and tabindex -1', () => {
    const app = mount('section', [question])
    const wrapper = app.find('div').find(node => node.props.id === 'needs-you-first')
    expect(wrapper?.props.tabindex).toBe(-1)
  })
  test('AC-13: every en needsYou key has a non-empty zh value', () => {
    type JsonObject = Record<string, unknown>
    const root = join(__dirname, '../../i18n/locales')
    const en = JSON.parse(readFileSync(join(root, 'en.json'), 'utf8')) as JsonObject
    const zh = JSON.parse(readFileSync(join(root, 'zh.json'), 'utf8')) as JsonObject
    const nested = (value: unknown): JsonObject => value !== null && typeof value === 'object' ? value as JsonObject : {}
    const enNeedsYou = nested(nested(nested(en.fleet).threads).needsYou)
    const zhNeedsYou = nested(nested(nested(zh.fleet).threads).needsYou)
    const descend = (left: JsonObject, right: JsonObject): boolean => Object.entries(left).every(([key, value]) => {
      const translated = right[key]
      if (typeof value === 'string') return value.trim().length > 0 && typeof translated === 'string' && translated.trim().length > 0
      return value !== null && typeof value === 'object' && translated !== null && typeof translated === 'object'
        && descend(value as JsonObject, translated as JsonObject)
    })
    expect(Object.keys(enNeedsYou).length).toBeGreaterThan(0)
    expect(descend(enNeedsYou, zhNeedsYou)).toBe(true)
  })
})
