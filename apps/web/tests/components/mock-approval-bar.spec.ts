import { readFileSync } from 'fs'
import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { defineComponent, getCurrentInstance, h, nextTick, onMounted } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { projectMockApi } from '~/lib/mock-api'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { mockDto, mockVersion } from '../helpers/mock-fixtures'
import type { MockDto } from '~/lib/mock-types'

const barFile = webFile('components', 'fleet', 'mocks', 'MockApprovalBar.vue')
const PATH = '/projects/web/mocks/mk1/approval'
const by = { type: 'USER' as const, id: 'u1', name: 'Mei' }
const approved = (version: number, over: Partial<MockDto> = {}): MockDto =>
  mockDto({ approvedVersion: version, approvedAt: '2026-12-23T00:00:00.000Z', approvedBy: by, ...over })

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
  version?: number | null
  canApprove?: boolean
  openCount?: number
  agree?: boolean
  button?: unknown
}

/** A button whose element records its test id when it is focused. */
const focusRecordingButton = (focused: string[]) => defineComponent({
  inheritAttrs: false,
  setup(_props, { attrs, slots }) {
    const self = getCurrentInstance()
    onMounted(() => {
      Object.assign(self?.proxy?.$el as object, { focus: () => { focused.push(String(attrs['data-testid'])) } })
    })
    return () => h('x-button', { ...attrs, 'data-stub': 'button' }, slots.default?.())
  },
})

function mountBar(setup: Setup = {}) {
  const put = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const remove = jest.fn(async (_path: string): Promise<unknown> => ({}))
  const confirm = jest.fn(async (_options: { title: string; body?: string; confirmLabel?: string }) => setup.agree ?? true)
  const reload = jest.fn(async (): Promise<void> => undefined)
  const app = mountSfc(barFile, {
    props: {
      reload,
      api: projectMockApi('web', 'th1'), mock: setup.mock ?? mockDto(), version: setup.version === undefined ? 2 : setup.version,
      canApprove: setup.canApprove ?? true, openCount: setup.openCount ?? 0,
    },
    components: setup.button ? { ...uiStubs, Button: setup.button } : uiStubs,
    globals: {
      useI18n: enI18n,
      useApi: () => ({ $api: { put, delete: remove } }),
      useConfirm: () => ({ confirm }),
    },
  })
  mounted = app
  return { app, put, remove, confirm, reload }
}

const maybe = (app: Mounted, id: string): FakeNode | undefined => app.one(`[data-testid="${id}"]`)
const byTestId = (app: Mounted, id: string): FakeNode => {
  const found = maybe(app, id)
  if (!found) throw new Error(`not rendered: ${id}`)
  return found
}
const click = async (node: FakeNode): Promise<void> => {
  (node.props.onClick as () => void)()
  await flush()
}

