import { describe, expect, test } from '@jest/globals'
import { computed, nextTick } from 'vue'
import { formatDateTime } from '~/lib/format-date-time'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'

const file = webFile('components', 'fleet', 'FleetJobTimeline.vue')
const mount = (events: unknown[]) =>
  mountSfc(file, { props: { events, hasMore: false, loading: false }, globals: { computed, useI18n: () => enI18n() }, components: uiStubs })

const ev = (seq: number, type: string, payload: Record<string, unknown>, runnerSeq: number | null = null) => ({
  id: `e${seq}`, seq, leaseEpoch: 1, runnerSeq, type, payload, createdAt: '2026-11-30T00:00:00.000Z',
})

describe('FleetJobTimeline steps and reasons (R3-30)', () => {
  test('steps are numbered from 1 without gaps, even when the stored seq skips (runner rows are dropped)', async () => {
    const m = mount([
      ev(1, 'state', { to: 'RUNNING' }),
      ev(2, 'state', { to: 'RUNNING' }, 9),
      ev(4, 'lifecycle', { level: 'info', message: 'started' }),
      ev(5, 'log', { text: 'hi' }),
    ])
    await nextTick()
    const steps = m.find('[data-testid="fleet-job-event-step"]')
    expect(steps.map((s) => m.textOf(s).trim())).toEqual(['1', '2', '3'])
    m.unmount()
  })

  test('six bare status updates show as one row that says how many', async () => {
    const m = mount([1, 2, 3, 4, 5, 6].map((seq) => ev(seq, 'snapshot', {})))
    await nextTick()
    const rows = m.find('[data-testid="fleet-job-event"]')
    expect(rows).toHaveLength(1)
    expect(m.textOf(rows[0])).toContain('Status update x6')
    m.unmount()
  })

  test('an internal crash reason shows plain copy, with the raw reason kept as secondary text', async () => {
    const m = mount([
      ev(1, 'state', { from: 'RUNNING', to: 'CRASHED', reason: 'readopt rejected: thread session ended by a runner restart' }),
    ])
    await nextTick()
    const text = m.textOf(m.find('[data-testid="fleet-job-event"]')[0])
    expect(text).toContain('The runner restarted while this thread session was running.')
    expect(m.textOf(m.find('[data-testid="fleet-job-event-raw-reason"]')[0])).toBe('readopt rejected: thread session ended by a runner restart')
    m.unmount()
  })

  test('a job that could not get its secrets shows the words, with the stored reason kept as secondary text', async () => {
    const m = mount([ev(1, 'state', { from: 'ASSIGNED', to: 'FAILED', reason: 'spawn failed: job variables: timeout' })])
    await nextTick()
    const text = m.textOf(m.find('[data-testid="fleet-job-event"]')[0])
    expect(text).toContain("This job's secrets did not arrive in time.")
    expect(m.textOf(m.find('[data-testid="fleet-job-event-raw-reason"]')[0])).toBe('spawn failed: job variables: timeout')
    m.unmount()
  })
})

describe('FleetJobTimeline masked variable notices', () => {
  test.each([
    ['open_network', "this repository's nax sandbox does not limit the network."],
    ['no_helper', "the runner's secret helper is not switched on."],
    ['nax_version', 'the runner needs nax 0.96.22 or newer.'],
    ['external_agent', 'this job uses an external agent.'],
    ['repository_masks', "the repository's nax config sets its own."],
  ])('a %s notice shows the words and the names', async (reason, words) => {
    const m = mount([ev(1, 'lifecycle', { level: 'warn', message: `masked variables withheld: ${reason} (API_KEY, OTHER_KEY)` })])
    await nextTick()
    const text = m.textOf(m.find('[data-testid="fleet-job-event"]')[0])
    expect(text).toContain(`Runner warn: Masked variables were left out: ${words}`)
    expect(text).toContain('Variables: API_KEY, OTHER_KEY')
    expect(text).not.toContain('masked variables withheld')
    m.unmount()
  })

  test('a notice with an unknown reason shows the line as the runner wrote it', async () => {
    const m = mount([ev(1, 'lifecycle', { level: 'warn', message: 'masked variables withheld: something_new (API_KEY)' })])
    await nextTick()
    expect(m.textOf(m.find('[data-testid="fleet-job-event"]')[0])).toContain('Runner warn: masked variables withheld: something_new (API_KEY)')
    m.unmount()
  })
})

describe('FleetJobTimeline folded time span (R3-30 follow-up)', () => {
  test('a folded status-update row shows its first and last time', async () => {
    const m = mount([
      { ...ev(1, 'snapshot', {}), createdAt: '2026-11-30T10:00:00.000Z' },
      { ...ev(2, 'snapshot', {}), createdAt: '2026-11-30T10:09:00.000Z' },
    ])
    await nextTick()
    const timeCell = m.find('[data-testid="fleet-job-event-time"]')[0]
    expect(m.textOf(timeCell)).toContain(formatDateTime('2026-11-30T10:00:00.000Z', undefined))
    expect(m.textOf(timeCell)).toContain(formatDateTime('2026-11-30T10:09:00.000Z', undefined))
    m.unmount()
  })
})
