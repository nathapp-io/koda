import { describe, expect, test } from '@jest/globals'
import { computed, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { uiStubs, enI18n } from '../helpers/fleet-harness'

const header = webFile('components', 'TicketHeader.vue')
const ticket = { id: 't1', ref: 'KODA-7', title: 'Example', type: 'TASK' as const, priority: 'HIGH' as const, status: 'CREATED' as const, createdAt: '2026-01-01T00:00:00Z' }
const selectStub = { template: '<div data-testid="type-select"><slot /></div>' }
const itemStub = { props: ['value'], template: '<option :value="value"><slot /></option>' }

describe('TicketHeader editable type', () => {
  test('AC-1: edit mode offers the four ticket types and selects the current type', () => {
    const app = mountSfc(header, {
      components: { ...uiStubs, Select: selectStub, SelectTrigger: { template: '<button><slot /></button>' }, SelectValue: { template: '<span />' }, SelectContent: { template: '<div><slot /></div>' }, SelectItem: itemStub },
      props: { ticket, editing: true, editTitle: ticket.title, editPriority: ticket.priority, editType: ticket.type },
      globals: { ref, computed, useI18n: () => enI18n(), useLocalDates: () => ({ date: () => 'Jan 1' }) },
    })
    const options = app.find('option', app.one('[data-testid="type-select"]'))
    expect(options.map(option => option.props.value)).toEqual(['BUG', 'ENHANCEMENT', 'TASK', 'QUESTION'])
    expect(app.one('[data-testid="type-select"]')?.props['model-value']).toBe('TASK')
    app.unmount()
  })
})
