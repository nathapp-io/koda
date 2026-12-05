import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from '@jest/globals'
import { createI18n } from 'vue-i18n'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { ThreadTodoItem, ThreadTodos } from '~/lib/thread-types'

const localeMessages = Object.fromEntries(
  (['en', 'zh'] as const).map(locale => [locale, JSON.parse(readFileSync(join(__dirname, '../../i18n/locales', `${locale}.json`), 'utf-8'))]),
)

function realI18n(locale: 'en' | 'zh') {
  const i18n = createI18n({ legacy: false, locale, fallbackLocale: 'en', messages: localeMessages, missingWarn: false, fallbackWarn: false })
  return { useI18n: () => ({ t: (key: string, params?: Record<string, unknown>) => i18n.global.t(key, params ?? {}) }) }
}

const items: ThreadTodoItem[] = [
  { text: 'a', status: 'completed' },
  { text: 'b', status: 'in_progress' },
  { text: 'c', status: 'pending' },
]
const todos = (list: ThreadTodoItem[]): ThreadTodos => ({ items: list, source: 'tool', updatedAt: '2026-12-05T08:00:00.000Z' })
const file = webFile('components', 'fleet', 'threads', 'ThreadTodoPanel.vue')

async function mount(initial: ThreadTodos | null | undefined, locale: 'en' | 'zh' = 'en') {
  const app = mountSfc(file, { props: { todos: initial }, globals: realI18n(locale) })
  await nextTick()
  return app
}

describe('ThreadTodoPanel', () => {
  test('renders nothing for null todos', async () => {
    const app = await mount(null)
    expect(app.one('[data-testid="thread-todo-panel"]')).toBeUndefined()
    app.unmount()
  })

  test('renders nothing for an empty list', async () => {
    const app = await mount(todos([]))
    expect(app.one('[data-testid="thread-todo-panel"]')).toBeUndefined()
    app.unmount()
  })

  test('shows translated progress, expanded state, ordered items and accessible status markers', async () => {
    const app = await mount(todos(items))
    const toggle = app.one('[data-testid="thread-todo-toggle"]')
    expect(toggle && app.textOf(toggle)).toBe('Todo 1/3 done')
    expect(toggle?.props['aria-expanded']).toBe('true')
    const rendered = app.find('[data-testid="thread-todo-item"]')
    expect(rendered.map(item => item.props['data-status'])).toEqual(['completed', 'in_progress', 'pending'])
    expect(app.textOf(rendered[1])).toContain('▸')
    expect(app.textOf(rendered[1])).toContain('In progress')
    const markers = app.find('span', rendered[1]).filter(node => node.props['aria-hidden'] === 'true')
    expect(markers).toHaveLength(1)
    app.unmount()
  })

  test('clicking the toggle collapses the rows and updates aria-expanded', async () => {
    const app = await mount(todos(items))
    const toggle = app.one('[data-testid="thread-todo-toggle"]')
    ;(toggle?.props.onClick as (() => void) | undefined)?.()
    await nextTick()
    expect(app.find('[data-testid="thread-todo-item"]')).toHaveLength(0)
    expect(app.one('[data-testid="thread-todo-toggle"]')?.props['aria-expanded']).toBe('false')
    app.unmount()
  })

  test('starts collapsed for a completed list', async () => {
    const app = await mount(todos([{ text: 'a', status: 'completed' }, { text: 'b', status: 'completed' }]))
    expect(app.one('[data-testid="thread-todo-toggle"]')?.props['aria-expanded']).toBe('false')
    expect(app.find('[data-testid="thread-todo-item"]')).toHaveLength(0)
    app.unmount()
  })

  test('collapses on transition to all done and expands on transition away', async () => {
    const app = await mount(todos(items))
    app.setProps({ todos: todos(items.map(item => ({ ...item, status: 'completed' as const }))) })
    await nextTick()
    expect(app.one('[data-testid="thread-todo-toggle"]')?.props['aria-expanded']).toBe('false')
    app.setProps({ todos: todos([{ text: 'unfinished', status: 'pending' }]) })
    await nextTick()
    expect(app.one('[data-testid="thread-todo-toggle"]')?.props['aria-expanded']).toBe('true')
    app.unmount()
  })

  test('preserves a manual collapse across same-completion-class updates', async () => {
    const app = await mount(todos(items))
    ;(app.one('[data-testid="thread-todo-toggle"]')?.props.onClick as (() => void) | undefined)?.()
    await nextTick()
    app.setProps({ todos: todos([{ text: 'replacement', status: 'pending' }]) })
    await nextTick()
    expect(app.one('[data-testid="thread-todo-toggle"]')?.props['aria-expanded']).toBe('false')
    app.unmount()
  })

  test('reinitializes expanded state when a list appears after null', async () => {
    const app = await mount(todos(items))
    ;(app.one('[data-testid="thread-todo-toggle"]')?.props.onClick as (() => void) | undefined)?.()
    await nextTick()
    app.setProps({ todos: null })
    await nextTick()
    app.setProps({ todos: todos([{ text: 'pending', status: 'pending' }]) })
    await nextTick()
    expect(app.one('[data-testid="thread-todo-toggle"]')?.props['aria-expanded']).toBe('true')
    app.unmount()
  })

  test('uses real Chinese translations for title and status', async () => {
    const app = await mount(todos(items), 'zh')
    const toggle = app.one('[data-testid="thread-todo-toggle"]')
    expect(toggle).toBeDefined()
    if (!toggle) throw new Error('Todo toggle was not rendered')
    expect(app.textOf(toggle)).toBe('待办 1/3 已完成')
    expect(app.textOf(app.find('[data-testid="thread-todo-item"]')[1])).toContain('进行中')
    app.unmount()
  })
})
