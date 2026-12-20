import { afterEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'
import type { ThreadFlowStatus } from '~/lib/thread-flow-status'

const file = webFile('components', 'fleet', 'threads', 'ThreadFlowStrip.vue')
const status = (over: Partial<ThreadFlowStatus> = {}): ThreadFlowStatus => ({
  flowId: 'f1', repoId: 'r1', feature: 'feature', kind: 'running',
  stages: [
    { stage: 'SPEC_REVIEW', state: 'done' }, { stage: 'PLAN', state: 'current' },
    { stage: 'RUN', state: 'pending' }, { stage: 'REVIEW', state: 'pending' },
  ],
  nextStage: 'RUN', currentStep: 'PLAN', currentJobId: 'j1', stepStartedAt: null,
  spentUsd: '0.04', costCapUsd: '1.00', stopReason: null, stopDetail: null,
  prNumber: null, questionCount: 0, liveCount: 1, ...over,
})
const mount = (value: ThreadFlowStatus | null, slug = 'acme') => mountSfc(file, {
  components: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } }, globals: { ...Vue, useI18n: () => enI18n() }, props: { slug, status: value },
})

afterEach(() => jest.useRealTimers())

describe('ThreadFlowStrip (US-004)', () => {
  test('AC-1: null status renders no strip', () => {
    const app = mount(null)
    expect(app.one('[data-testid="thread-flow-strip"]')).toBeUndefined()
    app.unmount()
  })
  test('AC-2: running PLAN renders its translated label', () => {
    const app = mount(status())
    expect(app.text()).toContain('Plan running — nothing needed from you')
    app.unmount()
  })
  test('AC-3: running status says nothing is needed', () => {
    const app = mount(status())
    expect(app.text()).toContain('nothing needed from you')
    app.unmount()
  })
  test('AC-4: next RUN stage is translated', () => {
    const app = mount(status())
    expect(app.text()).toContain('next: Run')
    app.unmount()
  })
  test('AC-5: current job links to its project fleet job', () => {
    const app = mount(status())
    expect(app.find('a').some(link => link.props.href === '/acme/fleet/jobs/j1')).toBe(true)
    app.unmount()
  })
  test('AC-6: no current job has no job link', () => {
    const app = mount(status({ currentJobId: null }))
    expect(app.find('a').some(link => String(link.props.href).includes('/fleet/jobs/'))).toBe(false)
    app.unmount()
  })
  test('AC-7/AC-8: elapsed time updates every ten seconds', async () => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:01:10Z'), doNotFake: ['setImmediate'] })
    const app = mount(status({ stepStartedAt: '2026-01-01T00:00:00Z' }))
    expect(app.text()).toContain('1m 10s')
    await jest.advanceTimersByTimeAsync(10_000)
    expect(app.text()).toContain('1m 20s')
    app.unmount()
  })
  test('AC-9: needs status names the question count', () => {
    const app = mount(status({ kind: 'needs', questionCount: 2 }))
    expect(app.text()).toContain('2')
    expect(app.text()).toContain('question')
    app.unmount()
  })
  test('AC-10: Go to it emits needs-you', () => {
    const app = mount(status({ kind: 'needs', questionCount: 2 }))
    const button = app.find('button').find(node => app.textOf(node).includes('Go to it'))
    expect(button).toBeDefined()
    ;(button?.props.onClick as (() => void) | undefined)?.()
    expect(app.emitted('needs-you')).toHaveLength(1)
    app.unmount()
  })
  test('AC-11: waiting merge links to the flow', () => {
    const app = mount(status({ kind: 'waiting_merge' }))
    expect(app.find('a').some(link => link.props.href === '/acme/flows/f1')).toBe(true)
    app.unmount()
  })
  test('AC-16: missing step start renders no elapsed time', () => {
    const app = mount(status({ stepStartedAt: null }))
    expect(app.one('[data-testid="thread-flow-elapsed"]')).toBeUndefined()
    app.unmount()
  })
})
