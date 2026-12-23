import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { mockDto, mockVersion } from '../helpers/mock-fixtures'
import type { MockDto } from '~/lib/mock-types'

const menuFile = webFile('components', 'fleet', 'mocks', 'MockManageMenu.vue')
const PATH = '/projects/web/mocks/mk1'
const HOSTILE = '<img src=x onerror=1>'

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve))
  await nextTick()
}

let mounted: Mounted | null = null
afterEach(() => {
  mounted?.unmount()
  mounted = null
})

interface Setup {
  mock?: MockDto
  canManage?: boolean
  commentCount?: number | null
  agree?: boolean
}

function mountMenu(setup: Setup = {}) {
  const patch = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const post = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const remove = jest.fn(async (_path: string): Promise<unknown> => undefined)
  const reload = jest.fn(async (): Promise<void> => undefined)
  const confirm = jest.fn(async (_options: { title: string; body?: string }) => setup.agree ?? true)
  const navigateTo = jest.fn(async (_to: string) => undefined)
  const app = mountSfc(menuFile, {
    props: {
      slug: 'web', mock: setup.mock ?? mockDto(), canManage: setup.canManage ?? true,
      commentCount: setup.commentCount === undefined ? 3 : setup.commentCount, reload,
    },
    components: uiStubs,
    globals: {
      useI18n: enI18n,
      useApi: () => ({ $api: { patch, post, delete: remove } }),
      useConfirm: () => ({ confirm }),
      navigateTo,
    },
  })
  mounted = app
  return { app, patch, post, remove, reload, confirm, navigateTo }
}

const maybe = (app: Mounted, id: string): FakeNode | undefined => app.one(`[data-testid="${id}"]`)
const byTestId = (app: Mounted, id: string): FakeNode => {
  const found = maybe(app, id)
  if (!found) throw new Error(`not rendered: ${id}`)
  return found
}
const choose = async (app: Mounted, id: string): Promise<void> => {
  (byTestId(app, id).props.onSelect as () => void)()
  await flush()
}
/** What the menu does as it closes; says whether it was told to leave focus alone. */
const closeMenu = async (app: Mounted): Promise<boolean> => {
  const content = app.one('[data-stub="dropdown-menu-content"]')
  if (!content) throw new Error('the menu has no close handler')
  let prevented = false
  ;(content.props.onCloseAutoFocus as (event: unknown) => void)({ preventDefault: () => { prevented = true } })
  await flush()
  return prevented
}
const select = async (app: Mounted, id: string): Promise<void> => {
  await choose(app, id)
  await closeMenu(app)
}
const type = async (app: Mounted, value: string): Promise<void> => {
  (byTestId(app, 'mock-rename-input').props['onUpdate:modelValue'] as (v: string) => void)(value)
  await flush()
}
const submit = async (app: Mounted): Promise<void> => {
  (byTestId(app, 'mock-rename-form').props.onSubmit as (event: unknown) => void)({ preventDefault: () => undefined })
  await flush()
}
/** Records, for every focus the menu button is given, whether it was disabled then. */
const watchFocus = (app: Mounted): unknown[] => {
  const button = byTestId(app, 'mock-manage-menu')
  const disabled: unknown[] = []
  Object.assign(button, { focus: () => { disabled.push(button.props.disabled) } })
  return disabled
}
const ITEMS = ['mock-rename', 'mock-archive', 'mock-restore', 'mock-delete']
const offered = (app: Mounted): string[] => ITEMS.filter(id => maybe(app, id) !== undefined)

