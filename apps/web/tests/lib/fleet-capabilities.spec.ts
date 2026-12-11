import { describe, expect, it } from '@jest/globals'
import { CREDENTIAL_KINDS, capabilityChips, naxVersion } from '~/lib/fleet-capabilities'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'

const caps = {
  nax: { version: '0.83.1', protocols: ['native', 'acp'] },
  sandbox: { available: true, probedAt: '2026-10-01T00:00:00Z' },
  profiles: {},
  credentials: [
    { providerId: 'anthropic', available: true, stored: { kind: 'oauth', expires: '2026-11-02T10:00:00Z', expired: false }, ambient: false },
    { providerId: 'openai', available: true, stored: { kind: 'api-key', expired: false }, ambient: false },
    { providerId: 'zai', available: true, stored: { kind: 'oauth', expires: '2026-09-30T00:00:00Z', expired: true }, ambient: false },
    { providerId: 'minimax', available: false, stored: null, exec: 'declined', ambient: false },
    { providerId: 'bedrock', available: true, stored: null, ambient: true },
    { providerId: 'none', available: false, stored: null, ambient: false },
  ],
  tools: { git: true, gh: true, glab: false },
  executors: ['host'],
}

describe('capabilityChips', () => {
  it('lists sandbox, protocols, then one chip per credential with kind, expiry and tone', () => {
    expect(capabilityChips(caps, new Date('2026-10-20T00:00:00Z'))).toEqual([
      { id: 'sandbox', key: 'fleet.runners.chip.sandboxOn', params: {}, tone: 'ok' },
      { id: 'protocol:native', key: 'fleet.runners.chip.protocol', params: { name: 'native' }, tone: 'ok' },
      { id: 'protocol:acp', key: 'fleet.runners.chip.protocol', params: { name: 'acp' }, tone: 'ok' },
      { id: 'credential:anthropic', key: 'fleet.runners.chip.credentialExpires', params: { provider: 'anthropic', kind: 'oauth', expires: '2026-11-02' }, tone: 'ok' },
      { id: 'credential:openai', key: 'fleet.runners.chip.credential', params: { provider: 'openai', kind: 'api-key' }, tone: 'ok' },
      { id: 'credential:zai', key: 'fleet.runners.chip.credentialExpired', params: { provider: 'zai', kind: 'oauth', expires: '2026-09-30' }, tone: 'warn' },
      { id: 'credential:minimax', key: 'fleet.runners.chip.credential', params: { provider: 'minimax', kind: 'exec' }, tone: 'bad' },
      { id: 'credential:bedrock', key: 'fleet.runners.chip.credential', params: { provider: 'bedrock', kind: 'ambient' }, tone: 'ok' },
      { id: 'credential:none', key: 'fleet.runners.chip.credential', params: { provider: 'none', kind: 'none' }, tone: 'bad' },
    ])
  })

  it('shows an unavailable sandbox as a bad chip', () => {
    expect(capabilityChips({ ...caps, nax: undefined, credentials: [], sandbox: { available: false, probedAt: 'x', error: 'bwrap missing' } }))
      .toEqual([{ id: 'sandbox', key: 'fleet.runners.chip.sandboxOff', params: {}, tone: 'bad' }])
  })

  const oauth = (expires: string, expired = false) => ({ credentials: [{ providerId: 'p', available: true, stored: { kind: 'oauth', expires, expired } }] })
  const fixedNow = new Date('2026-12-11T00:00:00Z')

  it('AC-7: an OAuth credential expiring within seven days warns', () => {
    expect(capabilityChips(oauth('2026-12-13T00:00:00Z'), fixedNow)[0]).toMatchObject({ key: 'fleet.runners.chip.credentialExpiring', tone: 'warn' })
  })

  it('AC-8: an OAuth credential expiring outside seven days stays OK', () => {
    expect(capabilityChips(oauth('2026-12-25T00:00:00Z'), fixedNow)[0]).toMatchObject({ key: 'fleet.runners.chip.credentialExpires', tone: 'ok' })
  })

  it('AC-9: a past but unflagged OAuth expiry warns', () => {
    expect(capabilityChips(oauth('2026-12-03T00:00:00Z'), fixedNow)[0]).toMatchObject({ key: 'fleet.runners.chip.credentialExpiring', tone: 'warn' })
  })

  it('AC-11: expiry exactly seven days away is included', () => {
    expect(capabilityChips(oauth('2026-12-18T00:00:00Z'), fixedNow)[0]).toMatchObject({ key: 'fleet.runners.chip.credentialExpiring', tone: 'warn' })
  })

  it('AC-10: API-key credentials are not warned based on an expiry date', () => {
    expect(capabilityChips({ credentials: [{ providerId: 'p', available: true, stored: { kind: 'api-key', expired: false, expires: '2026-12-12T00:00:00Z' } }] }, fixedNow)[0].tone).toBe('ok')
  })

  it('AC-12: RunnerCapabilityChips renders the near-expiry warning using its fixed now prop', () => {
    const app = mountSfc(webFile('components', 'fleet', 'RunnerCapabilityChips.vue'), {
      props: { now: fixedNow, capabilities: oauth('2026-12-13T00:00:00Z') },
      components: uiStubs,
      globals: { useI18n: () => enI18n() },
    })
    expect(app.text()).toContain('p: OAuth expires soon until 2026-12-13')
  })

  it('never throws on a malformed report: bad parts yield no chip', () => {
    expect(capabilityChips(null)).toEqual([])
    expect(capabilityChips('x')).toEqual([])
    expect(capabilityChips({})).toEqual([])
    expect(capabilityChips({ sandbox: { available: 'yes' }, nax: { protocols: [1, ''] }, credentials: [null, { providerId: 'p' }, 'x'] })).toEqual([])
  })
})

describe('naxVersion', () => {
  it('reads nax.version or null', () => {
    expect(naxVersion(caps)).toBe('0.83.1')
    expect(naxVersion({})).toBeNull()
    expect(naxVersion({ nax: { version: 3 } })).toBeNull()
  })
})

describe('every chip key exists in both locales', () => {
  const en = require('../../i18n/locales/en.json') as Record<string, unknown>
  const zh = require('../../i18n/locales/zh.json') as Record<string, unknown>
  const has = (tree: Record<string, unknown>, key: string) =>
    typeof key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], tree) === 'string'

  it.each([['en', en], ['zh', zh]])('%s', (_name, tree) => {
    const keys = new Set([
      ...capabilityChips(caps).map((chip) => chip.key),
      ...capabilityChips({ sandbox: { available: false } }).map((chip) => chip.key),
      'fleet.runners.chip.credentialExpiring',
      // The chips component translates params.kind through fleet.runners.chip.kind.<code>.
      ...CREDENTIAL_KINDS.map((kind) => `fleet.runners.chip.kind.${kind}`),
    ])
    expect([...keys].filter((key) => !has(tree as Record<string, unknown>, key))).toEqual([])
  })

  it('every kind a chip can carry is in CREDENTIAL_KINDS', () => {
    const kinds = capabilityChips(caps).flatMap((chip) => (chip.params.kind ? [chip.params.kind] : []))
    expect(kinds.filter((kind) => !(CREDENTIAL_KINDS as readonly string[]).includes(kind))).toEqual([])
  })
})
