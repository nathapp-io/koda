import { afterEach, describe, expect, test } from '@jest/globals'
import { mountSfc, webFile, type Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'

let app: Mounted | null = null
afterEach(() => { app?.unmount(); app = null })

function mount(props: Record<string, unknown> = {}): Mounted {
  app = mountSfc(webFile('components', 'fleet', 'mocks', 'MockLiveSwitch.vue'), {
    props: {
      available: true, on: false, status: 'idle', refusal: null, costUsd: null, maxCostUsd: null, turnedOff: false, ...props,
    },
    globals: { useI18n: enI18n },
    components: uiStubs,
  })
  return app
}
const at = (mounted: Mounted, id: string) => mounted.one(`[data-testid="${id}"]`)
const textAt = (mounted: Mounted, id: string): string => {
  const found = at(mounted, id)
  return found ? mounted.textOf(found) : ''
}

describe('MockLiveSwitch', () => {
  test('is not rendered when unavailable', () => {
    const mounted = mount({ available: false, on: true })
    expect(at(mounted, 'mock-live')).toBeUndefined()
    expect(mounted.text()).toBe('')
  })

  test('says in place of the switch that it turned itself off with comments unsent', () => {
    const mounted = mount({ available: false, turnedOff: true })
    expect(textAt(mounted, 'mock-live-turned-off'))
      .toBe('Live edit turned off. Your comments are saved; they have not been sent.')
    expect(at(mounted, 'mock-live-switch')).toBeUndefined()
  })

  test('says an undelivered message is retried on the next save, not on the next change', () => {
    const line = textAt(mount({ on: true, status: 'undelivered', refusal: 'Did not arrive' }), 'mock-live-status')
    expect(line).toContain('Did not arrive')
    expect(line).toContain('Your comments are saved. They will be sent when you save another comment, or press Send to agent.')
  })

  test('shows the labelled switch and the paid-turn hint, with no status or cost while off', () => {
    const mounted = mount({ costUsd: '1.20', maxCostUsd: '5.00' })
    expect(mounted.text()).toContain('Live edit: send each comment as I save it')
    expect(mounted.text()).toContain('Each send starts a paid agent turn.')
    expect(at(mounted, 'mock-live-switch')?.props.checked).toBe(false)
    expect(at(mounted, 'mock-live-status')).toBeUndefined()
    expect(at(mounted, 'mock-live-cost')).toBeUndefined()
  })

  test('emits the choice', () => {
    const mounted = mount()
    const update = at(mounted, 'mock-live-switch')?.props['onUpdate:checked'] as (value: boolean) => void
    update(true)
    expect(mounted.emitted('toggle')).toEqual([[true]])
  })

  test.each([
    ['working', 'Sending…'],
    ['holding', 'The agent is working. Your comments will be sent when it finishes.'],
    ['waitingApproval', 'Waiting for approval before your comments are sent.'],
    ['heldIdle', 'Your comments will be sent after the next change in the thread.'],
  ])('says what is happening while %s', (status, line) => {
    expect(textAt(mount({ on: true, status }), 'mock-live-status')).toBe(line)
  })

  test('shows a refusal as text, with what happens next', () => {
    const mounted = mount({ on: true, status: 'refused', refusal: '<img src=x onerror=1>' })
    expect(textAt(mounted, 'mock-live-status')).toContain('<img src=x onerror=1>')
    expect(textAt(mounted, 'mock-live-status'))
      .toContain('Your comments are saved. They will be sent after the next change in the thread, or press Send to agent.')
    expect(mounted.find('img')).toHaveLength(0)
  })

  test('shows the cost while on, and none when it is unknown', () => {
    expect(textAt(mount({ on: true, costUsd: '1.20', maxCostUsd: '5.00' }), 'mock-live-cost')).toBe('$1.20 of $5.00')
    app?.unmount()
    expect(at(mount({ on: true }), 'mock-live-cost')).toBeUndefined()
  })
})

describe('MockLiveSwitch: follow latest', () => {
  test('is offered only while live edit is on, and emits the choice', () => {
    expect(at(mount(), 'mock-live-follow')).toBeUndefined()
    app?.unmount()
    const mounted = mount({ on: true, follow: true })
    expect(mounted.text()).toContain('Follow latest version')
    expect(at(mounted, 'mock-live-follow')?.props.checked).toBe(true)
    const update = at(mounted, 'mock-live-follow')?.props['onUpdate:checked'] as (value: boolean) => void
    update(false)
    expect(mounted.emitted('follow')).toEqual([[false]])
  })

  test('says which version waits for the comment being written', () => {
    expect(textAt(mount({ on: true, waitingVersion: 4 }), 'mock-live-follow-waiting'))
      .toBe('v4 is ready. It will be shown when you finish this comment.')
    app?.unmount()
    expect(at(mount({ on: true }), 'mock-live-follow-waiting')).toBeUndefined()
  })
})
