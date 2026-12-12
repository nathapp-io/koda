import { describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'

const header = webFile('components', 'TicketHeader.vue')
const ticket = { id: 't1', ref: 'WEB-3', title: 'Add CSV export', type: 'ENHANCEMENT', priority: 'HIGH', status: 'CREATED', createdAt: '2026-10-07T00:00:00.000Z' }
const href = { path: '/web/fleet/dispatch', query: { command: 'PLAN', tickets: 'WEB-3', feature: 'web-3-add-csv-export' } }

function mountHeader(props: Record<string, unknown>) {
  return mountSfc(header, {
    // Editing mode renders the priority select; plain tags keep the output free of resolve warnings.
    components: { ...uiStubs, Select: 'div', SelectTrigger: 'div', SelectValue: 'span', SelectContent: 'div', SelectItem: 'div' },
    props: { ticket, editing: false, editTitle: '', editPriority: 'HIGH', ...props },
    globals: { useI18n: () => ({ ...enI18n(), locale: Vue.ref('en') }) },
  })
}

describe('TicketHeader next-step actions', () => {
  const nextStep = { labelKey: 'fleet.tickets.next.writeSpec', href: { path: '/web/threads/new', query: { ticket: 'WEB-3' } } }
  const reviewStep = { labelKey: 'fleet.tickets.next.review', href: { path: '/web/fleet/dispatch', query: { command: 'REVIEW' } }, fixHref: { path: '/web/fleet/dispatch', query: { command: 'FIX' } } }

  test('AC-8 and AC-9 renders the translated primary action and its target', () => {
    const app = mountHeader({ nextStep })
    const link = app.one('[data-testid="ticket-primary-action"]')
    expect(link?.props.to).toEqual(nextStep.href)
    expect(link && app.textOf(link).trim()).toBe('Write a spec')
    app.unmount()
  })

  test('AC-10 renders the Fix PR action when a fix target exists', () => {
    const app = mountHeader({ nextStep: reviewStep })
    const link = app.one('[data-testid="ticket-fix-pr"]')
    expect(link && app.textOf(link).trim()).toBe('Fix PR')
    expect(link?.props.to).toEqual(reviewStep.fixHref)
    app.unmount()
  })

  test('AC-11 and AC-12 null next step hides the primary action but preserves dispatch', () => {
    const app = mountHeader({ nextStep: null, dispatchHref: href })
    expect(app.one('[data-testid="ticket-primary-action"]')).toBeUndefined()
    expect(app.one('[data-testid="ticket-fleet-dispatch"]')).toBeDefined()
    app.unmount()
  })

  test('AC-13 editing mode hides next-step actions', () => {
    const app = mountHeader({ nextStep, editing: true })
    expect(app.one('[data-testid="ticket-primary-action"]')).toBeUndefined()
    app.unmount()
  })
})

describe('TicketHeader Dispatch link (C9 §4, D461)', () => {
  test('renders the link with the given target', () => {
    const app = mountHeader({ dispatchHref: href })
    const link = app.one('[data-testid="ticket-fleet-dispatch"]')
    expect(link?.props.to).toEqual(href)
    expect(link && app.textOf(link).trim()).toBe('Dispatch')
    app.unmount()
  })

  test('hidden without a target and while editing', () => {
    for (const props of [{}, { dispatchHref: null }, { dispatchHref: href, editing: true }]) {
      const app = mountHeader(props)
      expect(app.one('[data-testid="ticket-fleet-dispatch"]')).toBeUndefined()
      app.unmount()
    }
  })
})

test('R3-18: in edit mode the title is a wrapping textarea, so a long title is not cut off', () => {
  const app = mountSfc(webFile('components', 'TicketHeader.vue'), {
    props: { ticket: { id: 't1', ref: 'WEB-1', title: 'A long title', type: 'BUG', priority: 'HIGH', status: 'CREATED', createdAt: '2026-01-01T00:00:00Z' }, editing: true, editTitle: 'A long title', editPriority: 'HIGH' },
    components: uiStubs,
    globals: { useI18n: () => ({ t: (key: string) => key }) },
  })
  const field = app.one('[data-testid="ticket-title-input"]')
  expect(field).toBeDefined()
  expect(field?.props['data-stub'] ?? field?.tag).toMatch(/textarea/)
  app.unmount()
})

test('R3-18 review: Enter saves instead of adding a newline, and pasted line breaks become spaces', () => {
  const app = mountSfc(webFile('components', 'TicketHeader.vue'), {
    props: { ticket: { id: 't1', ref: 'WEB-1', title: 'T', type: 'BUG', priority: 'HIGH', status: 'CREATED', createdAt: '2026-01-01T00:00:00Z' }, editing: true, editTitle: 'T', editPriority: 'HIGH' },
    components: uiStubs,
    globals: { useI18n: () => ({ t: (key: string) => key }) },
  })
  const field = app.one('[data-testid="ticket-title-input"]')
  const preventDefault = () => undefined
  ;(field?.props.onKeydown as (event: unknown) => void)({ key: 'Enter', shiftKey: false, preventDefault })
  expect(app.emitted('save')).toHaveLength(1)
  ;(field?.props['onUpdate:modelValue'] as (value: string) => void)('Fix login\r\nnow')
  expect(app.emitted('update:editTitle')?.at(-1)).toEqual(['Fix login now'])
  app.unmount()
})
