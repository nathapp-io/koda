import { describe, expect, test } from '@jest/globals'
import { defineComponent, h, nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode } from '../helpers/mount-sfc'
import { i18nStub, uiStubs } from '../helpers/fleet-harness'
import type { ThreadDetailDto, ThreadWorktreeDto } from '~/lib/thread-types'

const thread = (over: Record<string, unknown> = {}): ThreadDetailDto => ({
  id: 't', kind: 'REPO', mode: 'full',
  repoId: 'r', baseRef: 'main', feature: 'f', title: 'title', createdById: 'u', runnerId: 'r',
  backend: { kind: 'native', model: 'x' }, status: 'ACTIVE', archivedAt: null, skills: [],
  maxCostUsd: '5', costUsd: '0', tokens: null, specPath: 'spec.md', pendingQuestion: null,
  session: null, lastActivityAt: '', createdAt: '', activeJob: null, sendRefusal: null,
  handoff: { plan: null, run: null },
  // pr-commands US-011/US-017: the detail always carries the pinned runner's PR capability.
  publishPrSupported: true, ...over,
})
const Switch = defineComponent({
  props: ['checked', 'id', 'disabled'],
  emits: ['update:checked'],
  setup(props, { attrs, emit }) { return () => h('button', { ...attrs, id: props.id, checked: props.checked, disabled: props.disabled, 'onUpdate:checked': (value: boolean) => emit('update:checked', value) }) },
})
/**
 * thread-grow-in-place US-014: the dialog publishes one worktree row, which carries the written paths and the PR it
 * would push to (thread-grow-in-place US-015: the thread row carries none of them any more).
 */
const worktree = (over: Partial<ThreadWorktreeDto> = {}): ThreadWorktreeDto => ({
  id: 'tw1', threadId: 't', repoId: 'r1', repo: 'acme/app',
  feature: 'f', baseRef: 'main', specPath: 'spec.md',
  writtenPaths: ['src/file.ts'], publishedSha: null, mocksAhead: false, mockSkipReason: null, uiMockGap: null, latestSpecUiImpact: null,
  specPublished: true, lastWrite: null, stale: false,
  prUrl: null, prNumber: null, prError: null, prReviewJobId: null, prReviewError: null,
  handoff: { plan: null, run: null },
  ...over,
})
const mount = (value: ThreadDetailDto, worktreeOver: Partial<ThreadWorktreeDto> = {}) => {
  const row = worktree(worktreeOver)
  return mountSfc(webFile('components', 'fleet', 'threads', 'ThreadPublishDialog.vue'), {
    props: { open: true, paths: row.writtenPaths, thread: value, worktree: row },
    components: { ...uiStubs, Switch },
    globals: { useI18n: () => i18nStub() },
  })
}
const click = (node: FakeNode | undefined) => { if (typeof node?.props.onClick === 'function') (node.props.onClick as () => void)() }

