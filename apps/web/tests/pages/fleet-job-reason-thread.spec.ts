import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const webDir = path.join(__dirname, '../..')
const read = (...parts: string[]): string => readFileSync(path.join(webDir, ...parts), 'utf-8')
const page = read('pages', '[project]', 'fleet', 'jobs', '[id]', 'index.vue')

/** R3-30: the job header shows plain copy for an internal reason, and the thread row links the thread. */
describe('job detail: internal reason and thread link (R3-30)', () => {
  test('the header reason goes through the plain-copy key, with the raw reason kept as secondary text', () => {
    expect(page).toContain("import { jobReasonKey } from '~/lib/fleet-job-reasons'")
    expect(page).toContain('const stateReasonKey = computed(() => jobReasonKey(job.value?.stateReason))')
    expect(page).toContain('{{ stateReasonKey ? t(stateReasonKey) : job.stateReason }}')
    expect(page).toContain('data-testid="fleet-job-state-reason-raw"')
  })

  test('a thread name shows as plain text, and only when it does not repeat the page title (a THREAD job is titled by its thread)', () => {
    expect(page).toContain('v-if="job.threadTitle && job.threadTitle !== jobTitle"')
    expect(page).toContain("t('fleet.jobs.detail.thread')")
    expect(page).not.toContain('fleet-job-thread-link')
    expect(page).not.toContain('job.threadId')
  })

  test('the web job type carries no thread id, since the API does not send one', () => {
    expect(read('lib', 'fleet-types.ts')).not.toMatch(/threadId/)
  })
})
