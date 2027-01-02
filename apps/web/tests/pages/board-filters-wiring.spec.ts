import { expect, test } from '@jest/globals'
import { readFileSync } from 'fs'
import { join } from 'path'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh.json'

/** R3-14: the board page filters through filterBoardTickets with assignee, type and label selects. */
const source = readFileSync(join(__dirname, '../../pages/[project]/index.vue'), 'utf-8')

test('the board filters through filterBoardTickets with every filter value', () => {
  expect(source).toMatch(/filterBoardTickets\(onlyNeedsYou\.value \? tickets\.value\.filter\(needsYou\) : tickets\.value, \{[^}]*assigneeId[^}]*type[^}]*labelId[^}]*\}\)/s)
})

test('the needs-you filter says its state, is cleared with the others, and asks for the work', () => {
  expect(source).toContain(':aria-pressed="onlyNeedsYou"')
  expect(source).toMatch(/function clearFilters\(\) \{\s+onlyNeedsYou\.value = false/)
  expect(source.match(/order: 'open_first', include: 'work'/g)).toHaveLength(2)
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
