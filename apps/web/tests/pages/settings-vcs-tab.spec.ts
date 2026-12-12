import { describe, expect, test } from '@jest/globals'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

const webDir = join(__dirname, '../..')
const settingsPath = join(webDir, 'pages', '[project]', 'settings.vue')

describe('VCS settings tab', () => {
  test('AC1: settings page retains the VCS Integration tab', () => {
    expect(existsSync(settingsPath)).toBe(true)
    const source = readFileSync(settingsPath, 'utf-8')
    expect(source).toContain('<TabsTrigger value="vcs">')
    expect(source).toContain("t('vcs.tab')")
  })
})
