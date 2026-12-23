import type { AuthEnvelope } from '~/server/utils/api'

/**
 * POST /api/auth/login/passkey — completes a passkey sign-in.
 *
 * The body `{ challengeId, credential }` travels upstream untouched. Cookies are set only when the
 * API accepts the answer; a refusal keeps the API's status (401) and sets nothing. Only `{ user }`
 * reaches the browser.
 */
export default defineEventHandler(async (event) => {
  const body = await readBody<{ challengeId: string; credential: unknown }>(event)
  const { status, body: responseBody } = await forwardToApi(event, '/auth/login/passkey', {
    method: 'POST',
    body,
  })

  if (status >= 400) {
    throw createError({
      statusCode: status,
      statusMessage: typeof responseBody === 'object' && responseBody && 'message' in responseBody
        ? String((responseBody as { message?: unknown }).message)
        : 'Passkey sign-in failed',
      data: responseBody,
    })
  }

  const data = unwrapAuth(responseBody as AuthEnvelope)
  setAuthCookies(event, { accessToken: data.accessToken, refreshToken: data.refreshToken })

  return { user: data.user }
})
