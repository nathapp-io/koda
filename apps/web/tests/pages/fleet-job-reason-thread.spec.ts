import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const webDir = path.join(__dirname, '../..')
const read = (...parts: string[]): string => readFileSync(path.join(webDir, ...parts), 'utf-8')
const page = read('pages', '[project]', 'fleet', 'jobs', '[id]', 'index.vue')

/**
 * R3-30: the job header shows plain copy for an internal reason, and the thread row links the thread
 * by `threadId` (US-003 added it to the job DTO). The row's rendering is covered by mounted tests in
 * `fleet-job-detail.spec.ts`; this spec pins the source contract the row is built on.
 */
describe('job detail: internal reason and thread link (R3-30)', () => {
  test('the header reason goes through the plain-copy key, with the raw reason kept as secondary text', () => {
    expect(page).toContain("import { jobReasonKey, latestWithheldLine, noticeText } from '~/lib/fleet-job-reasons'")
    expect(page).toContain('const stateReasonKey = computed(() => jobReasonKey(job.value?.stateReason))')
    expect(page).toContain('{{ stateReasonKey ? t(stateReasonKey) : job.stateReason }}')
    expect(page).toContain('data-testid="fleet-job-state-reason-raw"')
  })

  test('the thread row links the thread by threadId and stays when the title repeats the page title', () => {
    expect(page).toContain('data-testid="fleet-job-thread"')
    expect(page).toContain("t('fleet.jobs.detail.thread')")
    expect(page).toContain('<NuxtLink v-if="job.threadId" :to="`/${slug}/threads/${job.threadId}`"')
    // The row cannot be hidden merely because a THREAD job is titled by its thread: it must link.
    expect(page).toContain('const showThreadRow = computed(() => {')
    expect(page).toContain('return current.threadId !== null || current.threadTitle !== jobTitle.value')
  })

  test('the web job type carries the threadId the API sends', () => {
    expect(read('lib', 'fleet-types.ts')).toMatch(/threadId: string \| null/)
    expect(read('lib', 'fleet-job-labels.ts')).toMatch(/threadId: next\.threadId \?\? previous\.threadId/)
  })
})
