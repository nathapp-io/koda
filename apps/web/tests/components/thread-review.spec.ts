import { describe, expect, jest, test } from '@jest/globals'
import { nextTick } from 'vue'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'

const file = (name: string) => webFile('components', 'fleet', 'threads', name + '.vue')
const expiresAt = '2099-01-01T00:00:00Z'
const approval = { requestId: 'r1', tool: 'shell', summary: 'Run tests', command: 'bun test', expiresAt }
const action = { id: 'a1', approvalId: 'linked', tool: 'write_doc', projectSlug: 'pulse', preview: 'Edit README', expiresAt }

function setup(overrides: Record<string, unknown> = {}) {
  const globals = { useI18n: () => enI18n(), useAppToast: () => toastRecorder() }
  const submit = jest.fn(async () => undefined)
  const decide = jest.fn(async () => ({ ok: true }))
  const app = mountSfc(file('ThreadReview'), {
    globals,
    components: {
      ...uiStubs,
      FleetThreadsThreadActionCard: loadSfc(file('ThreadActionCard'), globals, {
        '~/composables/useApprovalRequests': { useApprovalRequests: () => ({ decide: submit }) },
      }),
      FleetThreadsThreadApprovalCard: loadSfc(file('ThreadApprovalCard'), globals),
    },
    props: { isCreator: true, canAnswer: true, actions: [action], approvals: [approval], decide, ...overrides },
  })
  const get = (id: string) => app.one('[data-testid="' + id + '"]')
  async function click(id: string) {
    await (get(id)?.props.onClick as () => unknown)()
    await nextTick()
  }
  return { app, click, get, submit, decide }
}

describe('thread review', () => {
  test('browses without submitting, confirms both kinds, keeps the runner queued', async () => {
    const { app, click, get, submit, decide } = setup()
    await click('review-next')
    expect(get('review-next')?.props.disabled).toBe(true)
    await click('review-prev')
    await click('review-all')
    expect(submit).not.toHaveBeenCalled()
    expect(decide).not.toHaveBeenCalled()
    expect(get('thread-action-approve')).toBeUndefined()
    await click('review-confirm')
    expect(submit).toHaveBeenCalledWith('a1', 'approve')
    expect(decide).toHaveBeenCalledWith('r1', 'allow')
    expect(get('thread-approval-queued')).toBeDefined()
    expect(get('review-all')).toBeUndefined()
    app.unmount()
  })

  test('a queued runner request is never sent again by approve all', async () => {
    const { app, click, decide } = setup({ approvals: [approval, { ...approval, requestId: 'r2' }] })
    await click('review-next')
    await click('thread-approval-approve')
    await click('review-all')
    await click('review-confirm')
    expect(decide.mock.calls).toEqual([['r1', 'allow'], ['r2', 'allow']])
    app.unmount()
  })

  test('changed command invalidates the frozen review', async () => {
    const { app, click, get, submit, decide } = setup()
    await click('review-all')
    app.setProps({ approvals: [{ ...approval, command: 'bun run build' }] })
    await nextTick()
    expect(get('review-confirm')?.props.disabled).toBe(true)
    await click('review-confirm')
    expect(submit).not.toHaveBeenCalled()
    expect(decide).not.toHaveBeenCalled()
    app.unmount()
  })

  test('rechecks the next request if the thread refreshes during a batch', async () => {
    const { app, click, submit, decide } = setup()
    submit.mockImplementationOnce(async () => {
      app.setProps({ approvals: [{ ...approval, command: 'bun run build' }] })
      await nextTick()
      return undefined
    })
    await click('review-all')
    await click('review-confirm')
    expect(submit).toHaveBeenCalledTimes(1)
    expect(decide).not.toHaveBeenCalled()
    expect(app.text()).toContain('Stopped')
    app.unmount()
  })

  test('stops at a refusal and does not send the following request', async () => {
    const { app, click, submit, decide } = setup()
    submit.mockRejectedValueOnce(new Error('refused'))
    await click('review-all')
    await click('review-confirm')
    expect(submit).toHaveBeenCalledTimes(1)
    expect(decide).not.toHaveBeenCalled()
    expect(app.text()).toContain('Stopped')
    app.unmount()
  })

  test.each([{ canAnswer: false }, { isCreator: false }, { actions: [{ ...action, approvalId: null }] },
    { approvals: [{ ...approval, expiresAt: '2020-01-01T00:00:00Z' }] }])('excludes unauthorized or unavailable decisions %o', (props) => {
    const { app, get } = setup(props)
    expect(get('review-all')).toBeUndefined()
    app.unmount()
  })
})