describe('US-011 ThreadPublishDialog', () => {
  test('reopening the dialog resets the PR switch to its default, not the last choice', async () => {
    const app = mount(thread())
    const toggle = () => app.one('[data-testid="thread-publish-open-pr"]')
    ;(toggle()?.props['onUpdate:checked'] as (value: boolean) => void)(true)
    await nextTick()
    expect(toggle()?.props.checked).toBe(true)
    app.setProps({ open: false })
    await nextTick()
    app.setProps({ open: true })
    await nextTick()
    expect(toggle()?.props.checked).toBe(false)
    app.unmount()
  })
  test('AC-1 REPO full renders the open PR switch, enabled and off', () => {
    const app = mount(thread())
    const toggle = app.one('[data-testid="thread-publish-open-pr"]')
    expect(toggle).toBeDefined()
    expect(toggle?.props.checked).toBe(false)
    expect(toggle?.props.disabled).toBe(false)
    app.unmount()
  })
  test('AC-2 REPO ask renders the switch off', () => {
    const app = mount(thread({ mode: 'ask' }))
    expect(app.one('[data-testid="thread-publish-open-pr"]')?.props.checked).toBe(false)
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
  test('AC-3 worktree with an existing PR starts the switch on', () => {
    const app = mount(thread(), { prUrl: 'https://github.com/acme/app/pull/7' })
    expect(app.one('[data-testid="thread-publish-open-pr"]')?.props.checked).toBe(true)
    app.unmount()
  })
  test('AC-4 existing PR uses the existing PR label key', () => {
    const app = mount(thread(), { prUrl: 'https://github.com/o/r/pull/1' })
    const label = app.one('[data-testid="thread-publish-open-pr-label"]')
    expect(label && app.textOf(label)).toContain('fleet.threads.handoff.publishDialog.openPrExisting')
    app.unmount()
  })
  // thread-grow-in-place US-014: the dialog opens for one worktree row, so the PR it says it would push to is that
  // row's — a thread whose other worktree opened a PR must not make this row claim one.
  test('US-014: the PR link and the existing-PR label follow the worktree row, not the thread row', () => {
    const mountRow = (threadValue: ThreadDetailDto, row: ThreadWorktreeDto) => mountSfc(
      webFile('components', 'fleet', 'threads', 'ThreadPublishDialog.vue'),
      {
        props: { open: true, paths: row.writtenPaths, thread: threadValue, worktree: row },
        components: { ...uiStubs, Switch },
        globals: { useI18n: () => i18nStub() },
      },
    )

    const withoutRowPr = mountRow(thread(), worktree())
    expect(withoutRowPr.one('[data-testid="thread-publish-pr-link"]')).toBeUndefined()
    expect(withoutRowPr.textOf(withoutRowPr.one('[data-testid="thread-publish-open-pr-label"]') as FakeNode))
      .toContain('fleet.threads.handoff.publishDialog.openPr')

    const withRowPr = mountRow(thread(), worktree({ prUrl: 'https://github.com/o/r/pull/2', prNumber: 2 }))
    const link = withRowPr.one('[data-testid="thread-publish-pr-link"]')
    expect(link?.props.href).toBe('https://github.com/o/r/pull/2')
    expect(withRowPr.textOf(withRowPr.one('[data-testid="thread-publish-open-pr-label"]') as FakeNode))
      .toContain('fleet.threads.handoff.publishDialog.openPrExisting')
    withRowPr.unmount()
    withoutRowPr.unmount()
  })

  test('AC-2 confirm emits openPr false by default', () => {
    const app = mount(thread())
    click(app.one('[data-testid="thread-publish-confirm"]'))
    expect(app.emitted('confirm')).toEqual([[{ openPr: false }]])
    app.unmount()
  })
  test('AC-4 turning the switch on confirms openPr true', () => {
    const app = mount(thread())
    const update = app.one('[data-testid="thread-publish-open-pr"]')?.props['onUpdate:checked']
    expect(typeof update).toBe('function')
    if (typeof update === 'function') (update as (value: boolean) => void)(true)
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

  // pr-commands US-017 (PUBLISH-ENH-3): the switch follows the pinned runner's `publishPrSupported`, so a thread on a
  // runner that cannot open a draft PR does not start on it — and the dialog says why instead of silently differing.
  test('AC-11: a runner that supports PR publishing starts the switch off', () => {
    const app = mount(thread({ publishPrSupported: true }))
    const toggle = app.one('[data-testid="thread-publish-open-pr"]')
    expect(toggle).toBeDefined()
    expect(toggle?.props.checked).toBe(false)
    expect(toggle?.props.disabled).toBe(false)
    expect(app.one('[data-testid="thread-publish-open-pr-reason"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-12: an outdated runner renders the switch off, disabled and with the reason', () => {
    const app = mount(thread({ publishPrSupported: false }))
    const toggle = app.one('[data-testid="thread-publish-open-pr"]')
    expect(toggle).toBeDefined()
    expect(toggle?.props.checked).toBe(false)
    expect(toggle?.props.disabled).toBe(true)
    const reason = app.one('[data-testid="thread-publish-open-pr-reason"]')
    expect(reason).toBeDefined()
    expect(reason ? app.textOf(reason) : '').toContain('fleet.threads.handoff.publishDialog.openPrUnsupported')
    app.unmount()
  })

  test('AC-12: an unsupported runner confirms with openPr false even though the mode allows one', () => {
    const app = mount(thread({ publishPrSupported: false }))
    click(app.one('[data-testid="thread-publish-confirm"]'))
    expect(app.emitted('confirm')).toEqual([[{ openPr: false }]])
    app.unmount()
  })

  test('AC-12: a thread with no pinned runner (null capability) does not default the switch on', () => {
    const app = mount(thread({ publishPrSupported: null }))
    const toggle = app.one('[data-testid="thread-publish-open-pr"]')
    expect(toggle?.props.checked).toBe(false)
    expect(toggle?.props.disabled).toBe(true)
    app.unmount()
  })

  // branch fix B8: `null` is "no runner pinned", not "an outdated runner" — the reason must say which, so the person
  // is not told a version they cannot update is the problem.
  test('AC-12: an unpinned thread (null capability) gives its own reason, not the outdated-runner one', () => {
    const app = mount(thread({ publishPrSupported: null }))
    const reason = app.one('[data-testid="thread-publish-open-pr-reason"]')
    expect(reason).toBeDefined()
    expect(reason ? app.textOf(reason) : '').toContain('fleet.threads.handoff.publishDialog.openPrNoRunner')
    expect(reason ? app.textOf(reason) : '').not.toContain('fleet.threads.handoff.publishDialog.openPrUnsupported')
    app.unmount()
  })

  test('AC-6: losing capability turns off and disables switch under an open dialog', async () => {
    const app = mount(thread({ publishPrSupported: true }), { prUrl: 'https://github.com/acme/app/pull/7' })
    expect(app.one('[data-testid="thread-publish-open-pr"]')?.props.checked).toBe(true)
    app.setProps({ thread: thread({ publishPrSupported: false }) })
    await nextTick()
    expect(app.one('[data-testid="thread-publish-open-pr"]')?.props.checked).toBe(false)
    expect(app.one('[data-testid="thread-publish-open-pr"]')?.props.disabled).toBe(true)
    app.unmount()
  })

  /**
   * branch fix B6: a PROJECT worktree published from an `ask` or `full` turn opens a draft PR just as a REPO thread's
   * does, so the switch is offered for it too rather than confirming `openPr: false` for every PROJECT publish.
   */
  test('B6: a PROJECT worktree in full mode can turn on the open PR switch and confirm openPr true', () => {
    const app = mount(thread({ kind: 'PROJECT', mode: 'full' }))
    const toggle = app.one('[data-testid="thread-publish-open-pr"]')
    expect(toggle).toBeDefined()
    expect(toggle?.props.checked).toBe(false)
    expect(toggle?.props.disabled).toBe(false)
    const update = toggle?.props['onUpdate:checked']
    if (typeof update === 'function') (update as (value: boolean) => void)(true)
    click(app.one('[data-testid="thread-publish-confirm"]'))
    expect(app.emitted('confirm')).toEqual([[{ openPr: true }]])
    app.unmount()
  })

  test('B6: a PROJECT worktree in ask mode can turn on the switch and confirm openPr true', () => {
    const app = mount(thread({ kind: 'PROJECT', mode: 'ask' }))
    const toggle = app.one('[data-testid="thread-publish-open-pr"]')
    expect(toggle?.props.checked).toBe(false)
    const update = toggle?.props['onUpdate:checked']
    if (typeof update === 'function') (update as (value: boolean) => void)(true)
    click(app.one('[data-testid="thread-publish-confirm"]'))
    expect(app.emitted('confirm')).toEqual([[{ openPr: true }]])
    app.unmount()
  })

  test('B6: a PROJECT worktree in read mode renders no switch and confirms openPr false', () => {
    const app = mount(thread({ kind: 'PROJECT', mode: 'read' }))
    expect(app.one('[data-testid="thread-publish-open-pr"]')).toBeUndefined()
    click(app.one('[data-testid="thread-publish-confirm"]'))
    expect(app.emitted('confirm')).toEqual([[{ openPr: false }]])
    app.unmount()
  })

  test('B6: a PROJECT worktree on a runner without the PR capability keeps the switch locked off', () => {
    const app = mount(thread({ kind: 'PROJECT', mode: 'full', publishPrSupported: false }))
    const toggle = app.one('[data-testid="thread-publish-open-pr"]')
    expect(toggle?.props.checked).toBe(false)
    expect(toggle?.props.disabled).toBe(true)
    click(app.one('[data-testid="thread-publish-confirm"]'))
    expect(app.emitted('confirm')).toEqual([[{ openPr: false }]])
    app.unmount()
  })

  test('B6: a WORKSPACE thread never offers the PR switch', () => {
    const app = mount(thread({ kind: 'WORKSPACE', mode: 'full' }))
    expect(app.one('[data-testid="thread-publish-open-pr"]')).toBeUndefined()
    app.unmount()
  })
})
