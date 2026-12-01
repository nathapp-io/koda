import type { AuthEnvelope } from '~/server/utils/api'

/** Complete enforced two-factor enrollment; only a successful response establishes cookies. */
export default defineEventHandler(async (event) => {
  const body = await readBody<{ challengeToken: string; '2fa': string }>(event)
  const { status, body: responseBody } = await forwardToApi(event, '/auth/login/2fa/enroll', {
    method: 'POST',
    body,
  })

  if (status >= 400) {
    throw createError({
      statusCode: status,
      statusMessage: typeof responseBody === 'object' && responseBody && 'message' in responseBody
        ? String((responseBody as { message?: unknown }).message)
        : 'Two-factor enrollment failed',
      data: responseBody,
    })
  }

  const data = unwrapAuth(responseBody as AuthEnvelope) as { accessToken: string; refreshToken: string; user: unknown; recoveryCodes: string[] }
  setAuthCookies(event, { accessToken: data.accessToken, refreshToken: data.refreshToken })
  return { user: data.user, recoveryCodes: data.recoveryCodes }
})
