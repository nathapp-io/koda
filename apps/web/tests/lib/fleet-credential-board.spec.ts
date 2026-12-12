import { describe, expect, test } from '@jest/globals'
import { cellLabelKey, cellSource, cellTone, profileCellLabel, rowNeeds, vaultInUse } from '~/lib/fleet-credential-board'

describe('fleet credential board helpers (S3 §6)', () => {
  test('tones follow the chip scale', () => {
    expect(cellTone('ok')).toBe('ok')
    expect(cellTone('expiring')).toBe('warn')
    expect(cellTone('expired')).toBe('bad')
    expect(cellTone('unavailable')).toBe('bad')
    expect(cellTone('missing')).toBe('bad')
  })

  test('cell source prefers a runner login in every available runner state', () => {
    const key = { providerId: 'anthropic', name: 'Team', last4: '1234', updatedAt: '' }
    const runner = { providerVault: true, online: true, enabled: true }
    expect(cellSource({ state: 'ok', kind: 'api-key' }, runner, key)).toBe('runner')
    expect(cellSource({ state: 'expiring', kind: 'oauth' }, { ...runner, providerVault: false }, undefined)).toBe('runner')
    expect(cellSource({ state: 'expired', kind: 'oauth' }, runner, key)).toBe('runner')
  })

  test('cell source uses koda only when an enabled online vault runner has a key', () => {
    const key = { providerId: 'anthropic', name: 'Team', last4: '1234', updatedAt: '' }
    expect(cellSource({ state: 'missing', kind: 'none' }, { providerVault: true, online: true, enabled: true }, key)).toBe('koda')
    expect(cellSource({ state: 'missing', kind: 'none' }, { providerVault: true, online: false, enabled: true }, key)).toBe('none')
    expect(cellSource({ state: 'missing', kind: 'none' }, { providerVault: false, online: true, enabled: true }, key)).toBe('none')
  })

  test('vaultInUse requires an enabled online readable runner with the vault enabled', () => {
    const runner = { id: 'r1', name: 'runner', enabled: true, online: true, readable: true, providerVault: true, lastSeenAt: null }
    expect(vaultInUse({ runners: [{ ...runner, online: false }] })).toBe(false)
    expect(vaultInUse({ runners: [runner] })).toBe(true)
  })

  test('state label keys, with a fallback for an unknown state', () => {
    expect(cellLabelKey('expiring')).toBe('fleet.credentials.state.expiring')
    expect(cellLabelKey('weird')).toBe('fleet.credentials.state.unknown')
  })

  test('profile cell labels: unknown, absent, misfit, ready', () => {
    expect(profileCellLabel(undefined)).toEqual({ key: 'fleet.credentials.profiles.unknown' })
    expect(profileCellLabel({ present: false })).toEqual({ key: 'fleet.credentials.profiles.absent' })
    expect(profileCellLabel({ present: true, misfit: 'sandbox' })).toEqual({ key: 'fleet.misfit.sandbox' })
    expect(profileCellLabel({ present: true })).toEqual({ key: 'fleet.credentials.profiles.ready' })
  })

  test('row needs come from the first present runner and flag disagreement', () => {
    const fast = { protocol: 'native', providers: ['b', 'a'], sandbox: false }
    expect(rowNeeds({ name: 'fast', runners: { r1: { present: false }, r2: { present: true, needs: fast } } }))
      .toEqual({ needs: fast, differs: false })
    expect(rowNeeds({ name: 'fast', runners: { r1: { present: true, needs: fast }, r2: { present: true, needs: { ...fast, providers: ['a', 'b'] } } } }).differs)
      .toBe(false)
    expect(rowNeeds({ name: 'fast', runners: { r1: { present: true, needs: fast }, r2: { present: true, needs: { ...fast, sandbox: true } } } }).differs)
      .toBe(true)
    expect(rowNeeds({ name: 'gone', runners: { r1: { present: false } } })).toEqual({ needs: null, differs: false })
  })
})
