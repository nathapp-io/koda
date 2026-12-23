import { afterEach, describe, expect, test } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { anchor, comment } from '../helpers/mock-comment-fixtures'
import { markdownStub } from '../helpers/thread-markdown-stub'

const listFile = webFile('components', 'fleet', 'mocks', 'MockCommentList.vue')

let app: Mounted | null = null
afterEach(() => { app?.unmount(); app = null })

function mountList(props: Record<string, unknown> = {}) {
  const mounted = mountSfc(listFile, {
    props: {
      comments: [], numberOf: new Map(), missingIds: new Set(), version: 2, hotId: null, canComment: true,
      userId: 'u1', slug: 'acme', tab: 'open', replyDrafts: {}, editDrafts: {}, ...props,
    },
    globals: { useI18n: enI18n },
    components: { ...uiStubs },
    alias: { '~/lib/thread-markdown': markdownStub },
  })
  app = mounted
  return mounted
}

const item = (mounted: Mounted, id: string): FakeNode => {
  const node = mounted.one(`[data-testid="mock-comment-${id}"]`)
  if (!node) throw new Error(`not rendered: ${id}`)
  return node
}
const has = (mounted: Mounted, id: string, testid: string): boolean =>
  mounted.find(`[data-testid="${testid}"]`, item(mounted, id)).length > 0
const bodyOf = (mounted: Mounted, id: string): FakeNode =>
  mounted.find('[data-testid="mock-comment-body"]', item(mounted, id))[0] as FakeNode
const press = (mounted: Mounted, testid: string, scope?: FakeNode): void => {
  const node = mounted.find(`[data-testid="${testid}"]`, scope)[0]
  ;(node?.props.onClick as (event: unknown) => void)({ stopPropagation: () => undefined })
}
const ids = (mounted: Mounted): string[] => mounted.find('li')
  .map(node => String(node.props['data-testid']).replace('mock-comment-', ''))

