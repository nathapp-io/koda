import { describe, expect, it } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import type { CredentialBoard } from '~/lib/fleet-credential-board'

const board: CredentialBoard = {
  generatedAt: '2026-11-30T00:00:00.000Z',
  warnDays: 14,
  kodaKeys: [],
  runners: [{ id: 'r1', name: 'wk-mac', enabled: true, online: true, readable: true, providerVault: true, lastSeenAt: null }],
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

  it('AC-1: an offline runner header reports when it was last seen against the board clock', () => {
    const staleBoard = { ...board, generatedAt: '2026-12-11T00:00:00.000Z', runners: [{ ...board.runners[0], online: false, lastSeenAt: '2026-11-30T00:00:00.000Z' }] }
    const app = mount(staleBoard)
    expect(app.textOf(app.one('[data-testid="fleet-credentials-runner-head"]'))).toContain('Last reported')
    expect(app.one('[data-stub="fleet-age"]')?.props).toMatchObject({ iso: '2026-11-30T00:00:00.000Z', now: new Date('2026-12-11T00:00:00.000Z'), mode: 'ago' })
  })

  it('AC-2: an offline runner with no report shows never reported', () => {
    const app = mount({ ...board, runners: [{ ...board.runners[0], online: false, lastSeenAt: null }] })
    expect(app.textOf(app.one('[data-testid="fleet-credentials-runner-head"]'))).toContain('Never reported')
  })

  it('AC-3: only offline runner cells are marked stale', () => {
    const app = mount({ ...board, runners: [
      { ...board.runners[0], online: false },
      { ...board.runners[0], id: 'r2', name: 'online', online: true },
    ], providers: [
      { providerId: 'anthropic', cells: { r1: { state: 'expiring', kind: 'oauth' }, r2: { state: 'expiring', kind: 'oauth' } } },
      { providerId: 'deepseek', cells: { r2: { state: 'ok', kind: 'api-key' } } },
    ] })
    expect(app.find('[data-testid="fleet-credentials-cell"]').map((cell) => cell.props['data-stale'])).toEqual(['true', undefined, 'true', undefined])
  })

  it('AC-4: a stale expiring cell uses the secondary variant without the warning class', () => {
    const app = mount({ ...board, runners: [{ ...board.runners[0], online: false }], providers: [
      { providerId: 'anthropic', cells: { r1: { state: 'expiring', kind: 'oauth' } } },
      { providerId: 'deepseek', cells: { r1: { state: 'missing', kind: 'none' } } },
    ] })
    const expiring = cellFor(app, 'anthropic')
    const badge = app.find('[data-stub="badge"]', expiring)[0]
    expect(badge.props.variant).toBe('secondary')
    expect(String(badge.props.class)).not.toContain('text-status-review')
  })

  it('AC-5: stale non-missing text is prefixed, no renewal hint is shown, and missing remains unchanged', () => {
    const app = mount({ ...board, runners: [{ ...board.runners[0], online: false }], providers: [
      { providerId: 'anthropic', cells: { r1: { state: 'expiring', kind: 'oauth' } } },
      { providerId: 'deepseek', cells: { r1: { state: 'missing', kind: 'none' } } },
    ] })
    const expiring = cellFor(app, 'anthropic')
    expect(app.textOf(app.find('[data-stub="badge"]', expiring)[0])).toContain('As reported: Expiring')
    expect(app.find('[data-testid="fleet-credentials-renew-hint"]', expiring)).toHaveLength(0)
    expect(app.textOf(app.find('[data-stub="badge"]', cellFor(app, 'deepseek'))[0])).toBe('Missing')
  })

  it('AC-6: online expiring cells keep their warning and renewal hint', () => {
    const app = mount(board)
    expect(app.find('[data-testid="fleet-credentials-cell"]')[0].props['data-stale']).toBeUndefined()
    expect(app.textOf(app.find('[data-testid="fleet-credentials-renew-hint"]')[0])).toBe('Renew the login on wk-mac')
    expect(String(app.find('[data-stub="badge"]')[0].props.class)).toContain('text-status-review')
  })
})
