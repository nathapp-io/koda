import type { AuthEnvelope } from '~/server/utils/api'

/**
 * POST /api/auth/login/2fa — the code step of a two-factor sign-in.
 *
 * account-2fa US-011: the challenge token the password step returned is the only credential, so the
 * body travels upstream untouched: `{ challengeToken, '2fa' }` for an authenticator code, or
 * `{ challengeToken, recoveryCode }` for a recovery code. `2fa` is the API's field name (the guard
 * reads the presented code from it), which is why the browser can send either shape here.
 *
 * The cookies are set only for a completed sign-in. A refusal keeps the API's own status — 401 for a
 * spent or expired challenge, 403 for a wrong code — so the page can tell "sign in again" from "that
 * code is wrong", and nothing is stored on the way out.
 */
export default defineEventHandler(async (event) => {
  const body = await readBody<{ challengeToken: string; '2fa'?: string; recoveryCode?: string }>(event)
  const { status, body: responseBody } = await forwardToApi(event, '/auth/login/2fa', {
    method: 'POST',
    body,
  })

  if (status >= 400) {
    throw createError({
      statusCode: status,
      statusMessage: typeof responseBody === 'object' && responseBody && 'message' in responseBody
        ? String((responseBody as { message?: unknown }).message)
        : 'Two-factor verification failed',
      data: responseBody,
    })
  }

  const data = unwrapAuth(responseBody as AuthEnvelope)
  setAuthCookies(event, { accessToken: data.accessToken, refreshToken: data.refreshToken })

  return { user: data.user }
})
