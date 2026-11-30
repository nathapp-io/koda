import { expect, test } from '@jest/globals'
import { readFileSync } from 'fs'
import { join } from 'path'

/**
 * R3-19: the description and activity come before the right rail in the DOM (reading and tab order);
 * the rail keeps its desktop position through explicit grid placement.
 */
const source = readFileSync(join(__dirname, '../../pages/[project]/tickets/[ref].vue'), 'utf-8')
const template = source.slice(source.indexOf('<template>'))

test('the activity column precedes the properties rail in source order', () => {
  expect(template.indexOf('<TicketActivity')).toBeGreaterThan(-1)
  expect(template.indexOf('<TicketActivity')).toBeLessThan(template.indexOf('<TicketProperties'))
})

test('the rail keeps its desktop column and row through grid placement', () => {
  const railStart = template.lastIndexOf('<div', template.indexOf('<TicketWatchButton'))
  const rail = template.slice(railStart, template.indexOf('>', railStart))
  expect(rail).toContain('lg:col-start-3')
  expect(rail).toContain('lg:row-start-1')
})

test('R3-19 review: below lg a jump link under the header leads to the Next step actions', () => {
  expect(template).toMatch(/<a[^>]*href="#ticket-next-step"[^>]*class="[^"]*lg:hidden/)
  const properties = readFileSync(join(__dirname, '../../components/TicketProperties.vue'), 'utf-8')
  expect(properties).toContain('id="ticket-next-step"')
})
