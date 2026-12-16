import { describe, expect, test, jest } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'

const webRoot = join(__dirname, '../..')
const source = (path: string) => readFileSync(join(webRoot, path), 'utf8')
const focusFirstInvalid = jest.fn()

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

  test('AC-2: knowledge patterns label and syntax guidance are associated with textarea', () => {
    const card = source('components/SettingsKnowledgeCard.vue')
    expect(card).toContain('<FormLabel for="knowledge-patterns-input">')
    expect(card).toContain('id="knowledge-patterns-input"')
    expect(card).toContain('aria-describedby="knowledge-patterns-guidance"')
    expect(card).toContain('id="knowledge-patterns-guidance"')
  })

  test('AC-3: provider trigger is labelled by visible provider copy, not credential content', () => {
    const card = source('components/SettingsProviderKeysCard.vue')
    expect(card).toContain('<FormLabel id="model-key-provider-label">{{ t(\'fleet.providerKeys.modelKeys.provider\') }}</FormLabel>')
    expect(card).toContain('<SelectTrigger aria-labelledby="model-key-provider-label">')
    expect(card).not.toContain('aria-labelledby="providerField')
  })

  test('AC-4: label rename accessible name is localized and uses the original label name', () => {
    const page = source('pages/[project]/labels.vue')
    const en = JSON.parse(source('i18n/locales/en.json')) as { labels: { form: { renameLabel: string } } }
    const zh = JSON.parse(source('i18n/locales/zh.json')) as { labels: { form: { renameLabel: string } } }
    expect(page).toContain(':aria-label="t(\'labels.form.renameLabel\', { name: label.name })"')
    expect(en.labels.form.renameLabel).toBe('Rename {name}')
    expect(zh.labels.form.renameLabel).toBe('重命名 {name}')
  })

  test('AC-5: inline rename Save and Cancel restore focus to their matching edit buttons', () => {
    const page = source('pages/[project]/labels.vue')
    expect(page).toContain(':id="`label-edit-${label.id}`"')
    expect(page).toContain('focusById(`label-edit-${labelId}`)')
    expect(page).toContain('await cancelEdit(label.id)')
    expect(page).toContain('@click="cancelEdit(label.id)"')
  })

  test('AC-10: invalid dispatch submission reveals advanced fields, waits for rendering and focuses its form', () => {
    const page = source('pages/[project]/fleet/dispatch.vue')
    expect(page).toContain('ref="formRef"')
    // US-011: the submission validates its own snapshot, so the invalid path is its own function
    // instead of handleSubmit's `async ({ errors })` callback — it still reveals the advanced
    // section an issue belongs to, waits for that render and focuses the first invalid control.
    expect(page).toContain('async function showSnapshotErrors(')
    expect(page).toContain("issue.path === 'profiles' || issue.path === 'selectorLabels' || issue.path === 'pinnedRunnerId'")
    expect(page).toContain('await nextTick()\n  focusFirstInvalid(formRef.value)')
    expect(focusFirstInvalid).not.toHaveBeenCalled()
  })
})
