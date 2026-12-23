/** Rules for showing a mock. Its HTML is untrusted model output: keep the frame locked. */
import type { MockDto, MockVersionDto } from './mock-types'

/** Content policy of the frame. It goes into a double-quoted attribute, so it must hold no `"`. */
export const MOCK_FRAME_POLICY
  = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; form-action 'none'; base-uri 'none'"

/** Never add `allow-same-origin`: with scripts allowed, the mock could reach the app. */
export const MOCK_FRAME_SANDBOX = 'allow-scripts'

export const MOCK_WIDTHS = [390, 768, 1280] as const

const LEADING_DOCTYPE = /^\uFEFF?\s*<!doctype[^>]*>/i
const MOCK_TOOL_NAMES = ['koda_publish_mock', 'koda_edit_mock'] as const

/** The frame's `srcdoc`: the policy is always first, ahead of anything the mock says. */
export function buildMockSrcdoc(html: string): string {
  const body = html.replace(LEADING_DOCTYPE, '')
  return `<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="${MOCK_FRAME_POLICY}">${body}`
}

/** The mock version a tool call stored, or null. */
export function mockForCall(mocks: MockDto[], callId: string): { mock: MockDto; version: MockVersionDto } | null {
  if (!callId) return null
  for (const mock of mocks) {
    const version = mock.versions.find(candidate => candidate.toolCallId === callId)
    if (version) return { mock, version }
  }
  return null
}

/** True for a tool that writes a mock, also under a backend's `<prefix>__` name. */
export function isMockToolName(name: string): boolean {
  return MOCK_TOOL_NAMES.some(tool => name === tool || name.endsWith(`__${tool}`))
}
