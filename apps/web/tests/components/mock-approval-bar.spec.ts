import { readFileSync } from 'fs'
import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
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
}

function mountBar(setup: Setup = {}) {
  const put = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const remove = jest.fn(async (_path: string): Promise<unknown> => ({}))
  const confirm = jest.fn(async (_options: { title: string; body?: string; confirmLabel?: string }) => setup.agree ?? true)
  const app = mountSfc(barFile, {
    props: {
      slug: 'web', mock: setup.mock ?? mockDto(), version: setup.version === undefined ? 2 : setup.version,
      canApprove: setup.canApprove ?? true, openCount: setup.openCount ?? 0,
    },
    components: uiStubs,
    globals: {
      useI18n: enI18n,
      useApi: () => ({ $api: { put, delete: remove } }),
      useConfirm: () => ({ confirm }),
    },
  })
  mounted = app
  return { app, put, remove, confirm }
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
    expect(maybe(app, 'mock-approval')).toBeUndefined()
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
    const { app, put, confirm } = mountBar({ mock: approved(1), openCount })
    await click(byTestId(app, 'mock-approve'))
    expect(confirm).toHaveBeenCalledWith({ title: 'Approve v2?', body, confirmLabel: 'Approve v2' })
    expect(put).toHaveBeenCalledWith(PATH, { version: 2 })
    expect(app.emitted('changed')).toHaveLength(1)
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
    expect(remove).toHaveBeenCalledWith(PATH)
  })

  test('changes nothing when the confirm is refused', async () => {
    const { app, put } = mountBar({ agree: false })
    await click(byTestId(app, 'mock-approve'))
    expect(put).not.toHaveBeenCalled()
  })

  test('a held answer shows the inbox link and marks nothing; the notice goes once the approval changes', async () => {
    const { app, put } = mountBar()
    put.mockResolvedValueOnce({ id: 'req7', permissionKey: 'mock.approve', status: 'pending' })
    await click(byTestId(app, 'mock-approve'))
    expect(app.textOf(byTestId(app, 'mock-approval-held'))).toContain('Waiting for approval')
    expect(byTestId(app, 'mock-approval-pending-link').props.to).toBe('/web/approvals?id=req7')
    expect(maybe(app, 'mock-approval-state')).toBeUndefined()
    expect(maybe(app, 'mock-approve')).toBeDefined()
    expect(app.emitted('changed')).toHaveLength(0)

    app.setProps({ mock: approved(2) })
    await flush()
    expect(maybe(app, 'mock-approval-held')).toBeUndefined()
  })

  test('shows a refusal\'s message', async () => {
    const { app, put } = mountBar()
    put.mockRejectedValueOnce(new Error('Mock version expired'))
    await click(byTestId(app, 'mock-approve'))
    const error = byTestId(app, 'mock-approval-error')
    expect(app.textOf(error)).toBe('Mock version expired')
    expect(error.props.role).toBe('alert')
    expect(app.emitted('changed')).toHaveLength(1)
  })

  test('takes the approver\'s name as text', () => {
    const name = '<img src=x>'
    const { app } = mountBar({ mock: approved(2, { approvedBy: { ...by, name } }) })
    expect(app.textOf(byTestId(app, 'mock-approval-state'))).toBe(`Approved: v2 by ${name}`)
    expect(readFileSync(barFile, 'utf8')).not.toMatch(/v-html|innerHTML/)
  })
})
