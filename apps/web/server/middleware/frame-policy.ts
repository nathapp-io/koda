/**
 * Stops any frame on a koda page from loading a document by address (see lib/frame-policy.ts).
 * A content policy that something else already set keeps its rules; the frame rule is added when it has none.
 */
import { APP_FRAME_POLICY } from '../../lib/frame-policy'

const HAS_FRAME_SRC = /(?:^|[;,])\s*frame-src(?![\w-])/i

export default defineEventHandler((event) => {
  const current = getResponseHeader(event, 'content-security-policy')
  if (!current) {
    setResponseHeader(event, 'content-security-policy', APP_FRAME_POLICY)
    return
  }
  const policy = Array.isArray(current) ? current.join(', ') : String(current)
  if (HAS_FRAME_SRC.test(policy)) return
  setResponseHeader(event, 'content-security-policy', `${policy}; ${APP_FRAME_POLICY}`)
})
