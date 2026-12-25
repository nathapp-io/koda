/** Admin -> Secrets: the page, and the two ways to reach it. */
import { afterAll, describe, expect, jest, test } from '@jest/globals'
import { computed, defineComponent, h, nextTick, ref, watch } from 'vue'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { i18nStub, uiStubs } from '../helpers/fleet-harness'
import { globalPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'

const Card = defineComponent({
  props: ['scope'],
  setup: (props: { scope?: { kind: string } }) => () => h('x-card', { 'data-kind': props.scope?.kind }, 'card'),
})

/** Stands in for the store panel, which has its own spec. An alias, because the page imports it. */
const Panel = defineComponent({ setup: () => () => h('x-panel', 'panel') })

// The fake renderer cannot run a native v-model, so the palette is mounted from a copy without it.
const scratch = mkdtempSync(join(tmpdir(), 'secrets-palette-'))
const paletteCopy = join(scratch, 'CommandPalette.vue')
writeFileSync(paletteCopy, readFileSync(webFile('components', 'CommandPalette.vue'), 'utf8').replace('v-model="query"', ':value="query"'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const openOnly = defineComponent({
  props: ['open'],
  setup: (_props, { slots }) => () => h('div', slots.default?.()),
})

function mountPalette(keys: readonly string[]) {
  const destinations: string[] = []
  const app = mountSfc(paletteCopy, {
    props: { open: true },
    components: { Dialog: openOnly, DialogContent: openOnly, DialogTitle: openOnly, DialogDescription: openOnly },
    alias: { '~/composables/useApi': apiModule },
    globals: {
      ref, computed, watch, nextTick,
      useI18n: () => i18nStub(),
      useApi: () => ({ $api: { get: async () => [] } }),
      useColorMode: () => ({ value: 'light', preference: 'light' }),
      useAuth: () => ({ user: ref({ email: 'a@b.c' }) }),
      useGlobalPermissions: () => globalPermissionsStub(keys),
      navigateTo: (to: string) => { destinations.push(to) },
    },
  })
  const option = (id: string) => app.find('[role="option"]').find(node => node.props.id === `palette-${id}`)
  return { app, destinations, option }
}

describe('the admin secrets page', () => {
  test('renders the store panel above the card for the global scope', () => {
    const definePageMeta = jest.fn()
    const app = mountSfc(webFile('pages', 'admin', 'fleet', 'secrets.vue'), {
      components: { ...uiStubs, SettingsSecretsCard: Card },
      alias: { '~/components/secrets/SecretStorePanel.vue': { __esModule: true, default: Panel } },
      globals: { useI18n: () => i18nStub(), definePageMeta },
    })
    expect(app.one('x-card')?.props['data-kind']).toBe('global')
    expect(app.text().indexOf('panel')).toBeGreaterThanOrEqual(0)
    expect(app.text().indexOf('panel')).toBeLessThan(app.text().indexOf('card'))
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

  test('the command palette offers it to a person with fleet.secret.read, and goes there', () => {
    const palette = mountPalette(['fleet.secret.read'])
    const entry = palette.option('fleet-secrets')
    expect(entry).toBeDefined()
    ;(entry?.props.onClick as () => void)()
    expect(palette.destinations).toEqual(['/admin/fleet/secrets'])
    palette.app.unmount()
  })

  test('the command palette does not offer it without that key', () => {
    const palette = mountPalette(['fleet.credential.read'])
    expect(palette.option('fleet-model-access')).toBeDefined()
    expect(palette.option('fleet-secrets')).toBeUndefined()
    palette.app.unmount()
  })

  test.each(['en', 'zh'])('%s names the destination', (locale) => {
    const messages = JSON.parse(readFileSync(webFile('i18n', 'locales', `${locale}.json`), 'utf8'))
    expect(typeof messages.nav.fleetSecrets).toBe('string')
  })
})
