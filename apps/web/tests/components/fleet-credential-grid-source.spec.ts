import { describe, expect, test } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import type { CredentialBoard } from '~/lib/fleet-credential-board'

const base: CredentialBoard = {
  generatedAt: '2026-12-12T00:00:00.000Z',
  warnDays: 7,
  kodaKeys: [{ providerId: 'anthropic', name: 'Team key', last4: '1234', updatedAt: '' }],
  runners: [{ id: 'r1', name: 'runner', enabled: true, online: true, readable: true, providerVault: true, lastSeenAt: null }],
  providers: [],
  profiles: [],
}
const mount = (board: CredentialBoard) => mountSfc(webFile('components', 'fleet', 'credentials', 'CredentialGrid.vue'), {
  props: { board }, components: uiStubs, globals: { useI18n: () => enI18n() },
})
const cell = (app: ReturnType<typeof mountSfc>) => app.one('[data-testid="fleet-credentials-cell"]')

describe('CredentialGrid source and state (US-003)', () => {
  test('AC-10: online OK runner cell names its source', () => {
    const app = mount({ ...base, kodaKeys: [], providers: [{ providerId: 'anthropic', cells: { r1: { state: 'ok', kind: 'api-key' } } }] })
    expect(app.textOf(app.one('[data-testid="fleet-credentials-source"]'))).toBe('Runner login')
    expect(cell(app).props['data-source']).toBe('runner')
  })

  test('AC-11: missing cell with a GLOBAL key uses the koda source', () => {
    const app = mount({ ...base, providers: [{ providerId: 'anthropic', cells: {} }] })
    expect(cell(app).props['data-source']).toBe('koda')
    expect(app.textOf(app.one('[data-testid="fleet-credentials-source"]'))).toBe('koda key')
  })

  test('AC-12: koda source displays an OK badge', () => {
    const app = mount({ ...base, providers: [{ providerId: 'anthropic', cells: {} }] })
    expect(app.textOf(app.one('[data-stub="badge"]'))).toBe('OK')
    expect(app.one('[data-stub="badge"]').props.variant).toBe('secondary')
  })

  test('AC-13: a koda-sourced unavailable cell has no runner renewal hint', () => {
    const app = mount({ ...base, providers: [{ providerId: 'anthropic', cells: { r1: { state: 'unavailable', kind: 'oauth' } } }] })
    expect(cell(app).props['data-source']).toBe('koda')
    expect(app.find('[data-testid="fleet-credentials-renew-hint"]')).toHaveLength(0)
  })

  test('AC-14: expired runner cell uses a destructive badge', () => {
    const app = mount({ ...base, kodaKeys: [], providers: [{ providerId: 'anthropic', cells: { r1: { state: 'expired', kind: 'oauth' } } }] })
    expect(app.one('[data-stub="badge"]').props.variant).toBe('destructive')
  })

  test('AC-15: a missing cell on a non-vault runner has no source line', () => {
    const app = mount({ ...base, runners: [{ ...base.runners[0], providerVault: false }], providers: [{ providerId: 'anthropic', cells: {} }] })
    expect(cell(app).props['data-source']).toBe('none')
    expect(app.find('[data-testid="fleet-credentials-source"]')).toHaveLength(0)
  })
})
