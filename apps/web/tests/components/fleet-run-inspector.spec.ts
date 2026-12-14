import { describe, expect, jest, test } from '@jest/globals'
import { ref } from 'vue'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { mountSfc, webFile } from '../helpers/mount-sfc'

async function inspect(overrides: Record<string, unknown>, keys: string[] = []) {
  const detail = { id: 'job', command: 'RUN', state: 'RUNNING', requestedById: 'other', repoId: 'r1', ...overrides }
  const toast = toastRecorder()
  const cancel = jest.fn(async () => ({ permissionKey: 'fleet.job.cancel', status: 'pending', id: 'ask-1' }))
  const approval = { id: 'ask-1', status: 'pending' }
  const requeue = jest.fn(async () => ({}))
  const app = mountSfc(webFile('components', 'fleet', 'FleetRunInspector.vue'), {
    alias: { '~/composables/useApprovalInbox': { useApprovalInbox: () => ({ get: async () => approval }) } },
    components: uiStubs,
    props: { slug: 'web', summary: detail },
    globals: {
      useAuth: () => ({ user: ref({ id: 'me' }) }),
      useI18n: enI18n,
      useAppToast: () => toast,
      useProjectPermissions: () => ({ permissions: ref(new Set(keys)) }),
      useFleetJobs: () => ({ get: async () => detail, cancel, requeue }),
    },
  })
  const find = (id: string) => app.one(`[data-testid="${id}"]`)
  const click = async (id: string) => {
    await (find(id)?.props.onClick as () => unknown)()
    await new Promise(resolve => setImmediate(resolve))
  }
  await new Promise(resolve => setImmediate(resolve))
  return { app, approval, detail, cancel, requeue, toast, click, find }
}

describe('run history inspector', () => {
  test('only the requester or an operator can cancel, and approval stays pending', async () => {
    const reader = await inspect({})
    expect(reader.find('run-cancel')).toBeUndefined()
    reader.app.unmount()
    const owner = await inspect({ requestedById: 'me' })
    await owner.click('run-cancel')
    expect(owner.cancel).not.toHaveBeenCalled()
    await owner.click('run-confirm')
    expect(owner.cancel).toHaveBeenCalledWith('job')
    expect(owner.app.text()).toContain('ask-1')
    expect(owner.find('run-cancel')).toBeUndefined()
    owner.approval.status = 'rejected'
    owner.app.setProps({ summary: { ...owner.detail } })
    await new Promise(resolve => setImmediate(resolve))
    expect(owner.find('run-cancel')).toBeDefined()
    expect(owner.app.text()).not.toContain('ask-1')
    owner.app.unmount()
  })

  test('retry uses detail to exclude invalid config edits and requires confirmation', async () => {
    const invalid = await inspect({ state: 'FAILED', configEdit: { mode: 'edit', result: { outcome: 'invalid' } } }, ['fleet.job.requeue'])
    expect(invalid.find('run-retry')).toBeUndefined()
    invalid.app.unmount()
    const failed = await inspect({ state: 'FAILED' }, ['fleet.job.requeue'])
    await failed.click('run-retry')
    expect(failed.requeue).not.toHaveBeenCalled()
    await failed.click('run-confirm')
    expect(failed.requeue).toHaveBeenCalledWith('job')
    expect(failed.app.emitted('changed')).toHaveLength(1)
    failed.app.unmount()
  })

  test('review needs a safe URL, a valid PR number and permission', async () => {
    for (const url of ['http://example.org/o/r/pull/1', 'https://example.org/o/r/pull/2147483648', 'javascript:alert(1)']) {
      const row = await inspect({ state: 'COMPLETED', resultPrUrl: url }, ['fleet.job.dispatch'])
      expect(row.find('run-review')).toBeUndefined()
      row.app.unmount()
    }
    const row = await inspect({ state: 'COMPLETED', resultPrUrl: 'https://example.org/o/r/pull/1' })
    expect(row.find('run-review')).toBeUndefined()
    row.app.unmount()
  })
})
