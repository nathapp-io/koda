import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const web = path.join(__dirname, '../..')
const read = (file: string) => readFileSync(path.join(web, file), 'utf8')

describe('project repositories navigation', () => {
  test('sidebar and breadcrumb link to project repositories', () => {
    const layout = read('layouts/default.vue')
    expect(layout).toContain(':to="`/${projectSlug}/repos`"')
    expect(layout).toContain("t('nav.repositories')")
    expect(layout).toContain("if (path === `/${project}/repos`)")
    expect(layout).toContain("t('nav.repositories')")
    expect(layout.indexOf(':to="`/${projectSlug}/repos`"')).toBeLessThan(layout.indexOf(':to="`/${projectSlug}/fleet/overview`"'))
    expect(layout.indexOf(':to="`/${projectSlug}/fleet/overview`"')).toBeLessThan(layout.indexOf(':to="`/${projectSlug}/fleet`"'))
  })

  test('palette command navigates to the current project repos page', () => {
    const palette = read('components/CommandPalette.vue')
    expect(palette).toContain("{ id: 'repos'")
    expect(palette).toContain('go(`/${slug}/repos`)')
  })
})
