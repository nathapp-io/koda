import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const app = (path: string) => readFileSync(resolve(__dirname, '..', '..', path), 'utf8')
const locale = (name: string) => JSON.parse(app(`i18n/locales/${name}.json`)) as Record<string, unknown>

describe('localized persistent control names (US-001)', () => {
  test('AC-1: markdown editor tab names use locale keys and preserve tab values', () => {
    const source = app('components/MarkdownEditor.vue')
    expect(source).toContain('<TabsTrigger value="write">{{ t(\'common.editor.write\') }}</TabsTrigger>')
    expect(source).toContain('<TabsTrigger value="preview">{{ t(\'common.editor.preview\') }}</TabsTrigger>')
  })

  test('AC-2: all five controls have distinct English and Chinese copy', () => {
    const en = locale('en')
    const zh = locale('zh')
    const resolveKey = (object: Record<string, unknown>, path: string): unknown =>
      path.split('.').reduce<unknown>((current, key) =>
        typeof current === 'object' && current !== null && key in current
          ? (current as Record<string, unknown>)[key]
          : undefined, object)
    for (const [path, expectedEn, expectedZh] of [
      ['common.editor.write', 'Write', '编写'], ['common.editor.preview', 'Preview', '预览'],
      ['projects.members.addEmailLabel', 'Add an existing user by email', '通过邮箱添加已有用户'],
      ['projects.invites.emailLabel', 'Invite by email', '通过邮箱邀请'],
      ['palette.inputLabel', 'Search pages, projects and tickets', '搜索页面、项目和工单'],
    ]) {
      expect(resolveKey(en, path)).toBe(expectedEn)
      expect(resolveKey(zh, path)).toBe(expectedZh)
      expect(resolveKey(zh, path)).not.toBe(resolveKey(en, path))
    }
  })

  test('AC-3/5: member email field has an associated persistent label', () => {
    const source = app('components/ProjectMembersPanel.vue')
    expect(source).toContain('id="member-add-email"')
    expect(source).toContain('<label for="member-add-email" class="text-sm font-medium">{{ t(\'projects.members.addEmailLabel\') }}</label>')
    expect(source).toContain('v-model="newEmail"')
  })

  test('AC-4/5: invite email field has a distinct associated persistent label', () => {
    const source = app('components/ProjectInvitesPanel.vue')
    expect(source).toContain('id="invite-email"')
    expect(source).toContain('name="email"')
    expect(source).toContain('<label for="invite-email" class="text-sm font-medium">{{ t(\'projects.invites.emailLabel\') }}</label>')
    expect(source).toContain('v-model="email"')
  })

  test('AC-6/7/8/9: palette input name and independent persistent scope hint', () => {
    const source = app('components/CommandPalette.vue')
    expect(source).toContain(':aria-label="t(\'palette.inputLabel\')"')
    expect(source).toContain('aria-describedby="palette-input-hint"')
    expect(source).toContain('<span id="palette-input-hint" class="sr-only">{{ projectSlug ? t(\'palette.description\') : t(\'palette.descriptionNoProject\') }}</span>')
  })
})
