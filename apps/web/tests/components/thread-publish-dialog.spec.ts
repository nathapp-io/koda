import { describe, expect, test } from '@jest/globals'
import { defineComponent, h, nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode } from '../helpers/mount-sfc'
import { i18nStub, uiStubs } from '../helpers/fleet-harness'
import type { ThreadDetailDto } from '~/lib/thread-types'

const thread = (over: Record<string, unknown> = {}): ThreadDetailDto => ({
  id: 't', kind: 'REPO', mode: 'full', prUrl: null, writtenPaths: ['src/file.ts'],
  repoId: 'r', baseRef: 'main', feature: 'f', title: 'title', createdById: 'u', runnerId: 'r',
  backend: { kind: 'native', model: 'x' }, status: 'ACTIVE', archivedAt: null, skills: [],
  maxCostUsd: '5', costUsd: '0', tokens: null, specPath: 'spec.md', pendingQuestion: null,
  session: null, lastActivityAt: '', createdAt: '', activeJob: null, sendRefusal: null,
  publishedSha: null, specPublished: true, lastWrite: null, handoff: { plan: null, run: null }, ...over,
})
const Switch = defineComponent({
  props: ['checked', 'id'],
  emits: ['update:checked'],
  setup(props, { attrs, emit }) { return () => h('button', { ...attrs, id: props.id, checked: props.checked, 'onUpdate:checked': (value: boolean) => emit('update:checked', value) }) },
})
const mount = (value: ThreadDetailDto) => mountSfc(webFile('components', 'fleet', 'threads', 'ThreadPublishDialog.vue'), {
  props: { open: true, paths: value.writtenPaths, thread: value },
  components: { ...uiStubs, Switch },
  globals: { useI18n: () => i18nStub() },
})
const click = (node: FakeNode | undefined) => { if (typeof node?.props.onClick === 'function') (node.props.onClick as () => void)() }

describe('US-011 ThreadPublishDialog', () => {
  test('AC-1 REPO full renders the enabled-by-default open PR switch', () => {
    const app = mount(thread())
    const toggle = app.one('[data-testid="thread-publish-open-pr"]')
    expect(toggle).toBeDefined()
    expect(toggle?.props.checked).toBe(true)
    app.unmount()
  })
  test('AC-2 REPO ask renders the switch on', () => {
    const app = mount(thread({ mode: 'ask' }))
    expect(app.one('[data-testid="thread-publish-open-pr"]')?.props.checked).toBe(true)
    app.unmount()
  })
  test('AC-3 REPO read renders no switch', () => {
    const app = mount(thread({ mode: 'read' }))
    expect(app.one('[data-testid="thread-publish-open-pr"]')).toBeUndefined()
    app.unmount()
  })
  test('AC-3 eligibility follows thread changes to read before confirm', async () => {
    const app = mount(thread({ mode: 'ask' }))
    app.setProps({ thread: thread({ mode: 'read' }) })
    await nextTick()
    expect(app.one('[data-testid="thread-publish-open-pr"]')).toBeUndefined()
    click(app.one('[data-testid="thread-publish-confirm"]'))
    expect(app.emitted('confirm')).toEqual([[{ openPr: false }]])
    app.unmount()
  })
  test('AC-4 existing PR uses the existing PR label key', () => {
    const app = mount(thread({ prUrl: 'https://github.com/o/r/pull/1' }))
    const label = app.one('[data-testid="thread-publish-open-pr-label"]')
    expect(label && app.textOf(label)).toContain('fleet.threads.handoff.publishDialog.openPrExisting')
    app.unmount()
  })
  test('AC-5 confirm emits openPr true by default', () => {
    const app = mount(thread())
    click(app.one('[data-testid="thread-publish-confirm"]'))
    expect(app.emitted('confirm')).toEqual([[{ openPr: true }]])
    app.unmount()
  })
  test('AC-6 confirm emits openPr false when switch is off', () => {
    const app = mount(thread())
    const toggle = app.one('[data-testid="thread-publish-open-pr"]')
    const update = toggle?.props['onUpdate:checked']
    if (typeof update === 'function') (update as (value: boolean) => void)(false)
    click(app.one('[data-testid="thread-publish-confirm"]'))
    expect(app.emitted('confirm')).toEqual([[{ openPr: false }]])
    app.unmount()
  })
  test('AC-7 read confirm emits openPr false', () => {
    const app = mount(thread({ mode: 'read' }))
    click(app.one('[data-testid="thread-publish-confirm"]'))
    expect(app.emitted('confirm')).toEqual([[{ openPr: false }]])
    app.unmount()
  })
})
