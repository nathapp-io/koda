/**
 * Stops any frame on a koda page from loading a document by address (see lib/frame-policy.ts).
 * A content policy that something else already set is left alone.
 */
import { APP_FRAME_POLICY } from '../../lib/frame-policy'

export default defineEventHandler((event) => {
  if (getResponseHeader(event, 'content-security-policy')) return
  setResponseHeader(event, 'content-security-policy', APP_FRAME_POLICY)
})
