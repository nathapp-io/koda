import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const webDir = path.join(__dirname, '../..')
const page = readFileSync(path.join(webDir, 'pages', '[project]', 'fleet', 'jobs', '[id]', 'logs.vue'), 'utf-8')

/** R3-31: the logs page names the job kind through codeLabel and hides the filters on an empty log. */
describe('job logs page empty state and kind label (R3-31)', () => {
  test('the subtitle renders the job kind through codeLabel, not the raw code', () => {
    expect(page).toContain("import { codeLabel } from '~/lib/fleet-i18n'")
    expect(page).toContain("codeLabel(t, te, 'fleet.command', job.command)")
    expect(page).not.toContain('${job.command}`')
  })

  test('an empty log hides the filters and shows the plain empty state', () => {
    expect(page).toContain('const logEmpty = computed(() => logIsEmpty(view.value, summary.value))')
    expect(page).toContain('<FleetLogFilters v-if="!logEmpty"')
    expect(page).toContain('{{ emptyText }}')
    expect(page).toContain("if (state === 'notReceived') return t('fleet.logs.notReceived')")
    expect(page).toContain("if (state === 'waiting') return t('fleet.logs.waiting')")
  })
})
