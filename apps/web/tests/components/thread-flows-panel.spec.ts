import { describe, expect, test, jest } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { nuxtUseState } from '../helpers/nuxt-use-state'
import { enI18n, toastRecorder } from '../helpers/fleet-harness'
import * as Vue from 'vue'
import { nextTick } from 'vue'
import type { FleetFlowDto, FleetFlowPage } from '~/lib/fleet-flows'
import { flowStateDotClass } from '~/lib/fleet-flows'
import { formatDateTime } from '~/lib/format-date-time'
import type { FakeNode } from '../helpers/mount-sfc'
const flow: FleetFlowDto = { id: 'f1', projectId: 'p1', repoId: 'r1', threadId: 't1', entry: 'THREAD', createdBy: { type: 'USER', id: 'u1' }, branch: 'main', specSha: 'sha', pinnedRunnerId: null, roles: { reviewer: 'r', supervisor: 's' }, costCapUsd: '9', spentUsd: '1', state: 'WAITING_ANSWER', approval: null, uiMockGap: null, uiMockGapAcked: false, stopReason: null, stopDetail: null, endedAt: null, createdAt: '', features: [], url: '' }
const page = (records: FleetFlowDto[]): FleetFlowPage => ({ records, total: records.length, current: 1, size: 20, hasNext: false, hasPrev: false })
async function mountPanel(records: FleetFlowDto[], keys = ['fleet.flow.read'], reject = false, repoId?: string) {
 const list = jest.fn(async (_page: number, _threadId?: string) => { if (reject) throw Error('nope'); return page(records) })
 const toast = toastRecorder()
 const mounted = mountSfc(webFile('components', 'fleet', 'threads', 'ThreadFlowsPanel.vue'), { props: { slug: 'web', threadId: 't1', ...(repoId === undefined ? {} : { repoId }) }, globals: { useState: nuxtUseState(), onMounted: Vue.onMounted, watch: Vue.watch, useI18n: () => enI18n(), useAppToast: () => toast, useProjectPermissions: () => ({ permissions: { value: { has: (key: string) => keys.includes(key) } } }), useFleetFlows: () => ({ list }) }, alias: { '~/composables/useFleetFlows': { useFleetFlows: () => ({ list }) } }, components: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } } })
 await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve))
 return { mounted, list, toast }
}
describe('ThreadFlowsPanel', () => {
 test('filters to the thread and links state rows; quietly hides empty, denied and failed reads', async () => {
  const shown = await mountPanel([flow]); expect(shown.list).toHaveBeenCalledWith(1, 't1'); expect(shown.mounted.text()).toContain('Waiting for answers'); expect(shown.mounted.find('a').some(a => a.props.href === '/web/flows/f1')).toBe(true); shown.mounted.unmount()
  const empty = await mountPanel([]); expect(empty.mounted.text()).toBe(''); empty.mounted.unmount()
  const denied = await mountPanel([flow], []); expect(denied.list).not.toHaveBeenCalled(); expect(denied.mounted.text()).toBe(''); denied.mounted.unmount()
  const failed = await mountPanel([flow], ['fleet.flow.read'], true); expect(failed.mounted.text()).toBe(''); expect(failed.toast.errors).toHaveLength(0); failed.mounted.unmount()
 })
})
describe('ThreadFlowsPanel repoId filter (#682)', () => {
 test('shows only the flows of that repository, and every flow without the prop', async () => {
  const other: FleetFlowDto = { ...flow, id: 'f2', repoId: 'r2' }
  const scoped = await mountPanel([flow, other], ['fleet.flow.read'], false, 'r2')
  expect(scoped.mounted.find('a').map(a => a.props.href)).toEqual(['/web/flows/f2']); scoped.mounted.unmount()
  const none = await mountPanel([flow], ['fleet.flow.read'], false, 'r9'); expect(none.mounted.text()).toBe(''); none.mounted.unmount()
  const all = await mountPanel([flow, other]); expect(all.mounted.find('a').map(a => a.props.href)).toEqual(['/web/flows/f1', '/web/flows/f2']); all.mounted.unmount()
 })
})

