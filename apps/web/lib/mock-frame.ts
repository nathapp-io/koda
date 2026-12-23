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
/** The line a publish or edit answers with (`publishedLine` in the API's `mock-tools.ts`): id, then version. */
const PUBLISHED_LINE = /mock (\S+) v(\d+): [a-z0-9-]+ \(\d+ bytes\)/

/**
 * Koda's own script inside the frame. In a `srcdoc` document `href="#x"` resolves against the embedding page, so a
 * click would navigate the frame away from the mock: cancel it and scroll instead. It reads no data and sends
 * nothing. It must never contain `</script`.
 */
export const MOCK_FRAME_HELPER = `document.addEventListener('click', function (event) {
  var link = event.target instanceof Element ? event.target.closest('a') : null
  var href = link && link.getAttribute('href')
  if (!href || href.charAt(0) !== '#') return
  event.preventDefault()
  var name = href.slice(1)
  if (!name) return
  try { name = decodeURIComponent(name) } catch (error) {}
  var found = document.getElementById(name) || Array.prototype.find.call(document.getElementsByName(name), function (node) {
    return node.localName === 'a'
  })
  if (found) found.scrollIntoView()
}, true)`

/** The frame's `srcdoc`: the policy is always first, ahead of the helper and of anything the mock says. */
export function buildMockSrcdoc(html: string): string {
  const body = html.replace(LEADING_DOCTYPE, '')
  return `<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="${MOCK_FRAME_POLICY}"><script>${MOCK_FRAME_HELPER}</script>${body}`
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

/**
 * The mock version a successful transcript entry stored, or null. The stored call id is the transcript's only on the
 * native backend (ACP backends number tool-host calls themselves), so the result line in the preview is the fallback,
 * under any tool name since ACP names are not verified.
 */
export function mockForEntry(
  mocks: MockDto[],
  entry: { callId: string; name: string; isError: boolean | null; preview: string },
): { mock: MockDto; version: MockVersionDto } | null {
  if (entry.isError !== false) return null
  const byCall = isMockToolName(entry.name) ? mockForCall(mocks, entry.callId) : null
  if (byCall) return byCall
  const line = PUBLISHED_LINE.exec(entry.preview)
  if (!line) return null
  const mock = mocks.find(candidate => candidate.id === line[1])
  const version = mock?.versions.find(candidate => candidate.version === Number(line[2]))
  return mock && version ? { mock, version } : null
}

/** True for a tool that writes a mock, also under a backend's `<prefix>__` name. */
export function isMockToolName(name: string): boolean {
  return MOCK_TOOL_NAMES.some(tool => name === tool || name.endsWith(`__${tool}`))
}