describe('MockApprovalBar', () => {
  test('none approved: offers to approve the version on screen', () => {
    const { app } = mountBar()
    expect(maybe(app, 'mock-approval-state')).toBeUndefined()
    expect(app.textOf(byTestId(app, 'mock-approve'))).toBe('Approve v2')
    expect(maybe(app, 'mock-withdraw')).toBeUndefined()
  })

  test('this version approved: names it and who, and offers to withdraw', () => {
    const { app } = mountBar({ mock: approved(2) })
    expect(app.textOf(byTestId(app, 'mock-approval-state'))).toBe('Approved: v2 by Mei')
    expect(app.textOf(byTestId(app, 'mock-withdraw'))).toBe('Withdraw approval')
    expect(maybe(app, 'mock-approve')).toBeUndefined()
  })

  test('another version approved: offers to approve the one on screen', () => {
    const { app } = mountBar({ mock: approved(1) })
    expect(app.textOf(byTestId(app, 'mock-approval-state'))).toBe('Approved: v1 by Mei')
    expect(app.textOf(byTestId(app, 'mock-approve'))).toBe('Approve v2')
    expect(maybe(app, 'mock-withdraw')).toBeUndefined()
  })

  test.each([
    ['the mock is archived', { mock: approved(2, { status: 'ARCHIVED' }) }],
    ['the viewer may not approve', { mock: approved(2), canApprove: false }],
  ])('shows the approval with nothing to click when %s', (_name, setup: Setup) => {
    const { app } = mountBar(setup)
    expect(app.textOf(byTestId(app, 'mock-approval-state'))).toBe('Approved: v2 by Mei')
    expect(app.find('[data-stub="button"]')).toHaveLength(0)
  })

  test('shows nothing when nothing is approved and nothing can be done', () => {
    const { app } = mountBar({ canApprove: false })
    expect(app.textOf(byTestId(app, 'mock-approval'))).toBe('')
    expect(byTestId(app, 'mock-approval').props.class).toBe('sr-only')
  })

  test('keeps the status element on the page, so that a change of the approval is announced', async () => {
    const { app } = mountBar()
    const status = byTestId(app, 'mock-approval-status')
    expect(status.props.role).toBe('status')
    expect(app.textOf(status)).toBe('')

    app.setProps({ mock: approved(2) })
    await flush()

    expect(byTestId(app, 'mock-approval-status')).toBe(status)
    expect(app.textOf(status)).toBe('Approved: v2 by Mei')
  })

  test.each([
    ['is expired', { mock: mockDto({ versions: [mockVersion(2, { expired: true }), mockVersion(1)] }) }],
    ['is not known yet', { version: null }],
  ])('offers no approval while the version on screen %s', (_name, setup: Setup) => {
    const { app } = mountBar(setup)
    expect(maybe(app, 'mock-approve')).toBeUndefined()
  })

  test.each([
    [2, '2 comments are still open. v2 replaces v1 as the approved version.'],
    [1, '1 comment is still open. v2 replaces v1 as the approved version.'],
    [0, 'v2 replaces v1 as the approved version.'],
  ])('the confirm states %i open and which version replaces which', async (openCount, body) => {
    const { app, put, confirm, reload } = mountBar({ mock: approved(1), openCount })
    await click(byTestId(app, 'mock-approve'))
    expect(confirm).toHaveBeenCalledWith({ title: 'Approve v2?', body, confirmLabel: 'Approve v2' })
    expect(put).toHaveBeenCalledWith(PATH, { version: 2 })
    expect(reload).toHaveBeenCalledTimes(1)
  })

  test('the first approval is worded as such', async () => {
    const { app, confirm } = mountBar()
    await click(byTestId(app, 'mock-approve'))
    expect(confirm.mock.calls[0]?.[0].body).toBe('v2 becomes the approved version.')
  })

  test('withdraws after a confirmation', async () => {
    const { app, remove, confirm } = mountBar({ mock: approved(2), openCount: 2 })
    await click(byTestId(app, 'mock-withdraw'))
    expect(confirm).toHaveBeenCalledWith({
      title: 'Withdraw the approval of v2?',
      body: '2 comments are still open. No version of this mock will be approved.',
      confirmLabel: 'Withdraw approval',
      destructive: true,
    })
    expect(remove).toHaveBeenCalledWith(`${PATH}?version=2`)
  })

  test('changes nothing when the confirm is refused', async () => {
    const { app, put } = mountBar({ agree: false })
    await click(byTestId(app, 'mock-approve'))
    expect(put).not.toHaveBeenCalled()
  })

  test('a held answer shows the inbox link and marks nothing; the notice goes once the approval changes', async () => {
    const { app, put, reload } = mountBar()
    put.mockResolvedValueOnce({ id: 'req7', permissionKey: 'mock.approve', status: 'pending' })
    await click(byTestId(app, 'mock-approve'))
    expect(app.textOf(byTestId(app, 'mock-approval-held'))).toContain('Waiting for approval')
    expect(byTestId(app, 'mock-approval-pending-link').props.to).toBe('/web/approvals?id=req7')
    expect(maybe(app, 'mock-approval-state')).toBeUndefined()
    expect(byTestId(app, 'mock-approve').props.disabled).toBe(true)
    expect(reload).not.toHaveBeenCalled()

    app.setProps({ mock: approved(1) })
    await flush()
    expect(maybe(app, 'mock-approval-held')).toBeUndefined()
    expect(byTestId(app, 'mock-approve').props.disabled).toBe(false)
  })

  test('a held withdrawal keeps the approval, shows the inbox link and offers no second request', async () => {
    const { app, remove, reload } = mountBar({ mock: approved(2) })
    remove.mockResolvedValueOnce({ id: 'req8', permissionKey: 'mock.approve', status: 'pending' })

    await click(byTestId(app, 'mock-withdraw'))

    expect(byTestId(app, 'mock-approval-pending-link').props.to).toBe('/web/approvals?id=req8')
    expect(app.textOf(byTestId(app, 'mock-approval-state'))).toBe('Approved: v2 by Mei')
    expect(byTestId(app, 'mock-withdraw').props.disabled).toBe(true)
    expect(reload).not.toHaveBeenCalled()

    app.setProps({ mock: mockDto() })
    await flush()
    expect(maybe(app, 'mock-approval-held')).toBeUndefined()
  })

  test('a held notice can be dismissed, which enables the buttons again', async () => {
    const focused: string[] = []
    const { app, remove } = mountBar({ mock: approved(2), button: focusRecordingButton(focused) })
    remove.mockResolvedValueOnce({ id: 'req8', permissionKey: 'mock.approve', status: 'pending' })
    await click(byTestId(app, 'mock-withdraw'))
    expect(byTestId(app, 'mock-withdraw').props.disabled).toBe(true)
    const dismiss = byTestId(app, 'mock-approval-held-dismiss')
    expect(app.textOf(dismiss)).toBe('Dismiss')

    await click(dismiss)

    expect(maybe(app, 'mock-approval-held')).toBeUndefined()
    expect(byTestId(app, 'mock-withdraw').props.disabled).toBe(false)
    expect(focused).toEqual(['mock-withdraw'])
  })

  test('sends the version the dialog showed, whatever is approved by the time it is confirmed', async () => {
    const { app, remove, confirm } = mountBar({ mock: approved(2) })
    let answer: (ok: boolean) => void = () => undefined
    confirm.mockImplementationOnce(() => new Promise<boolean>((resolve) => { answer = resolve }))

    await click(byTestId(app, 'mock-withdraw'))
    app.setProps({ mock: approved(1) })
    await flush()
    answer(true)
    await flush()

    expect(remove).toHaveBeenCalledWith(`${PATH}?version=2`)
  })

  test('is disabled from the click until the mock has been read again, then focuses the new control', async () => {
    const focused: string[] = []
    const { app, put, reload, confirm } = mountBar({ button: focusRecordingButton(focused) })
    let answer: (ok: boolean) => void = () => undefined
    confirm.mockImplementationOnce(() => new Promise<boolean>((resolve) => { answer = resolve }))
    let read: () => void = () => undefined
    reload.mockImplementationOnce(() => new Promise<void>((resolve) => {
      read = () => { app.setProps({ mock: approved(2) }); resolve() }
    }))

    await click(byTestId(app, 'mock-approve'))
    expect(byTestId(app, 'mock-approve').props.disabled).toBe(true)
    expect(put).not.toHaveBeenCalled()

    answer(true)
    await flush()
    expect(put).toHaveBeenCalledTimes(1)
    expect(byTestId(app, 'mock-approve').props.disabled).toBe(true)

    read()
    await flush()

    expect(byTestId(app, 'mock-withdraw').props.disabled).toBe(false)
    expect(focused).toEqual(['mock-withdraw'])
  })

  test('a refused confirm leaves the button usable again', async () => {
    const { app } = mountBar({ agree: false })
    await click(byTestId(app, 'mock-approve'))
    expect(byTestId(app, 'mock-approve').props.disabled).toBe(false)
  })

  test('shows a refusal\'s message', async () => {
    const { app, put, reload } = mountBar()
    put.mockRejectedValueOnce(new Error('Mock version expired'))
    await click(byTestId(app, 'mock-approve'))
    const error = byTestId(app, 'mock-approval-error')
    expect(app.textOf(error)).toBe('Mock version expired')
    expect(error.props.role).toBe('alert')
    expect(reload).toHaveBeenCalledTimes(1)
  })

  test.each([
    ['another version is shown', { version: 1 }],
    ['the approval changes', { mock: approved(1) }],
    ['the mock is archived', { mock: mockDto({ status: 'ARCHIVED' }) }],
  ])('drops the refusal once %s', async (_name, next: Record<string, unknown>) => {
    const { app, put } = mountBar()
    put.mockRejectedValueOnce(new Error('Mock version expired'))
    await click(byTestId(app, 'mock-approve'))

    app.setProps(next)
    await flush()

    expect(maybe(app, 'mock-approval-error')).toBeUndefined()
  })

  test('keeps a refusal through the read that follows it, and through an unchanged re-read', async () => {
    const { app, put, reload } = mountBar({ mock: approved(1) })
    put.mockRejectedValueOnce(new Error('Mock version expired'))
    // The refusal is explained by what the read shows: another approval.
    reload.mockImplementationOnce(async () => { app.setProps({ mock: mockDto() }) })

    await click(byTestId(app, 'mock-approve'))
    app.setProps({ mock: mockDto({ updatedAt: '2026-12-21T00:00:00.000Z' }) })
    await flush()

    expect(app.textOf(byTestId(app, 'mock-approval-error'))).toBe('Mock version expired')
  })

  test('takes the approver\'s name as text', () => {
    const name = '<img src=x>'
    const { app } = mountBar({ mock: approved(2, { approvedBy: { ...by, name } }) })
    expect(app.textOf(byTestId(app, 'mock-approval-state'))).toBe(`Approved: v2 by ${name}`)
    expect(readFileSync(barFile, 'utf8')).not.toMatch(/v-html|innerHTML/)
  })
})

