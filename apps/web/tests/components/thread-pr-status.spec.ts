import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'fs'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { i18nStub } from '../helpers/fleet-harness'

const componentFile = webFile('components', 'fleet', 'threads', 'ThreadPrStatus.vue')
const mount = (props: Record<string, unknown>) => mountSfc(componentFile, {
  props,
  globals: { useI18n: () => ({ ...i18nStub(), t: (key: string, params?: Record<string, unknown>) => key === 'fleet.threads.pr.link' ? `Draft PR #${String(params?.number ?? '')}` : key === 'fleet.threads.pr.errors.runner_outdated' ? 'The runner that published this thread is outdated.' : key }) },
  components: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } },
})

describe('ThreadPrStatus', () => {
  test('AC-1: safe https PR URLs render a link with the PR number', () => {
    const view = mount({ slug: 'web', prUrl: 'https://github.com/o/r/pull/7', prNumber: 7 })
    const link = view.one('[data-testid="thread-pr-link"]')
    expect(link?.props.href).toBe('https://github.com/o/r/pull/7')
    expect(link === undefined ? '' : view.textOf(link)).toContain('#7')
    view.unmount()
  })

  test('AC-2: unsafe URLs never render as links', () => {
    const view = mount({ slug: 'web', prUrl: 'javascript:alert(1)', prNumber: 7 })
    expect(view.one('[data-testid="thread-pr-link"]')).toBeUndefined()
    view.unmount()
  })

  test('AC-3: the review job uses the project-scoped internal URL', () => {
    const view = mount({ slug: 'web', prReviewJobId: 'J1' })
    expect(view.one('[data-testid="thread-pr-review-job"]')?.props.href).toBe('/web/fleet/jobs/J1')
    view.unmount()
  })

  test('AC-4: publish errors render their localized error key', () => {
    const view = mount({ slug: 'web', prError: 'push_rejected' })
    expect(view.text()).toContain('fleet.threads.pr.errors.push_rejected')
    view.unmount()
  })

  test('AC-9: runner_outdated renders its dedicated translated text', () => {
    const view = mount({ slug: 'web', prError: 'runner_outdated' })
    expect(view.text()).toContain('The runner that published this thread is outdated.')
    view.unmount()
  })

  test('AC-5: review errors render their localized error key', () => {
    const view = mount({ slug: 'web', prReviewError: 'not_allowed' })
    expect(view.text()).toContain('fleet.threads.pr.reviewErrors.not_allowed')
    view.unmount()
  })

  test('publish error detail is plain text, not a link', () => {
    const view = mount({ slug: 'web', prError: 'pr_failed', prErrorDetail: 'failed at https://example.test/pr' })
    expect(view.text()).toContain('failed at https://example.test/pr')
    expect(view.one('[data-testid="thread-pr-error-detail"]')).toBeDefined()
    expect(view.find('a')).toHaveLength(0)
    view.unmount()
  })

  test('AC-6: no PR data renders no status block', () => {
    const view = mount({ slug: 'web', prUrl: null, prNumber: null, prError: null, prReviewJobId: null, prReviewError: null })
    expect(view.one('[data-testid="thread-pr-status"]')).toBeUndefined()
    view.unmount()
  })

  test('AC-9: a PR with an unsafe URL is presented as plain text', () => {
    const view = mount({ slug: 'web', prUrl: 'javascript:alert(1)', prNumber: 7 })
    expect(view.one('[data-testid="thread-pr-label"]')).toBeDefined()
    expect(view.one('[data-testid="thread-pr-link"]')).toBeUndefined()
    expect(view.text()).toContain('#7')
    view.unmount()
  })

  test('AC-8: all PR status translation keys exist in both locales', () => {
    const keys = [
      'link', 'reviewJob',
      'errors.no_credentials', 'errors.push_rejected', 'errors.push_failed', 'errors.pr_failed',
      'reviewErrors.not_allowed', 'reviewErrors.budget_paused', 'reviewErrors.dispatch_refused', 'reviewErrors.dispatch_failed',
    ]
    for (const locale of ['en', 'zh']) {
      const messages = JSON.parse(readFileSync(webFile('i18n', 'locales', `${locale}.json`), 'utf8')) as Record<string, unknown>
      let branch = messages as Record<string, unknown>
      for (const part of ['fleet', 'threads', 'pr']) branch = branch[part] as Record<string, unknown>
      for (const key of keys) {
        const value = key.split('.').reduce<unknown>((current, part) => (current as Record<string, unknown>)[part], branch)
        expect(typeof value).toBe('string')
      }
    }
  })
})