/**
 * US-006: a flow row says what the flow is about the way the flows page does — its features (or its state when it has
 * none), the state with its dot, the spend against the cap, and when it started.
 */
describe('US-006 ThreadFlowsPanel: what a flow is about', () => {
 const createdAt = '2026-01-01T00:00:00.000Z'
 const feature = (name: string): FleetFlowDto['features'][number] => ({ feature: name, specPath: '', branch: null, dependsOn: [], state: 'RUNNING', currentStep: null, prNumber: null, questionsJobId: null, questions: null, answers: null, answeredAt: null })
 const rowFlow = (over: Partial<FleetFlowDto> = {}): FleetFlowDto => ({ ...flow, spentUsd: '1.5000', costCapUsd: '9.0000', createdAt, features: [feature('login'), feature('logout')], ...over })
 /** The class lists of a node and everything under it, so a test can look for the state dot's token. */
 const classLists = (node: FakeNode): string[] => [String(node.props.class ?? ''), ...node.children.flatMap(classLists)]

 test('AC-1: the link of a flow with the features login and logout has the text login, logout and the text-link class', async () => {
  const m = await mountPanel([rowFlow()])
  const link = m.mounted.find('a')[0]
  expect(m.mounted.textOf(link)).toBe('login, logout')
  expect(String(link.props.class)).toContain('text-link')
  m.mounted.unmount()
 })

 test('AC-2: the link of a flow without features and with the state COMPLETED has the text Completed', async () => {
  const m = await mountPanel([rowFlow({ features: [], state: 'COMPLETED' })])
  const link = m.mounted.find('a')[0]
  expect(m.mounted.textOf(link)).toBe('Completed')
  expect(String(link.props.class)).toContain('text-link')
  const state = m.mounted.one('[data-testid="thread-flow-state"]')
  expect(state && m.mounted.textOf(state)).toBe('Completed')
  m.mounted.unmount()
 })

 test('AC-3: the row of a flow with the state WAITING_ANSWER shows the text Waiting for answers beside its link, with the dot of flowStateDotClass', async () => {
  const m = await mountPanel([rowFlow({ state: 'WAITING_ANSWER' })])
  const row = m.mounted.one('[data-testid="thread-flow-row"]')
  expect(row).toBeDefined()
  const state = m.mounted.one('[data-testid="thread-flow-state"]')
  expect(state && m.mounted.textOf(state)).toBe('Waiting for answers')
  expect(state !== undefined && row !== undefined && row.children.includes(state)).toBe(true)
  expect(classLists(state as FakeNode).some(name => name.includes(flowStateDotClass('WAITING_ANSWER')))).toBe(true)
  expect(m.mounted.textOf(m.mounted.find('a')[0])).toBe('login, logout')
  m.mounted.unmount()
 })

 test('AC-4: the row of a flow with spentUsd 1.5000 and costCapUsd 9.0000 shows $1.50 / $9.00', async () => {
  const m = await mountPanel([rowFlow({ spentUsd: '1.5000', costCapUsd: '9.0000' })])
  const row = m.mounted.one('[data-testid="thread-flow-row"]')
  expect(row).toBeDefined()
  expect(m.mounted.textOf(row as FakeNode)).toContain('$1.50 / $9.00')
  m.mounted.unmount()
 })

 test('AC-5: the row of a flow has a time element whose datetime is the flow createdAt, with the local date as its text', async () => {
  const m = await mountPanel([rowFlow()])
  await nextTick()
  const time = m.mounted.one('time')
  expect(time?.props.datetime).toBe(createdAt)
  expect(m.mounted.textOf(time as FakeNode)).toBe(formatDateTime(createdAt, undefined))
  m.mounted.unmount()
 })
})
