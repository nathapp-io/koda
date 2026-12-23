import { describe, expect, test, jest } from '@jest/globals'
import { nextTick } from 'vue'
import { formatDateTime } from '~/lib/format-date-time'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, toastRecorder } from '../helpers/fleet-harness'
import type { FleetFlowDto, FleetFlowPage } from '~/lib/fleet-flows'

const flow = (id: string): FleetFlowDto => ({ id, projectId: 'p1', repoId: 'r1', threadId: null, entry: 'THREAD', createdBy: { type: 'USER', id: 'u1' }, branch: 'main', specSha: 'sha', pinnedRunnerId: null, roles: { reviewer: 'r', supervisor: 's' }, costCapUsd: '9.0000', spentUsd: '1.2500', state: 'RUNNING', approval: null, uiMockGap: null, uiMockGapAcked: false, stopReason: null, stopDetail: null, endedAt: null, createdAt: '2026-01-01T00:00:00.000Z', features: ['alpha','beta'].map(feature => ({ feature, specPath: '', branch: null, dependsOn: [], state: 'RUNNING', currentStep: null, prNumber: null, questionsJobId: null, questions: null, answers: null, answeredAt: null, mockPaths: [], mockRefsMissing: [] })), url: '' })
const page = (records: FleetFlowDto[], over: Partial<FleetFlowPage> = {}): FleetFlowPage => ({ records, total: records.length, current: 1, size: 20, hasNext: false, hasPrev: false, ...over })
async function mountList(result: FleetFlowPage | Error, rejectAfterFirst = false) {
  const list = jest.fn(async (current: number) => { if (result instanceof Error || (rejectAfterFirst && current > 1)) throw result instanceof Error ? result : new Error('read failed'); return { ...result, current } })
  const toast = toastRecorder()
  const mounted = mountSfc(webFile('pages', '[project]', 'flows', 'index.vue'), { globals: { useRoute: () => ({ params: { project: 'web' } }), useI18n: () => enI18n(), useAppToast: () => toast, useFleetFlows: () => ({ list }), formatUsd: (v: string) => `$${Number(v).toFixed(2)}`, useLocalePath: () => (p: string) => p }, alias: { '~/composables/useFleetFlows': { useFleetFlows: () => ({ list }) } }, components: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } } })
  await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve))
  return { mounted, list, toast }
}
describe('project fleet flows list', () => {
  test('loads page one with linked rows, feature names, spend, cap and pagination', async () => {
    const m = await mountList(page([flow('f1')], { hasNext: true }))
    expect(m.list).toHaveBeenCalledWith(1)
    expect(m.mounted.find('a').some(a => a.props.href === '/web/flows/f1')).toBe(true)
    expect(m.mounted.text()).toContain('alpha'); expect(m.mounted.text()).toContain('Running')
    expect(m.mounted.text()).toContain('$1.25'); expect(m.mounted.text()).toContain('$9.00')
    const next = m.mounted.find('button').find(b => b.props['data-testid'] === 'flows-next')
    await (next?.props.onClick as () => Promise<void>)(); expect(m.list).toHaveBeenLastCalledWith(2)
    expect(m.mounted.find('button').find(b => b.props['data-testid'] === 'flows-prev')?.props.disabled).toBe(true)
    m.mounted.unmount()
  })
  test('created time is formatted in the viewer zone, never raw ISO', async () => {
    const m = await mountList(page([flow('f1')]))
    await nextTick()
    expect(m.mounted.text()).toContain(formatDateTime('2026-01-01T00:00:00.000Z', undefined))
    expect(m.mounted.text()).not.toContain('2026-01-01T00:00:00.000Z')
    m.mounted.unmount()
  })
  test('a later list failure clears previously displayed rows', async () => {
    const m = await mountList(page([flow('old')], { hasNext: true }), true)
    expect(m.mounted.find('[data-testid="fleet-flow-row"]')).toHaveLength(1)
    const next = m.mounted.find('button').find(b => b.props['data-testid'] === 'flows-next')
    await (next?.props.onClick as () => Promise<void>)()
    expect(m.list).toHaveBeenLastCalledWith(2)
    expect(m.mounted.find('[data-testid="fleet-flow-row"]')).toHaveLength(0)
    expect(m.mounted.find('a')).toHaveLength(0)
    m.mounted.unmount()
  })
  test('empty state and failure toast without rows', async () => {
    const empty = await mountList(page([])); expect(empty.mounted.text()).toContain('No flows yet'); empty.mounted.unmount()
    const err = new Error('read failed'); const failed = await mountList(err)
    expect(failed.toast.errors).toContain('read failed'); expect(failed.mounted.find('a')).toHaveLength(0); failed.mounted.unmount()
  })
})

describe('R3-28: flows list is a styled table with chips and a whole-row link', () => {
  test('each state is a chip carrying its state code and a status dot', async () => {
    const m = await mountList(page([flow('f1')]))
    const chip = m.mounted.find('[data-testid="fleet-flow-state"]')
    expect(chip).toHaveLength(1)
    expect(chip[0].props['data-state']).toBe('RUNNING')
    expect(String(chip[0].props.class)).toContain('rounded-md')
    m.mounted.unmount()
  })

  test('the whole row is clickable: its first link stretches over the row, and the row has a hover state', async () => {
    const m = await mountList(page([flow('f1')]))
    const row = m.mounted.find('[data-testid="fleet-flow-row"]')[0]
    expect(String(row.props.class)).toContain('relative')
    expect(String(row.props.class)).toContain('hover:bg-muted')
    const link = m.mounted.find('a')[0]
    expect(String(link.props.class)).toContain('after:absolute')
    expect(String(link.props.class)).toContain('after:inset-0')
    m.mounted.unmount()
  })

  test('headers align with their cells: every header is left-aligned, none is centred', async () => {
    const m = await mountList(page([flow('f1')]))
    const headers = m.mounted.find('th')
    expect(headers.length).toBeGreaterThan(0)
    for (const header of headers) {
      expect(String(header.props.class)).toContain('text-left')
      expect(String(header.props.class)).not.toContain('text-center')
    }
    m.mounted.unmount()
  })

  test('pagination names the current page between Previous and Next', async () => {
    const m = await mountList(page([flow('f1')], { hasNext: true }))
    const nav = m.mounted.find('nav')[0]
    expect(m.mounted.textOf(nav)).toContain('Page 1')
    expect(String(m.mounted.find('button').find(b => b.props['data-testid'] === 'flows-next')?.props.class)).toContain('border')
    m.mounted.unmount()
  })
})