describe('MockManageMenu', () => {
  test('is absent for a viewer who may not manage', () => {
    const { app } = mountMenu({ canManage: false })
    expect(maybe(app, 'mock-manage')).toBeUndefined()
    expect(offered(app)).toEqual([])
    expect(app.text()).toBe('')
  })

  test.each([
    ['ACTIVE', ['mock-rename', 'mock-archive', 'mock-delete']],
    ['ARCHIVED', ['mock-restore', 'mock-delete']],
  ])('offers what a mock with status %s takes', (status, items) => {
    const { app } = mountMenu({ mock: mockDto({ status }) })
    expect(offered(app)).toEqual(items)
  })

  test.each(['mock-rename', 'mock-archive', 'mock-delete'])('%s waits for the menu to close, then takes the focus over', async (item) => {
    const { app, post, confirm } = mountMenu({ agree: false })
    await choose(app, item)
    // A dialog opened now would be dismissed when the closing menu hands focus back to its button.
    expect(maybe(app, 'mock-rename-input')).toBeUndefined()
    expect(confirm).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()

    expect(await closeMenu(app)).toBe(true)
    expect(post.mock.calls.length + confirm.mock.calls.length + (maybe(app, 'mock-rename-input') ? 1 : 0)).toBe(1)
  })

  test('leaves focus to the menu and runs nothing when it closes without a choice', async () => {
    const { app, post, confirm } = mountMenu()
    expect(await closeMenu(app)).toBe(false)
    expect(post).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
    expect(maybe(app, 'mock-rename-input')).toBeUndefined()
  })

  test('runs only the last of two choices made before the menu closes', async () => {
    const { app, post, confirm } = mountMenu()
    await choose(app, 'mock-delete')
    await choose(app, 'mock-archive')

    await closeMenu(app)

    expect(post.mock.calls).toEqual([[`${PATH}/archive`, {}]])
    expect(confirm).not.toHaveBeenCalled()
  })

  test.each([
    ['mock-archive', 'ACTIVE'],
    ['mock-restore', 'ARCHIVED'],
  ])('%s puts the focus back on the menu button once it can take it', async (item, status) => {
    const { app } = mountMenu({ mock: mockDto({ status }) })
    const focused = watchFocus(app)

    await select(app, item)

    // As the menu closes, then again after the change, during which the button was disabled.
    expect(focused).toEqual([false, false])
  })

  test('puts the focus back on the menu button after a refused delete', async () => {
    const { app, remove } = mountMenu()
    remove.mockRejectedValueOnce(new Error('Mock not found'))
    const focused = watchFocus(app)

    await select(app, 'mock-delete')

    expect(focused).toEqual([false, false])
  })

  test('renames with the title the person typed, reloads and closes the dialog', async () => {
    const { app, patch, reload } = mountMenu()
    await select(app, 'mock-rename')
    expect(byTestId(app, 'mock-rename-input').props['model-value']).toBe('Inbox row')
    expect(byTestId(app, 'mock-rename-input').props.maxlength).toBe('120')

    await type(app, 'Inbox list')
    await submit(app)

    expect(patch).toHaveBeenCalledWith(PATH, { title: 'Inbox list' })
    expect(reload).toHaveBeenCalledTimes(1)
    expect(maybe(app, 'mock-rename-input')).toBeUndefined()
  })

  test('sends nothing for a blank title', async () => {
    const { app, patch } = mountMenu()
    await select(app, 'mock-rename')
    await type(app, '   ')
    expect(byTestId(app, 'mock-rename-save').props.disabled).toBe(true)
    await submit(app)
    expect(patch).not.toHaveBeenCalled()
  })

  test('shows the refusal of a title under the field and keeps what was typed', async () => {
    const { app, patch } = mountMenu()
    patch.mockRejectedValueOnce(new Error('A title is one line of 1 to 120 characters'))
    await select(app, 'mock-rename')
    await type(app, 'bad')
    await submit(app)

    const error = byTestId(app, 'mock-rename-error')
    expect(app.textOf(error)).toBe('A title is one line of 1 to 120 characters')
    expect(error.props.role).toBe('alert')
    expect(byTestId(app, 'mock-rename-input').props['model-value']).toBe('bad')
    expect(maybe(app, 'mock-manage-error')).toBeUndefined()
  })

  test('opens the rename dialog again without the old refusal or draft', async () => {
    const { app, patch } = mountMenu()
    patch.mockRejectedValueOnce(new Error('no'))
    await select(app, 'mock-rename')
    await type(app, 'bad')
    await submit(app)
    ;(byTestId(app, 'mock-rename-cancel').props.onClick as () => void)()
    await flush()

    await select(app, 'mock-rename')

    expect(maybe(app, 'mock-rename-error')).toBeUndefined()
    expect(byTestId(app, 'mock-rename-input').props['model-value']).toBe('Inbox row')
  })

  test.each([
    ['mock-archive', 'archive', 'ACTIVE'],
    ['mock-restore', 'restore', 'ARCHIVED'],
  ])('%s calls its route and reloads', async (item, route, status) => {
    const { app, post, reload } = mountMenu({ mock: mockDto({ status }) })
    await select(app, item)
    expect(post).toHaveBeenCalledWith(`${PATH}/${route}`, {})
    expect(reload).toHaveBeenCalledTimes(1)
  })

  test('shows the refusal of a restore beside the menu', async () => {
    const { app, post } = mountMenu({ mock: mockDto({ status: 'ARCHIVED' }) })
    post.mockRejectedValueOnce(new Error('This thread has too many active mocks'))
    await select(app, 'mock-restore')
    expect(app.textOf(byTestId(app, 'mock-manage-error'))).toBe('This thread has too many active mocks')
  })

  test.each([
    [3, [mockVersion(2), mockVersion(1)], '"Inbox row" will be deleted with 2 versions and 3 comments. This cannot be undone.'],
    [1, [mockVersion(1)], '"Inbox row" will be deleted with 1 version and 1 comment. This cannot be undone.'],
    [null, [mockVersion(2), mockVersion(1)], '"Inbox row" will be deleted with 2 versions. This cannot be undone.'],
  ])('the delete confirm names the title, the versions and %s comments', async (commentCount, versions, body) => {
    const { app, confirm } = mountMenu({ mock: mockDto({ versions }), commentCount })
    await select(app, 'mock-delete')
    expect(confirm).toHaveBeenCalledWith({
      title: 'Delete this mock?', body, confirmLabel: 'Delete', destructive: true,
    })
  })

  test('deletes after the confirm and leaves for the list of mocks', async () => {
    const { app, remove, navigateTo, reload } = mountMenu()
    await select(app, 'mock-delete')
    expect(remove).toHaveBeenCalledWith(PATH)
    expect(navigateTo).toHaveBeenCalledWith('/web/mocks')
    expect(reload).not.toHaveBeenCalled()
  })

  test('deletes nothing when the confirm is refused', async () => {
    const { app, remove, navigateTo } = mountMenu({ agree: false })
    await select(app, 'mock-delete')
    expect(remove).not.toHaveBeenCalled()
    expect(navigateTo).not.toHaveBeenCalled()
  })

  test('stays on the page when the delete is refused', async () => {
    const { app, remove, navigateTo } = mountMenu()
    remove.mockRejectedValueOnce(new Error('Mock not found'))
    await select(app, 'mock-delete')
    expect(navigateTo).not.toHaveBeenCalled()
    expect(app.textOf(byTestId(app, 'mock-manage-error'))).toBe('Mock not found')
  })

  test('takes a title as text in the rename field and the delete confirm', async () => {
    const { app, confirm } = mountMenu({ mock: mockDto({ title: HOSTILE }), agree: false })
    await select(app, 'mock-rename')
    expect(byTestId(app, 'mock-rename-input').props['model-value']).toBe(HOSTILE)

    await select(app, 'mock-delete')

    expect(confirm.mock.calls[0]?.[0].body).toContain(`"${HOSTILE}"`)
    expect(app.find('img')).toHaveLength(0)
  })
})