describe('MockApprovalBar: the publish hint', () => {
  const HINT = 'mock-publish-hint'

  test('is absent for an approval made before this page was opened', () => {
    const { app } = mountBar({ mock: approved(2) })
    expect(maybe(app, HINT)).toBeUndefined()
  })

  test('follows an approval made here, with a link to the thread and no publish action', async () => {
    const { app } = mountBar()
    await click(byTestId(app, 'mock-approve'))
    expect(app.textOf(byTestId(app, HINT))).toContain('Publish the thread to commit this to the repository.')
    expect(byTestId(app, 'mock-publish-hint-link').props.to).toBe('/web/threads/th1')
  })

  test('follows a withdrawal made here', async () => {
    const { app } = mountBar({ mock: approved(2) })
    await click(byTestId(app, 'mock-withdraw'))
    expect(maybe(app, HINT)).toBeDefined()
  })

  test.each([
    ['the confirm is refused', { agree: false }],
    ['the thread is archived', { mock: mockDto({ threadArchived: true }) }],
  ])('is absent when %s', async (_name, setup: Setup) => {
    const { app } = mountBar(setup)
    await click(byTestId(app, 'mock-approve'))
    expect(maybe(app, HINT)).toBeUndefined()
  })

  test('is absent while the request is held, and after a refusal', async () => {
    const held = mountBar()
    held.put.mockResolvedValueOnce({ id: 'req7', permissionKey: 'mock.approve', status: 'pending' })
    await click(byTestId(held.app, 'mock-approve'))
    expect(maybe(held.app, HINT)).toBeUndefined()
    held.app.unmount()

    const refused = mountBar()
    refused.put.mockRejectedValueOnce(new Error('Mock version expired'))
    await click(byTestId(refused.app, 'mock-approve'))
    expect(maybe(refused.app, HINT)).toBeUndefined()
  })

  test('appears inside a status region that was already on the page, so that it is announced', async () => {
    const { app } = mountBar()
    const region = byTestId(app, 'mock-publish-status')
    expect(region.props.role).toBe('status')
    expect(app.textOf(region)).toBe('')

    await click(byTestId(app, 'mock-approve'))

    expect(byTestId(app, 'mock-publish-status')).toBe(region)
    expect(app.textOf(region)).toContain('Publish the thread to commit this to the repository.')
  })

  test('goes once the mock is archived', async () => {
    const { app } = mountBar()
    await click(byTestId(app, 'mock-approve'))
    app.setProps({ mock: approved(2, { status: 'ARCHIVED' }) })
    await flush()
    expect(maybe(app, HINT)).toBeUndefined()
  })
})
