import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { ref, watch, computed, nextTick } from 'vue'
import { mountSfc, webFile, type FakeNode } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import type { ApprovableKey } from '../../lib/approval-policies'

// R3-39: on a project page the Policies section comes first, the key table after it, and the table
// lists only keys a project can apply to.
const page = webFile('pages', '[project]', 'approval-policies.vue')
const keys: ApprovableKey[] = [
  { key: 'agent.capabilities.update', scope: 'global', risk: 'high', floor: 'human', default: 'human' },
  { key: 'ticket.read', scope: 'project', risk: 'low', floor: 'none', default: 'none' },
  { key: 'fleet.job.read', scope: 'any', risk: 'low', floor: 'none', default: 'none' },
]

/** Every stub's name in document order (a depth-first walk of the rendered tree). */
function stubOrder(node: FakeNode): string[] {
  const own = node.props['data-stub'] ? [String(node.props['data-stub'])] : []
  return [...own, ...node.children.flatMap(stubOrder)]
}

const captured: { keys: ApprovableKey[] } = { keys: [] }
const keysStub = {
  props: ['keys', 'policies'],
  setup(props: { keys: ApprovableKey[] }) {
    captured.keys = props.keys
    return () => Vue.h('x-stub-stub', { 'data-stub': 'keys-table' })
  },
}
const listStub = { props: ['base', 'policies', 'canManage'], setup: () => () => Vue.h('x-stub-stub', { 'data-stub': 'policy-list' }) }
const dialogStub = { props: ['open', 'base', 'policy', 'keys'], setup: () => () => Vue.h('x-stub-stub', { 'data-stub': 'policy-dialog' }) }

async function mountPage() {
  const app = mountSfc(page, {
    components: uiStubs,
    alias: {
      '~/components/approvals/ApprovableKeysTable.vue': { __esModule: true, default: keysStub },
      '~/components/approvals/ApprovalPolicyList.vue': { __esModule: true, default: listStub },
      '~/components/approvals/ApprovalPolicyDialog.vue': { __esModule: true, default: dialogStub },
      '~/composables/useApprovalPolicies': {
        useApprovalPolicies: () => ({ policies: ref([]), keys: ref(keys), list: jest.fn(async () => undefined), loadKeys: jest.fn(async () => undefined), remove: jest.fn(async () => undefined) }),
      },
    },
    globals: {
      ref, computed, watch, nextTick, definePageMeta: () => undefined,
      useI18n: () => enI18n(),
      useRoute: () => ({ params: { project: 'web' } }),
      useProjectPermissions: () => projectPermissionsStub(['approval.policy.read']),
      useConfirm: () => ({ confirm: jest.fn(async () => false) }),
      useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
    },
  })
  for (let i = 0; i < 6; i += 1) {
    await new Promise(resolve => setImmediate(resolve))
    await nextTick()
  }
  return app
}

describe('project approval policies page order (R3-39)', () => {
  test('the Policies list comes before the approvable keys table', async () => {
    const app = await mountPage()
    const order = stubOrder(app.root)
    expect(order.indexOf('policy-list')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('policy-list')).toBeLessThan(order.indexOf('keys-table'))
    app.unmount()
  })

  test('the key table gets only keys a project scope can apply to', async () => {
    captured.keys = []
    const app = await mountPage()
    expect(captured.keys.map(entry => entry.key)).toEqual(['ticket.read', 'fleet.job.read'])
    app.unmount()
  })
})
