import { describe, expect, it } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import type { CredentialBoard } from '~/lib/fleet-credential-board'

const board: CredentialBoard = {
  generatedAt: '2026-11-30T00:00:00.000Z',
  warnDays: 14,
  kodaKeys: [],
  runners: [{ id: 'r1', name: 'wk-mac', enabled: true, online: true, readable: true, providerVault: true }],
  providers: [
    { providerId: 'anthropic', cells: { r1: { state: 'expiring', kind: 'oauth', expires: '2026-12-05T00:00:00.000Z' } } },
    { providerId: 'deepseek', cells: { r1: { state: 'ok', kind: 'api-key' } } },
  ],
  profiles: [],
}

const mount = (b: CredentialBoard) =>
  mountSfc(webFile('components', 'fleet', 'credentials', 'CredentialGrid.vue'), {
    props: { board: b }, components: uiStubs, globals: { useI18n: () => enI18n() },
  })

const cellFor = (app: ReturnType<typeof mount>, provider: string) => {
  const cell = app.find('[data-testid="fleet-credentials-cell"]').find((c) => c.props['data-provider'] === provider)
  if (cell === undefined) throw new Error(`no cell for ${provider}`)
  return cell
}

describe('CredentialGrid expiring cells (R3-37)', () => {
  it('an expiring chip has a warning style of its own, distinct from the OK chip', () => {
    const app = mount(board)
    const expiring = app.find('[data-stub="badge"]', cellFor(app, 'anthropic'))[0]
    const ok = app.find('[data-stub="badge"]', cellFor(app, 'deepseek'))[0]
    expect(String(expiring.props.class)).toContain('text-status-review')
    expect(String(ok.props.class)).not.toContain('text-status-review')
  })

  it('an expiring cell names the runner that must renew the login, with no link (the vault cannot renew an OAuth login)', () => {
    const app = mount(board)
    expect(app.find('[data-testid="fleet-credentials-renew-hint"]')).toHaveLength(1)
    expect(app.textOf(app.find('[data-testid="fleet-credentials-renew-hint"]')[0])).toBe('Renew the login on wk-mac')
    expect(app.find('[data-stub="nuxt-link"]').filter((l) => l.props.to === '/admin/fleet/provider-keys')).toHaveLength(0)
  })

  it('an OK cell shows no renewal hint', () => {
    const app = mount(board)
    expect(app.find('[data-testid="fleet-credentials-renew-hint"]', cellFor(app, 'deepseek'))).toHaveLength(0)
  })
})
