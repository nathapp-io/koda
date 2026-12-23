import { safeRedirectPath } from '~/lib/safe-redirect'

export default defineNuxtRouteMiddleware(async (to, _from) => {
  const auth = useAuth()

  // Guest-only routes where authenticated users should be redirected
  const guestOnly = ['/login', '/register', '/forgot-password'].includes(to.path) || to.path.startsWith('/reset-password/')

  // US-007: the public invite accept screen is visible signed in or out, so it
  // never bounces an anonymous visitor to /login (the API authorizes by token).
  if (to.path.startsWith('/invite/')) {
    return
  }

  const priorCreation = auth.accountCreation?.value
  // We only know the user is authenticated once /api/auth/me succeeds.
  // That endpoint uses the httpOnly cookie, so JS can probe it safely.
  if (!auth.user.value) {
    await auth.fetchUser()
  }

  // If unauthenticated and trying to access a protected route (not /login or /register)
  if (!auth.isAuthenticated.value && auth.sessionUnavailable?.value && !guestOnly) {
    return abortNavigation(createError({
      statusCode: 503,
      statusMessage: 'Service Unavailable',
      fatal: true,
      data: { redirect: to.fullPath },
    }))
  }

  if (!auth.isAuthenticated.value && !guestOnly) {
    return navigateTo(to.fullPath === '/'
      ? { path: '/login' }
      : { path: '/login', query: { redirect: to.fullPath } })
  }

  // If authenticated and trying to access a guest-only route
  if (auth.isAuthenticated.value && guestOnly) {
    // While middleware is pending, the issuer's navigateTo only returns a path. Honor
    // that destination here, but never replay it on a later guest-route visit.
    const created = auth.accountCreation?.value
    if (created && created !== priorCreation) return navigateTo(safeRedirectPath(created.accountDestination))

    // A released login may have finished during the probe. The redirect skips login.vue,
    // so claim its result here before showing the same success message as the page.
    const attempt = auth.loginAttempt?.value
    if (to.path === '/login' && attempt?.status === 'completed' && auth.takeReleasedLogin(attempt)) {
      const i18n = useNuxtApp().$i18n as { t: (key: string) => string }
      useAppToast().success(i18n.t('toast.loggedIn'))
    }
    return navigateTo(safeRedirectPath(to.query.redirect))
  }
})