describe('MockCommentList', () => {
  test('lists open comments as a list, numbered as their pins, and resolved ones under Resolved', () => {
    const comments = [comment('c1'), comment('c2', { resolvedAt: '2026-12-23T00:00:00.000Z' }), comment('c3')]
    const numberOf = new Map([['c1', 1], ['c3', 2]])
    const mounted = mountList({ comments, numberOf })
    expect(mounted.find('ul')).toHaveLength(1)
    expect(ids(mounted)).toEqual(['c1', 'c3'])
    expect(mounted.textOf(mounted.find('[data-testid="mock-comment-number"]', item(mounted, 'c3'))[0] as FakeNode)).toBe('2')
  })

  test('shows only resolved comments on the Resolved tab', () => {
    const comments = [comment('c1'), comment('c2', { resolvedAt: '2026-12-23T00:00:00.000Z' })]
    expect(ids(mountList({ comments, tab: 'resolved' }))).toEqual(['c2'])
  })

  test('each comment has a button, and clicking the comment selects it', () => {
    const mounted = mountList({ comments: [comment('c1')], hotId: 'c1' })
    expect(mounted.find('[data-testid="mock-comment-select"]', item(mounted, 'c1'))[0]?.tag).toBe('button')
    ;(item(mounted, 'c1').props.onClick as () => void)()
    expect(mounted.emitted('select')).toEqual([['c1']])
  })

  test('moves a missing comment of another version under "From earlier versions" with a link to it', () => {
    const comments = [comment('old', { version: 1 }), comment('here'), comment('placed', { version: 1 })]
    const mounted = mountList({ comments, missingIds: new Set(['old']) })
    expect(ids(mounted)).toEqual(['here', 'placed', 'earlier', 'old'])
    expect(mounted.text()).toContain('From earlier versions')
    press(mounted, 'mock-comment-goto', item(mounted, 'old'))
    expect(mounted.emitted('version')).toEqual([[1]])
    expect(has(mounted, 'placed', 'mock-comment-goto')).toBe(false)
  })

  test('keeps a missing comment of the shown version in the main list', () => {
    const mounted = mountList({ comments: [comment('c1')], missingIds: new Set(['c1']) })
    expect(ids(mounted)).toEqual(['c1'])
    expect(mounted.text()).not.toContain('From earlier versions')
  })

  test('renders a body through the thread Markdown, showing what that would drop entirely as text', () => {
    const evil = '<img src=x onerror=alert(1)>'
    const mounted = mountList({ comments: [comment('c1', { body: evil }), comment('c2', { body: '- a\n- b' })] })
    expect(bodyOf(mounted, 'c1').props.innerHTML).toBeUndefined()
    expect(mounted.textOf(bodyOf(mounted, 'c1'))).toBe(evil)
    expect(bodyOf(mounted, 'c2').props.innerHTML).toBe('<ul><li>a</li><li>b</li></ul>')
  })

  test('never puts the author or the anchor text into HTML, and quotes what comes from the mock', () => {
    const mounted = mountList({
      comments: [comment('c1', { author: { type: 'USER', id: 'u2', name: '<b>KL</b>' }, anchor: anchor({ text: '<i>Go</i>' }) })],
    })
    expect(mounted.text()).toContain('<b>KL</b>')
    expect(mounted.text()).toContain('"button: <i>Go</i>"')
    const html = mounted.find('div').map(node => String(node.props.innerHTML ?? '')).join('')
    expect(html).not.toContain('Go')
    expect(html).not.toContain('KL')
  })

  test('names the comment button by what it shows and describes it with the author', () => {
    const mounted = mountList({ comments: [comment('c1', { version: 1 })], numberOf: new Map([['c1', 3]]) })
    const button = mounted.find('[data-testid="mock-comment-select"]')[0] as FakeNode
    expect(button.props['aria-label']).toBeUndefined()
    expect(mounted.textOf(button)).toContain('3')
    expect(mounted.textOf(button)).toContain('v1')
    const description = mounted.one(`[id="${String(button.props['aria-describedby'])}"]`) as FakeNode
    expect(mounted.textOf(description)).toBe('Comment by Mei on "button: Archive"')
  })

  test('moves a missing comment of a later version under "From later versions" with a link to it', () => {
    const comments = [comment('new', { version: 3 }), comment('old', { version: 1 }), comment('here')]
    const mounted = mountList({ comments, missingIds: new Set(['new', 'old']) })
    expect(ids(mounted)).toEqual(['here', 'earlier', 'old', 'later', 'new'])
    expect(mounted.text()).toContain('From later versions (1)')
    press(mounted, 'mock-comment-goto', item(mounted, 'new'))
    expect(mounted.emitted('version')).toEqual([[3]])
  })

  test('shows "waiting for approval" in place of "sent" on a pending comment', () => {
    const mounted = mountList({ comments: [comment('c1', { pendingSend: true })] })
    expect(mounted.textOf(item(mounted, 'c1'))).toContain('waiting for approval')
  })

  test('a reply box under a comment submits for that comment', async () => {
    const mounted = mountList({ comments: [comment('c1')] })
    press(mounted, 'mock-comment-reply', item(mounted, 'c1'))
    expect(mounted.emitted('reply-draft')).toEqual([['c1', '']])
    mounted.setProps({ replyDrafts: { c1: 'yes' } })
    await nextTick()
    press(mounted, 'mock-reply-submit', item(mounted, 'c1'))
    expect(mounted.emitted('submit-reply')).toEqual([['c1']])
  })

  test('a deleted comment with replies says "deleted" and offers no writes of its own', () => {
    const reply = comment('r1', { parentId: 'c1', anchor: null })
    const mounted = mountList({ comments: [comment('c1', { deleted: true, body: '', anchor: null, replies: [reply] })] })
    expect(mounted.textOf(bodyOf(mounted, 'c1'))).toBe('deleted')
    expect(has(mounted, 'c1', 'mock-comment-resolve')).toBe(false)
    expect(has(mounted, 'c1', 'mock-comment-reply')).toBe(false)
    expect(mounted.find('[data-testid="mock-comment-body"]', item(mounted, 'c1'))[1]?.props.innerHTML).toBe('<p>body of r1</p>')
  })

  test('only the author sees Edit and Delete; anyone who may comment sees Resolve', () => {
    const theirs = comment('c2', { author: { type: 'USER', id: 'u2', name: 'KL' } })
    const agent = comment('c3', { author: { type: 'AGENT', id: 'u1', name: 'Agent' } })
    const mounted = mountList({ comments: [comment('c1'), theirs, agent] })
    expect([has(mounted, 'c1', 'mock-comment-edit'), has(mounted, 'c1', 'mock-comment-delete')]).toEqual([true, true])
    for (const id of ['c2', 'c3']) {
      expect([has(mounted, id, 'mock-comment-edit'), has(mounted, id, 'mock-comment-delete')]).toEqual([false, false])
      expect(has(mounted, id, 'mock-comment-resolve')).toBe(true)
    }
    press(mounted, 'mock-comment-resolve', item(mounted, 'c2'))
    expect(mounted.emitted('resolve')).toEqual([['c2', true]])
  })

  test('hides every write control without mock.comment', () => {
    const reply = comment('r1', { parentId: 'c1' })
    const mounted = mountList({ comments: [comment('c1', { replies: [reply] })], canComment: false, replyDrafts: { c1: 'x' } })
    for (const testid of ['mock-comment-edit', 'mock-comment-delete', 'mock-comment-resolve', 'mock-comment-reply', 'mock-reply-submit']) {
      expect(mounted.find(`[data-testid="${testid}"]`)).toHaveLength(0)
    }
    expect(mounted.find('textarea')).toHaveLength(0)
    expect(mounted.find('[data-stub="textarea"]')).toHaveLength(0)
  })

  test('marks a sent comment', () => {
    const mounted = mountList({ comments: [comment('c1', { sentAt: '2026-12-23T00:00:00.000Z' })] })
    expect(mounted.textOf(item(mounted, 'c1'))).toContain('sent')
  })
})
