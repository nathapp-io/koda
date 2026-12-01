import type { AuthEnvelope } from '~/server/utils/api'

/**
 * POST /api/auth/login — the password step.
 *
 * account-2fa US-011: the answer is one of two shapes and they must never be confused. A session
 * answer sets the httpOnly cookies and returns the user, as it always has. A two-factor challenge
 * creates no session upstream, so this route sets no cookie at all and hands the challenge to the
 * browser: the sign-in is only half done, and a cookie here would authenticate a user who has not
 * presented the second factor yet.
 */
export default defineEventHandler(async (event) => {
  const body = await readBody<{ email: string; password: string }>(event)
  const { status, body: responseBody } = await forwardToApi(event, '/auth/login', {
    method: 'POST',
    body,
  })

  if (status >= 400) {
    throw createError({
      statusCode: status,
      statusMessage: typeof responseBody === 'object' && responseBody && 'message' in responseBody
        ? String((responseBody as { message?: unknown }).message)
        : 'Login failed',
      data: responseBody,
    })
  }

  const data = unwrapAuth(responseBody as AuthEnvelope)

  if (data.twoFactorRequired === true) {
    return {
      twoFactorRequired: true,
      enrollmentRequired: data.enrollmentRequired === true,
      challengeToken: data.challengeToken,
      expiresAt: data.expiresAt,
    }
  }

  setAuthCookies(event, { accessToken: data.accessToken, refreshToken: data.refreshToken })

  return { user: data.user }
})
