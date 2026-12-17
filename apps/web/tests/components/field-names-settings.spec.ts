import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'

const webRoot = join(__dirname, '../..')
const source = (path: string) => readFileSync(join(webRoot, path), 'utf8')

describe('US-003 field accessible names and validation focus', () => {
  test('AC-1: settings dispatch heading labels the real token input', () => {
    const card = source('components/SettingsDispatchCard.vue')
    expect(card).toContain('id="settings-dispatch-profiles-heading"')
    expect(card).toContain('labelledby="settings-dispatch-profiles-heading"')
    const app = mountSfc(webFile('components/fleet/FleetTokenListInput.vue'), {
      props: { modelValue: [], testId: 'settings-dispatch-profiles', labelledby: 'settings-dispatch-profiles-heading' },
      components: { Input: 'input', Button: 'button', Badge: 'span' },
      alias: { 'lucide-vue-next': { X: 'i' } },
      globals: { useI18n: () => enI18n() },
    })
    expect(app.one('[data-testid="settings-dispatch-profiles-input"]')?.props['aria-labelledby']).toBe('settings-dispatch-profiles-heading')
    app.unmount()
  })

  test('AC-4: label rename accessible name is localized and uses the original label name', () => {
    const page = source('pages/[project]/labels.vue')
    const en = JSON.parse(source('i18n/locales/en.json')) as { labels: { form: { renameLabel: string } } }
    const zh = JSON.parse(source('i18n/locales/zh.json')) as { labels: { form: { renameLabel: string } } }
    expect(page).toContain(':aria-label="t(\'labels.form.renameLabel\', { name: label.name })"')
    expect(en.labels.form.renameLabel).toBe('Rename {name}')
    expect(zh.labels.form.renameLabel).toBe('重命名 {name}')
  })

})
