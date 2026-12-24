import { describe, expect, it } from '@jest/globals'
import {
  MOCK_FRAME_HELPER,
  MOCK_FRAME_POLICY,
  MOCK_FRAME_SANDBOX,
  MOCK_WIDTHS,
  buildMockSrcdoc,
  isMockToolName,
  mockForCall,
  mockForEntry,
} from '~/lib/mock-frame'
import { MOCK_FRAME_HELPER as HELPER_SOURCE } from '~/lib/mock-frame-helper'
import type { MockDto, MockVersionDto } from '~/lib/mock-types'

const META = `<meta http-equiv="Content-Security-Policy" content="${MOCK_FRAME_POLICY}">`
const HEAD = `<!DOCTYPE html>${META}<script>${MOCK_FRAME_HELPER}</script>`

const version = (n: number, toolCallId: string | null): MockVersionDto => ({
  version: n,
  bytes: 10,
  note: '',
  toolCallId,
  createdAt: '2026-12-23T00:00:00.000Z',
  expired: false,
})

const mock = (id: string, versions: MockVersionDto[]): MockDto => ({
  id,
  title: id,
  slug: id,
  status: 'ACTIVE',
  latestVersion: versions[0]?.version ?? 0,
  threadId: 't1',
  ticketId: null,
  updatedAt: '2026-12-23T00:00:00.000Z',
  versions,
  openComments: 0,
  unsentComments: 0,
  threadArchived: false,
  threadTurnOpen: false,
  approvedVersion: null,
  approvedAt: null,
  approvedBy: null,
})

describe('frame constants', () => {
  it('pins the policy, the sandbox and the widths', () => {
    expect(MOCK_FRAME_POLICY).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; form-action 'none'; base-uri 'none'",
    )
    expect(MOCK_FRAME_SANDBOX).toBe('allow-scripts')
    expect(MOCK_WIDTHS).toEqual([390, 768, 1280])
  })

  it('cannot break out of the content attribute', () => {
    expect(MOCK_FRAME_POLICY).not.toContain('"')
  })
})

describe('buildMockSrcdoc', () => {
  it('puts the doctype then the policy first', () => {
    expect(buildMockSrcdoc('<!doctype html><html><body>x</body></html>')).toBe(`${HEAD}<html><body>x</body></html>`)
  })

  it.each([
    ['\uFEFF \n<!DOCTYPE HTML>\n<html>x</html>'],
    ['<!doctype html SYSTEM "about:legacy-compat"><html>x</html>'],
  ])('strips the mock\'s own doctype, whatever its form: %j', (input) => {
    const out = buildMockSrcdoc(input)
    expect(out.startsWith(HEAD)).toBe(true)
    expect(out.toLowerCase().match(/<!doctype/g)).toHaveLength(1)
  })

  it('keeps the policy ahead of koda\'s helper, and the helper ahead of the mock', () => {
    const out = buildMockSrcdoc('<p>mock</p>')
    expect(out.indexOf(META)).toBeLessThan(out.indexOf('<script>'))
    expect(out.indexOf(MOCK_FRAME_HELPER)).toBeLessThan(out.indexOf('<p>mock</p>'))
  })

  it('puts nothing but the helper between the policy and the mock', () => {
    expect(buildMockSrcdoc('<!doctype html><p>mock</p>')).toBe(
      `<!DOCTYPE html>${META}<script>${MOCK_FRAME_HELPER}</script><p>mock</p>`,
    )
  })

  it('takes the helper from its own file, unchanged', () => {
    expect(MOCK_FRAME_HELPER).toBe(HELPER_SOURCE)
    expect(buildMockSrcdoc('<p>x</p>')).toBe(`<!DOCTYPE html>${META}<script>${HELPER_SOURCE}</script><p>x</p>`)
  })

  it('has a helper that cannot end its own script element early or open a comment', () => {
    expect(MOCK_FRAME_HELPER.toLowerCase()).not.toContain('</script')
    expect(MOCK_FRAME_HELPER).not.toContain('<!--')
  })

  it('has a helper that parses as a script', () => {
    expect(() => new Function(MOCK_FRAME_HELPER)).not.toThrow()
  })

  it('has a helper that reads no cookie, storage, form value or network', () => {
    expect(MOCK_FRAME_HELPER).not.toMatch(/cookie|localStorage|sessionStorage|indexedDB|fetch|XMLHttpRequest|WebSocket|sendBeacon|\.value\b/)
  })

  it('has a helper that cancels a click on any link or area with an href', () => {
    expect(MOCK_FRAME_HELPER).toContain("closest(target, 'a[href], area[href]')")
  })

  it('keeps the policy first when the mock carries its own policy or a leading comment', () => {
    const out = buildMockSrcdoc('<!doctype html><!-- hi --><meta http-equiv="Content-Security-Policy" content="default-src *"><p>x</p>')
    expect(out.indexOf(META)).toBeGreaterThanOrEqual(0)
    expect(out.indexOf(META)).toBeLessThan(out.indexOf('default-src *'))
  })

  it.each([
    ['<p>x</p>'],
    ['<script>alert(1)</script><html></html>'],
    [''],
  ])('prepends the doctype and policy to a mock with no doctype: %j', (input) => {
    expect(buildMockSrcdoc(input)).toBe(`${HEAD}${input}`)
  })

  it('leaves a later doctype untouched', () => {
    const body = '<html><body><pre><!doctype html></pre></body></html>'
    expect(buildMockSrcdoc(`<!doctype html>${body}`)).toBe(`${HEAD}${body}`)
    expect(buildMockSrcdoc(body)).toBe(`${HEAD}${body}`)
  })
})

