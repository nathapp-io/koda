import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import type { TicketStatus } from '../../lib/ticket-board'

const now = new Date('2027-01-02T12:00:00Z')
const row = (ref: string, status: TicketStatus, updatedAt = now.toISOString()) => ({ id: ref, ref, title: ref, type: 'BUG' as const, priority: 'HIGH' as const, status, updatedAt })

const all = [
  row('NEW', 'CREATED'), row('CONFIRMED', 'VERIFIED'), row('WORK', 'IN_PROGRESS'), row('CHECK', 'VERIFY_FIX'),
  row('CLOSED', 'CLOSED'), row('REJECTED', 'REJECTED'), row('OLD', 'CLOSED', '2026-11-01T00:00:00Z'),
]

function mountBoard(tickets = all, filtering = false) {
  return mountSfc(webFile('components', 'TicketBoard.vue'), {
    props: { tickets, filtering, projectSlug: 'web' },
    globals: { useI18n: () => enI18n() },
    components: { ...uiStubs, TicketCard: { props: ['ticket'], emits: ['open', 'changed'], template: '<button data-testid="card" @click="$emit(\'open\')" @dblclick="$emit(\'changed\')">{{ ticket.ref }}</button>' } },
  })
}
type App = ReturnType<typeof mountBoard>
const lane = (app: App, name: string) => app.one(`[data-testid="board-lane-${name}"]`)
function cards(app: App, name: string): string[] {
  const within = lane(app, name)
  return app.find('[data-testid="card"]').filter((node) => {
    for (let at = node.parent; at; at = at.parent) if (at === within) return true
    return false
  }).map(node => app.textOf(node))
}
async function click(app: App, testId: string) {
  (app.one(`[data-testid="${testId}"]`)?.props.onClick as () => void)()
  await nextTick()
}

beforeEach(() => { jest.useFakeTimers({ now, doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] }) })
afterEach(() => { jest.useRealTimers() })

describe('ticket board', () => {
  test('puts each ticket in its lane, a confirmed report first', () => {
    const app = mountBoard()
    expect(cards(app, 'todo')).toEqual(['CONFIRMED', 'NEW'])
    expect(cards(app, 'progress')).toEqual(['WORK'])
    expect(cards(app, 'check')).toEqual(['CHECK'])
    app.unmount()
  })

  test('finished tickets open on request: the last seven days first, then the older ones', async () => {
    const app = mountBoard()
    expect(cards(app, 'done')).toEqual([])
    expect(app.one('[data-testid="board-done-toggle"]')?.props['aria-expanded']).toBe(false)
    await click(app, 'board-done-toggle')
    expect(cards(app, 'done')).toEqual(['CLOSED', 'REJECTED'])
    expect(app.text()).toContain('Show 1 older')
    await click(app, 'board-done-older')
    expect(cards(app, 'done')).toEqual(['CLOSED', 'REJECTED', 'OLD'])
    await click(app, 'board-done-toggle')
    expect(cards(app, 'done')).toEqual([])
    app.unmount()
  })

  test('when only old tickets are finished they can still be reached', async () => {
    const app = mountBoard([row('OLD', 'CLOSED', '2026-11-01T00:00:00Z')])
    await click(app, 'board-done-toggle')
    await click(app, 'board-done-older')
    expect(cards(app, 'done')).toEqual(['OLD'])
    app.unmount()
  })

  test('a filter shows every match, finished and old ones too, and leaves out the empty lanes', () => {
    const app = mountBoard([row('OLD', 'REJECTED', '2026-11-01T00:00:00Z')], true)
    expect(cards(app, 'done')).toEqual(['OLD'])
    for (const name of ['todo', 'progress', 'check']) expect(lane(app, name)).toBeUndefined()
    expect(app.one('[data-testid="board-done-toggle"]')).toBeUndefined()
    app.unmount()
  })

  test('an empty lane says so', () => {
    const app = mountBoard([])
    expect(app.text()).toContain('Nothing to start.')
    expect(app.text()).toContain('No fix waits for a check.')
    expect(app.one('[data-testid="board-done-toggle"]')).toBeUndefined()
    app.unmount()
  })

  test('each lane is named by its heading', () => {
    const app = mountBoard()
    for (const name of ['todo', 'progress', 'check', 'done']) {
      const id = lane(app, name)?.props['aria-labelledby']
      expect(app.find('h2').some(heading => heading.props.id === id)).toBe(true)
    }
    app.unmount()
  })

  test('passes on an opened ticket and a change', () => {
    const app = mountBoard([row('WORK', 'IN_PROGRESS')])
    const card = app.one('[data-testid="card"]')
    ;(card?.props.onClick as () => void)()
    ;(card?.props.onDblclick as () => void)()
    expect(app.emitted('open-ticket')).toHaveLength(1)
    expect(app.emitted('changed')).toHaveLength(1)
    app.unmount()
  })
})
