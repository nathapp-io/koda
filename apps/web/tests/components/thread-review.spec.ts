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
  test('surfaces runner refusal after advancing away from a queued request', async () => {
    const { app, click, get } = setup()
    await click('review-next')
    await click('thread-approval-approve')
    await nextTick()
    expect(get('review-prev')?.props.disabled).toBe(true)
    const delivery = { decision: 'allow', result: 'rejected', detail: 'Refused', at: expiresAt }
    app.setProps({ approvals: [{ ...approval, delivery }] })
    await nextTick()
    await nextTick()
    expect(get('review-rejections')?.props.role).toBe('alert')
    expect(get('review-all')).toBeUndefined()
    app.unmount()
  })

  test('individual decisions recheck the deadline even between clock ticks', async () => {
    const { app, click, submit, decide } = setup()
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse(expiresAt))
    try {
      await click('thread-action-approve')
      await click('review-next')
      await click('thread-approval-deny')
      expect(submit).not.toHaveBeenCalled()
      expect(decide).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
      app.unmount()
    }
  })

  test('cancelling confirmation preserves the current request without deciding', async () => {
    const { app, click, get, submit, decide } = setup()
    await click('review-next')
    await click('review-all')
    await click('review-cancel')
    expect(get('review-next')?.props.disabled).toBe(true)
    expect(submit).not.toHaveBeenCalled()
    expect(decide).not.toHaveBeenCalled()
    app.unmount()
  })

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

  test('a failed refresh after acceptance stops the batch and excludes the queued request from a second batch', async () => {
    const decide = jest.fn(async (id: string) => ({ ok: true, refreshFailed: id === 'r1' }))
    const { app, click, get } = setup({
      actions: [], decide, approvals: [approval, { ...approval, requestId: 'r2' }, { ...approval, requestId: 'r3' }],
    })
    await click('review-all')
    await click('review-confirm')
    expect(decide.mock.calls).toEqual([['r1', 'allow']])
    expect(get('thread-approval-retry')?.props.disabled).toBe(true)
    await click('review-all')
    await click('review-confirm')
    expect(decide.mock.calls).toEqual([['r1', 'allow'], ['r2', 'allow'], ['r3', 'allow']])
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
