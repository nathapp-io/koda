import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { projectMockApi } from '~/lib/mock-api'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { mockDto, mockVersion } from '../helpers/mock-fixtures'
import type { MockDto } from '~/lib/mock-types'
import { ApiError } from '../../composables/useApi'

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
  repos?: { repoId: string; name: string }[]
  closedRepos?: number
}

function mountMenu(setup: Setup = {}) {
  const patch = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const post = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const remove = jest.fn(async (_path: string): Promise<unknown> => undefined)
  const put = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const reload = jest.fn(async (): Promise<void> => undefined)
  const reloadRepos = jest.fn(async (): Promise<void> => undefined)
  const confirm = jest.fn(async (_options: { title: string; body?: string }) => setup.agree ?? true)
  const navigateTo = jest.fn(async (_to: string) => undefined)
  const app = mountSfc(menuFile, {
    props: {
      api: projectMockApi('web', 'th1'), mock: setup.mock ?? mockDto(), canManage: setup.canManage ?? true,
      commentCount: setup.commentCount === undefined ? 3 : setup.commentCount, reload, reloadRepos, repos: setup.repos ?? [], closedRepos: setup.closedRepos ?? 0,
    },
    components: uiStubs,
    globals: {
      useI18n: enI18n,
      useApi: () => ({ $api: { patch, post, put, delete: remove } }),
      useConfirm: () => ({ confirm }),
      navigateTo,
    },
  })
  mounted = app
  return { app, patch, post, put, remove, reload, reloadRepos, confirm, navigateTo }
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
    [3, [mockVersion(2), mockVersion(1)], '"Inbox row" will be deleted with 2 versions and 3 comments and replies. This cannot be undone.'],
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

describe('MockManageMenu: target repositories', () => {
  const API = { repoId: 'r1', name: 'acme/api' }
  const WEB = { repoId: 'r2', name: 'acme/web' }
  const repos = [API, WEB]
  const EXPLAIN = 'With no repository chosen, the mock goes to every repository of the thread whose spec says it changes UI, or to all of them when none says so. A repository that is no longer open in the thread still counts as having said so.'
  const REMOVAL = "A repository that no longer gets this mock has its file removed at that repository's next publish."
  const GONE = 'The repositories this mock was aimed at are no longer open in the thread. Choose a repository, or save with none chosen to use the default.'

  const isChecked = (app: Mounted, id: string): unknown => byTestId(app, id).props.checked
  const toggle = async (app: Mounted, repoId: string, checked: boolean): Promise<void> => {
    (byTestId(app, `mock-target-${repoId}`).props.onChange as (event: unknown) => void)({ target: { checked } })
    await flush()
  }
  const save = async (app: Mounted): Promise<void> => {
    (byTestId(app, 'mock-targets-form').props.onSubmit as (event: unknown) => void)({ preventDefault: () => undefined })
    await flush()
  }
  const state = (app: Mounted): unknown[] =>
    ['mock-targets-default', 'mock-target-r1', 'mock-target-r2'].map(id => isChecked(app, id))
  const state3 = (app: Mounted): unknown[] =>
    ['mock-targets-default', 'mock-target-r1', 'mock-target-r3'].map(id => isChecked(app, id))
  const LOST = 'A repository you chose is no longer open in the thread. Check the list and save again.'

  test('is offered with one live worktree when the thread has a closed one: the mock may have been for it', async () => {
    const { app, put } = mountMenu({ repos: [API], closedRepos: 1, mock: mockDto({ targetRepoIds: ['gone'] }) })
    await select(app, 'mock-targets')
    expect(app.textOf(byTestId(app, 'mock-targets-gone'))).toBe(GONE)

    await toggle(app, 'r1', true)
    await save(app)

    expect(put).toHaveBeenCalledWith(`${PATH}/targets`, { repoIds: ['r1'] })
  })

  test.each([
    ['one live worktree', { repos: [API] }],
    ['no live worktree', { repos: [] }],
    ['no live worktree and a closed one', { repos: [], closedRepos: 1 }],
    ['a viewer who may not manage', { repos, canManage: false }],
    ['an archived mock', { repos, mock: mockDto({ status: 'ARCHIVED' }) }],
  ])('is not offered with %s', (_name, setup: Setup) => {
    const { app } = mountMenu(setup)
    expect(maybe(app, 'mock-targets')).toBeUndefined()
  })

  test('waits for the menu to close before it opens the dialog', async () => {
    const { app } = mountMenu({ repos })
    await choose(app, 'mock-targets')
    expect(maybe(app, 'mock-targets-form')).toBeUndefined()

    expect(await closeMenu(app)).toBe(true)
    expect(maybe(app, 'mock-targets-form')).toBeDefined()
  })

  test('starts on the default for a mock that was not aimed, and explains it', async () => {
    const { app } = mountMenu({ repos })
    await select(app, 'mock-targets')

    expect(state(app)).toEqual([true, false, false])
    const text = app.textOf(byTestId(app, 'mock-targets-form'))
    for (const line of ['Default: every repository whose spec changes UI', 'acme/api', 'acme/web', EXPLAIN, REMOVAL]) {
      expect(text).toContain(line)
    }
    expect(text).not.toContain(GONE)
  })

  test('starts with the stored repositories that are still live and saves only those', async () => {
    const { app, put } = mountMenu({ repos, mock: mockDto({ targetRepoIds: ['gone', 'r2'] }) })
    await select(app, 'mock-targets')
    expect(state(app)).toEqual([false, false, true])
    expect(app.text()).not.toContain(GONE)

    await save(app)

    expect(put).toHaveBeenCalledWith(`${PATH}/targets`, { repoIds: ['r2'] })
  })

  test('says so when none of the stored repositories is still open, and saves the default', async () => {
    const { app, put } = mountMenu({ repos, mock: mockDto({ targetRepoIds: ['gone'] }) })
    await select(app, 'mock-targets')
    expect(state(app)).toEqual([true, false, false])
    expect(app.textOf(byTestId(app, 'mock-targets-gone'))).toBe(GONE)

    await save(app)

    expect(put).toHaveBeenCalledWith(`${PATH}/targets`, { repoIds: [] })
  })

  test('sends the chosen ids in the thread order, reloads, closes and returns focus', async () => {
    const { app, put, reload } = mountMenu({ repos })
    await select(app, 'mock-targets')
    const focused = watchFocus(app)
    await toggle(app, 'r2', true)
    await toggle(app, 'r1', true)
    expect(state(app)).toEqual([false, true, true])

    await save(app)

    expect(put).toHaveBeenCalledWith(`${PATH}/targets`, { repoIds: ['r1', 'r2'] })
    expect(reload).toHaveBeenCalledTimes(1)
    expect(maybe(app, 'mock-targets-form')).toBeUndefined()
    expect(focused).toEqual([false])
  })

  test('goes back to the default when it is chosen or the last repository is unchecked', async () => {
    const { app } = mountMenu({ repos, mock: mockDto({ targetRepoIds: ['r1'] }) })
    await select(app, 'mock-targets')
    await toggle(app, 'r1', false)
    expect(state(app)).toEqual([true, false, false])

    await toggle(app, 'r2', true)
    ;(byTestId(app, 'mock-targets-default').props.onChange as () => void)()
    await flush()
    expect(state(app)).toEqual([true, false, false])
  })

  test('shows a refusal inside the dialog and keeps the choice', async () => {
    const { app, put, reload } = mountMenu({ repos })
    put.mockRejectedValueOnce(new Error('A target must be a repository this thread is working in'))
    await select(app, 'mock-targets')
    await toggle(app, 'r1', true)

    await save(app)

    const error = byTestId(app, 'mock-targets-error')
    expect(app.textOf(error)).toBe('A target must be a repository this thread is working in')
    expect(error.props.role).toBe('alert')
    expect(state(app)).toEqual([false, true, false])
    expect(reload).toHaveBeenCalledTimes(1)
    expect(maybe(app, 'mock-manage-error')).toBeUndefined()
  })

  test('cancels without saving, returns focus and opens again from the stored choice', async () => {
    const { app, put } = mountMenu({ repos })
    put.mockRejectedValueOnce(new Error('no'))
    await select(app, 'mock-targets')
    await toggle(app, 'r1', true)
    await save(app)
    const focused = watchFocus(app)
    ;(byTestId(app, 'mock-targets-cancel').props.onClick as () => void)()
    await flush()
    expect(maybe(app, 'mock-targets-form')).toBeUndefined()
    expect(focused).toEqual([false])
    expect(maybe(app, 'mock-manage-error')).toBeUndefined()

    await select(app, 'mock-targets')
    expect(state(app)).toEqual([true, false, false])
    expect(maybe(app, 'mock-targets-error')).toBeUndefined()
    expect(put).toHaveBeenCalledTimes(1)
  })

  test('takes a repository name as text', async () => {
    const { app } = mountMenu({ repos: [{ repoId: 'r1', name: HOSTILE }, WEB] })
    await select(app, 'mock-targets')
    expect(app.textOf(byTestId(app, 'mock-targets-form'))).toContain(HOSTILE)
    expect(app.find('img')).toHaveLength(0)
  })

  const ARCHIVED_REFUSAL = 'An archived mock cannot be changed'

  test('closes when a refused save finds the mock archived, and keeps the refusal beside the menu', async () => {
    const { app, put, reload, reloadRepos } = mountMenu({ repos })
    put.mockRejectedValueOnce(new ApiError(409, ARCHIVED_REFUSAL, undefined, 409))
    reload.mockImplementationOnce(async () => { app.setProps({ mock: mockDto({ status: 'ARCHIVED' }) }) })
    await select(app, 'mock-targets')
    await toggle(app, 'r1', true)
    const focused = watchFocus(app)

    await save(app)

    expect(maybe(app, 'mock-targets-form')).toBeUndefined()
    expect(app.textOf(byTestId(app, 'mock-manage-error'))).toBe(ARCHIVED_REFUSAL)
    expect(focused.at(-1)).toBe(false)
    expect(reloadRepos).not.toHaveBeenCalled()
  })

  test.each([
    ['the mock is archived meanwhile', { mock: mockDto({ status: 'ARCHIVED' }) }],
    ['only one live worktree is left', { repos: [API] }],
    ['the viewer may no longer manage', { canManage: false }],
  ])('closes without a save when %s', async (_name, next) => {
    const { app, put } = mountMenu({ repos })
    await select(app, 'mock-targets')

    app.setProps(next)
    await flush()

    expect(maybe(app, 'mock-targets-form')).toBeUndefined()
    expect(put).not.toHaveBeenCalled()
  })

  test('groups the choices under one name for a screen reader', async () => {
    const { app } = mountMenu({ repos })
    await select(app, 'mock-targets')

    const group = app.find('fieldset')
    expect(group).toHaveLength(1)
    expect(app.find('legend').map(node => app.textOf(node))).toEqual(['Repositories this mock is published to'])
  })

  test('reads the repositories again after a refused target, dropping the closed one and keeping the rest', async () => {
    const THIRD = { repoId: 'r3', name: 'acme/cli' }
    const { app, put, reloadRepos } = mountMenu({ repos: [API, WEB, THIRD] })
    put.mockRejectedValueOnce(new ApiError(400, 'A target must be a repository this thread is working in', undefined, 400))
    reloadRepos.mockImplementationOnce(async () => { app.setProps({ repos: [API, THIRD] }) })
    await select(app, 'mock-targets')
    await toggle(app, 'r1', true)
    await toggle(app, 'r2', true)

    await save(app)

    expect(reloadRepos).toHaveBeenCalledTimes(1)
    expect(maybe(app, 'mock-target-r2')).toBeUndefined()
    expect([isChecked(app, 'mock-target-r1'), isChecked(app, 'mock-target-r3')]).toEqual([true, false])
    expect(app.textOf(byTestId(app, 'mock-targets-error'))).toBe('A target must be a repository this thread is working in')
    expect(app.textOf(byTestId(app, 'mock-targets-lost'))).toBe(LOST)

    await toggle(app, 'r3', true)
    await save(app)
    expect(put).toHaveBeenLastCalledWith(`${PATH}/targets`, { repoIds: ['r1', 'r3'] })
  })

  test.each([
    ['a repository box', async (app: Mounted) => { await toggle(app, 'r3', true) }],
    ['the default, although it is already chosen', async (app: Mounted) => {
      (byTestId(app, 'mock-targets-default').props.onClick as () => void)()
      await flush()
    }],
  ])('saves nothing after a chosen repository closed, until the person clicks %s', async (_name, choice) => {
    const THIRD = { repoId: 'r3', name: 'acme/cli' }
    const { app, put, reloadRepos } = mountMenu({ repos: [API, WEB, THIRD] })
    put.mockRejectedValueOnce(new ApiError(400, 'A target must be a repository this thread is working in', undefined, 400))
    reloadRepos.mockImplementationOnce(async () => { app.setProps({ repos: [API, THIRD] }) })
    await select(app, 'mock-targets')
    await toggle(app, 'r2', true)
    await save(app)
    expect(state3(app)).toEqual([true, false, false])
    expect(app.textOf(byTestId(app, 'mock-targets-lost'))).toBe(LOST)
    expect(byTestId(app, 'mock-targets-save').props.disabled).toBe(true)

    await save(app)
    expect(put).toHaveBeenCalledTimes(1)

    await choice(app)
    expect(maybe(app, 'mock-targets-lost')).toBeUndefined()
    expect(byTestId(app, 'mock-targets-save').props.disabled).toBe(false)
    await save(app)
    expect(put).toHaveBeenCalledTimes(2)
  })

  test('keeps what is left of the choice with a button that a keyboard reaches', async () => {
    const THIRD = { repoId: 'r3', name: 'acme/cli' }
    const { app, put, reloadRepos } = mountMenu({ repos: [API, WEB, THIRD] })
    put.mockRejectedValueOnce(new ApiError(400, 'A target must be a repository this thread is working in', undefined, 400))
    reloadRepos.mockImplementationOnce(async () => { app.setProps({ repos: [API, THIRD] }) })
    await select(app, 'mock-targets')
    await toggle(app, 'r2', true)
    await save(app)
    expect(byTestId(app, 'mock-targets-save').props.disabled).toBe(true)

    const keep = byTestId(app, 'mock-targets-keep')
    expect(app.textOf(keep)).toBe('Keep this selection')
    // A Button is in the tab order and Space or Enter activate it; its type keeps that from submitting the form.
    expect(keep.props.type).toBe('button')
    ;(keep.props.onClick as () => void)()
    await flush()

    expect(maybe(app, 'mock-targets-lost')).toBeUndefined()
    expect(byTestId(app, 'mock-targets-save').props.disabled).toBe(false)
    expect(put).toHaveBeenCalledTimes(1)
    await save(app)
    expect(put).toHaveBeenLastCalledWith(`${PATH}/targets`, { repoIds: [] })
  })

  test('says nothing when the repository that closed was not chosen', async () => {
    const { app } = mountMenu({ repos: [API, WEB, { repoId: 'r3', name: 'acme/cli' }] })
    await select(app, 'mock-targets')
    await toggle(app, 'r1', true)

    app.setProps({ repos: [API, WEB] })
    await flush()

    expect(maybe(app, 'mock-targets-lost')).toBeUndefined()
    expect(byTestId(app, 'mock-targets-save').props.disabled).toBe(false)
  })

  test('does not read the repositories again after a save that was not refused as a bad target', async () => {
    const { app, put, reloadRepos } = mountMenu({ repos })
    put.mockRejectedValueOnce(new ApiError(500, 'Server error', undefined, 500))
    await select(app, 'mock-targets')
    await save(app)
    await save(app)
    expect(reloadRepos).not.toHaveBeenCalled()
  })
})
