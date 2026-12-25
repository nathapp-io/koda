/** Admin -> Secrets: the page, and the two ways to reach it. */
import { describe, expect, jest, test } from '@jest/globals'
import { defineComponent, h } from 'vue'
import { readFileSync } from 'node:fs'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { i18nStub, uiStubs } from '../helpers/fleet-harness'

const Card = defineComponent({
  props: ['scope'],
  setup: (props: { scope?: { kind: string } }) => () => h('x-card', { 'data-kind': props.scope?.kind }),
})

describe('the admin secrets page', () => {
  test('renders the card for the global scope', () => {
    const definePageMeta = jest.fn()
    const app = mountSfc(webFile('pages', 'admin', 'fleet', 'secrets.vue'), {
      components: { ...uiStubs, SettingsSecretsCard: Card },
      globals: { useI18n: () => i18nStub(), definePageMeta },
    })
    expect(app.one('x-card')?.props['data-kind']).toBe('global')
    expect(app.one('[data-stub="page-header"]')?.props.title).toBe('secrets.title')
    expect(definePageMeta).toHaveBeenCalledWith({ layout: 'default' })
    app.unmount()
  })

  test('the admin nav links it behind fleet.secret.read, beside Model access', () => {
    const layout = readFileSync(webFile('layouts', 'default.vue'), 'utf8')
    expect(layout).toMatch(/v-if="canReadFleetSecrets" to="\/admin\/fleet\/secrets"/)
    expect(layout).toContain("globalPermissions.value.has('fleet.secret.read')")
    expect(layout).toContain("'fleet/secrets': 'nav.fleetSecrets'")
  })

  test('the command palette offers it behind the same key', () => {
    const palette = readFileSync(webFile('components', 'CommandPalette.vue'), 'utf8')
    expect(palette).toContain("globalPermissions.value.has('fleet.secret.read')")
    expect(palette).toContain("go('/admin/fleet/secrets')")
  })

  test.each(['en', 'zh'])('%s names the destination', (locale) => {
    const messages = JSON.parse(readFileSync(webFile('i18n', 'locales', `${locale}.json`), 'utf8'))
    expect(typeof messages.nav.fleetSecrets).toBe('string')
  })
})
