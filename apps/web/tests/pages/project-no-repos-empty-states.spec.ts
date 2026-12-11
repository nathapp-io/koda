import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const webDir = path.join(__dirname, '../..')
const read = (...parts: string[]): string => readFileSync(path.join(webDir, ...parts), 'utf8')
const dispatch = read('pages', '[project]', 'fleet', 'dispatch.vue')
const thread = read('pages', '[project]', 'threads', 'new.vue')
const jobs = read('pages', '[project]', 'fleet', 'index.vue')
const en: unknown = JSON.parse(read('i18n', 'locales', 'en.json'))
const zh: unknown = JSON.parse(read('i18n', 'locales', 'zh.json'))

function getPath(root: unknown, keyPath: string): unknown {
  return keyPath.split('.').reduce<unknown>((value, key) => {
    if (typeof value !== 'object' || value === null) return undefined
    return (value as Record<string, unknown>)[key]
  }, root)
}

function expectNonEmptyString(value: unknown): void {
  expect(typeof value).toBe('string')
  if (typeof value !== 'string') throw new Error('Expected a localized string')
  expect(value.trim().length).toBeGreaterThan(0)
}

describe('project no-repository empty-state guidance', () => {
  test('AC-1: dispatch empty repositories state links to the project repositories page', () => {
    expect(dispatch).toContain('data-testid="dispatch-no-repos"')
    expect(dispatch).toContain('data-testid="dispatch-no-repos-link"')
    expect(dispatch).toContain(':to="`/${slug}/repos`"')
    expect(dispatch).toContain("t('fleet.dispatch.noRepos')")
  })

  test('AC-2: project thread REPO scope with no repos shows a repositories link', () => {
    expect(thread).toContain('data-testid="thread-new-no-repos"')
    expect(thread).toContain('data-testid="thread-new-no-repos-link"')
    expect(thread).toContain("options.repos.value.length === 0 && !isProject")
    expect(thread).toContain(':to="`/${slug}/repos`"')
  })

  test('AC-3: changing to PROJECT hides the no-repos notice', () => {
    expect(thread).toContain('v-if="options.repos.value.length === 0 && !isProject"')
    expect(thread).toContain("const isProject = computed(() => values.kind === 'PROJECT')")
  })

  test('AC-4: the no-repos notice is conditioned on the actual empty repository list', () => {
    expect(thread).toContain('options.repos.value.length === 0 && !isProject')
  })

  test('AC-5: REPO remains the initial scope when no repositories exist', () => {
    expect(thread).toMatch(/initialValues:\s*\{\s*kind: 'REPO'/)
    expect(thread).toContain("options.repos.value.length === 0 && !isProject")
  })

  test('AC-6: empty fleet jobs always link to the project repositories page', () => {
    expect(jobs).toContain('fleet-jobs-empty-repos')
    expect(jobs).toContain(':to="`/${slug}/repos`"')
    expect(jobs).toContain("t('fleet.jobs.emptyRepos')")
  })

  test('AC-7: empty fleet jobs show Dispatch for fleet.job.dispatch permission holders', () => {
    expect(jobs).toContain('fleet-jobs-empty-dispatch')
    expect(jobs).toContain('v-if="canDispatch"')
    expect(jobs).toContain(':to="`/${slug}/fleet/dispatch`"')
    expect(jobs).toContain("t('fleet.jobs.emptyDispatch')")
  })

  test('AC-8: empty fleet jobs hide Dispatch without fleet.job.dispatch permission', () => {
    expect(jobs).toContain("permissions.value.has('fleet.job.dispatch')")
    expect(jobs).toContain('v-if="canDispatch"')
  })

  test('AC-9: English empty-state copy and all added action keys are localized', () => {
    expect(getPath(en, 'fleet.dispatch.noRepos')).toBe('No repositories in this project yet.')
    for (const key of ['fleet.dispatch.addRepoLink', 'fleet.jobs.emptyRepos', 'fleet.jobs.emptyDispatch', 'fleet.threads.new.noRepos', 'fleet.threads.new.noReposLink']) {
      expectNonEmptyString(getPath(en, key))
      expectNonEmptyString(getPath(zh, key))
    }
    expectNonEmptyString(getPath(zh, 'fleet.dispatch.noRepos'))
  })
})
