import { describe, expect, test } from '@jest/globals'
import { nextTick, ref } from 'vue'
import { mountSfc, webFile, type FakeNode, type Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import type { ApprovableKey } from '../../lib/approval-policies'

// R3-39: the key table is collapsed by default, has a search filter, and gives each risk its own chip.
const table = webFile('components', 'approvals', 'ApprovableKeysTable.vue')
const keys: ApprovableKey[] = [
  { key: 'ticket.read', scope: 'project', risk: 'low', floor: 'none', default: 'none' },
  { key: 'ticket.create', scope: 'project', risk: 'medium', floor: 'self', default: 'self' },
  { key: 'ticket.delete', scope: 'project', risk: 'high', floor: 'agent', default: 'self' },
  { key: 'role.manage', scope: 'any', risk: 'critical', floor: 'human', default: 'human' },
]

function mountTable(): Mounted {
  return mountSfc(table, {
    props: { keys, policies: [] },
    components: uiStubs,
    globals: { useI18n: () => enI18n(), ref },
  })
}

const riskChip = (app: Mounted, risk: string): FakeNode => app.find(`[data-risk="${risk}"]`)[0] as FakeNode

describe('ApprovableKeysTable (R3-39)', () => {
  test('the key list is collapsed by default and says how many keys it holds', () => {
    const app = mountTable()
    const details = app.one('details')
    expect(details).toBeDefined()
    expect(details?.props.open).toBeFalsy()
    expect(app.text()).toContain('Approvable keys (4)')
    app.unmount()
  })

  test('the search filter narrows the rows by key name', async () => {
    const app = mountTable()
    const search = app.find('[data-stub="input"]').find(node => node.props['data-testid'] === 'approvable-keys-search') as FakeNode
    expect(app.find('[data-testid="approvable-key-row"]')).toHaveLength(4)
    ;(search.props['onUpdate:modelValue'] as (value: string) => void)('TICKET')
    await nextTick()
    expect(app.find('[data-testid="approvable-key-row"]').map(row => row.props['data-key'])).toEqual(['ticket.read', 'ticket.create', 'ticket.delete'])
    app.unmount()
  })

  test('each risk level has its own chip style, so medium and critical do not look alike', () => {
    const app = mountTable()
    const classes = ['low', 'medium', 'high', 'critical'].map(risk => String(riskChip(app, risk).props.class))
    expect(new Set(classes).size).toBe(4)
    expect(String(riskChip(app, 'critical').props.class)).toContain('bg-priority-critical')
    expect(String(riskChip(app, 'medium').props.class)).toContain('text-priority-medium')
    app.unmount()
  })
})