describe('mockForCall', () => {
  const second = version(2, 'call-2')
  const first = version(1, 'call-1')
  const other = version(1, null)
  const mocks = [mock('a', [other]), mock('b', [second, first])]

  it('finds the version a tool call made, across mocks', () => {
    expect(mockForCall(mocks, 'call-1')).toEqual({ mock: mocks[1], version: first })
    expect(mockForCall(mocks, 'call-2')).toEqual({ mock: mocks[1], version: second })
  })

  it('finds none for an unknown or empty call', () => {
    expect(mockForCall(mocks, 'call-9')).toBeNull()
    expect(mockForCall(mocks, '')).toBeNull()
    expect(mockForCall([mock('c', [version(1, '')])], '')).toBeNull()
    expect(mockForCall([], 'call-1')).toBeNull()
  })
})

describe('mockForEntry', () => {
  const mocks = [mock('mk-a', [version(2, 'mcp-2'), version(1, 'mcp-1')])]
  const line = 'mock mk-a v2: inbox-row (120 bytes)'
  const entry = (over: Partial<{ callId: string; name: string; isError: boolean | null; preview: string }> = {}) =>
    ({ callId: 'toolu_1', name: 'koda_edit_mock', isError: false, preview: '', ...over })
  const found = { mock: mocks[0], version: mocks[0].versions[0] }

  it('finds the version by the call id of a mock tool', () => {
    expect(mockForEntry(mocks, entry({ callId: 'mcp-2' }))).toEqual(found)
  })

  it('does not match the call id of another tool', () => {
    expect(mockForEntry(mocks, entry({ callId: 'mcp-2', name: 'read_file' }))).toBeNull()
  })

  it.each([
    ['the result line', line],
    ['the result line and its note', `${line}\nnote: 1 reference to outside resources will not load`],
    ['a JSON-escaped string', JSON.stringify([{ type: 'text', text: `${line}\nnote: x` }])],
  ])('finds the version from %s when the ids differ, under any tool name', (_label, preview) => {
    expect(mockForEntry(mocks, entry({ preview }))).toEqual(found)
    expect(mockForEntry(mocks, entry({ preview, name: 'Tool: koda' }))).toEqual(found)
  })

  it.each([
    ['a koda_get_mock header', 'mock mk-a v2: chars 0-5000 of 20000'],
    ['a koda_get_mock header that counts masked values', 'mock mk-a v2: chars 0-5000 of 20000, 2 masked'],
    ['a mock that is not in the thread', 'mock other v2: inbox-row (120 bytes)'],
    ['a version the mock does not have', 'mock mk-a v9: inbox-row (120 bytes)'],
    ['no line', 'done'],
  ])('finds none for %s', (_label, preview) => {
    expect(mockForEntry(mocks, entry({ preview }))).toBeNull()
  })

  it('takes the version on the result line over the one the call id names', () => {
    expect(mockForEntry(mocks, entry({ callId: 'mcp-1', preview: line }))).toEqual(found)
  })

  it.each([true, null])('finds none while isError is %s', (isError) => {
    expect(mockForEntry(mocks, entry({ isError, callId: 'mcp-2', preview: line }))).toBeNull()
  })
})

describe('isMockToolName', () => {
  it.each(['koda_publish_mock', 'koda_edit_mock', 'mcp__koda__koda_publish_mock', 'mcp__koda__koda_edit_mock'])(
    'recognises %s',
    (name) => {
      expect(isMockToolName(name)).toBe(true)
    },
  )

  it.each(['koda_list_mocks', 'xkoda_edit_mock', 'mcp_koda_edit_mock', 'koda_edit_mock__x', ''])('rejects %j', (name) => {
    expect(isMockToolName(name)).toBe(false)
  })
})
