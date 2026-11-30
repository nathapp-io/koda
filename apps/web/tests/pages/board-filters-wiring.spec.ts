import { expect, test } from '@jest/globals'
import { readFileSync } from 'fs'
import { join } from 'path'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh.json'

/** R3-14: the board page filters through filterBoardTickets with assignee, type and label selects. */
const source = readFileSync(join(__dirname, '../../pages/[project]/index.vue'), 'utf-8')

test('the board filters through filterBoardTickets with every filter value', () => {
  expect(source).toMatch(/filterBoardTickets\(tickets\.value, \{[^}]*assigneeId[^}]*type[^}]*labelId[^}]*\}\)/s)
})

test('the page renders labelled assignee, type and label selects', () => {
  for (const id of ['board-filter-assignee', 'board-filter-type', 'board-filter-label']) {
    expect(source).toContain(`id="${id}"`)
    expect(source).toContain(`for="${id}"`)
  }
})

test('the new filter labels exist in English and Chinese', () => {
  for (const locale of [enLocale, zhLocale]) {
    const filter = (locale as { tickets: { filter: Record<string, string> } }).tickets.filter
    for (const key of ['assignee', 'type', 'label', 'any', 'unassigned']) expect(typeof filter[key]).toBe('string')
  }
})
