import { test, expect, type Page } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { createUser, login, E2E_ADMIN } from './fixtures/api-client'
import { waitForHydration, webLogin } from './fixtures/page-helpers'
import { webUrl } from './fixtures/password-journeys'

/**
 * account-passkeys (#734): add a passkey, sign in with it, remove it. Chrome's virtual authenticator
 * holds the passkey and answers every prompt at once, so the real browser API, the web server and the
 * API's verification all run.
 */
const PASSWORD = 'E2ePassword1!'

const DEVICE = { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, automaticPresenceSimulation: true } as const

/** Answers `skipPin`: from then on the device holds the same passkey but answers without the person's PIN. */
async function addVirtualAuthenticator(page: Page): Promise<() => Promise<void>> {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { ...DEVICE, hasUserVerification: true, isUserVerified: true },
  })
  return async () => {
    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId })
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId })
    const next = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { ...DEVICE, hasUserVerification: false } })
    await cdp.send('WebAuthn.addCredential', { authenticatorId: next.authenticatorId, credential: credentials[0] })
    // Without a PIN this device shows a passkey only when the page names it; a password manager has no such
    // limit. The name is added in the browser alone: what koda asks for and checks stays as it is.
    await page.addInitScript((id) => {
      const get = navigator.credentials.get.bind(navigator.credentials)
      navigator.credentials.get = (options) => get({
        ...options,
        publicKey: {
          ...(options?.publicKey as PublicKeyCredentialRequestOptions),
          allowCredentials: [{ type: 'public-key', id: Uint8Array.from(atob(id), char => char.charCodeAt(0)) }],
        },
      })
    }, credentials[0].credentialId)
  }
}

/** The virtual authenticator also answers autofill by itself, so the button journeys turn autofill off. */
async function disableAutofill(page: Page): Promise<void> {
  await page.addInitScript(() => {
    PublicKeyCredential.isConditionalMediationAvailable = async () => false
  })
}

async function openPasskeys(page: Page): Promise<void> {
  await page.goto(`${webUrl()}/settings/account`)
  await waitForHydration(page)
  await page.getByRole('tab', { name: 'Passkeys' }).click()
}

async function addPasskey(page: Page, name: string): Promise<void> {
  await openPasskeys(page)
  await page.getByTestId('account-passkey-add').click()
  await page.locator('#account-passkey-name').fill(name)
  await page.locator('#account-passkey-password').fill(PASSWORD)
  await page.getByTestId('account-passkey-add-submit').click()
  await expect(page.getByTestId('account-passkey-row')).toContainText(name)
}

async function openLoginSignedOut(page: Page): Promise<void> {
  await page.context().clearCookies()
  await page.goto(`${webUrl()}/login`)
}

test.describe('the passkey journey', () => {
  let email: string
  let skipPin: () => Promise<void>

  test.beforeEach(async ({ page }) => {
    email = `passkey-${randomBytes(4).toString('hex')}@koda-e2e.test`
    const { token } = await login(E2E_ADMIN.email, E2E_ADMIN.password)
    await createUser(token, { email, name: 'Passkey E2E', password: PASSWORD })
    skipPin = await addVirtualAuthenticator(page)
  })

  test('add a passkey, sign in with the button, then remove it', async ({ page }) => {
    await disableAutofill(page)
    await webLogin(page, email, PASSWORD)
    await addPasskey(page, 'E2E laptop')
    await expect(page.getByTestId('account-passkey-row')).toContainText('Never used')

    await openLoginSignedOut(page)
    await waitForHydration(page)
    await page.getByTestId('passkey-sign-in').click()
    await expect(page).not.toHaveURL(/\/login/)

    // The session is this account's, and the sign-in was recorded on the passkey.
    await openPasskeys(page)
    const row = page.getByTestId('account-passkey-row')
    await expect(row).toContainText('E2E laptop')
    await expect(row).toContainText('Last used')

    await page.getByTestId('account-passkey-remove').click()
    await page.locator('#account-passkey-remove-password').fill(PASSWORD)
    await page.getByTestId('account-passkey-remove-submit').click()
    await expect(page.getByTestId('account-passkeys-empty')).toBeVisible()

    // The authenticator still holds the key, but the server no longer accepts it.
    await openLoginSignedOut(page)
    await waitForHydration(page)
    await page.getByTestId('passkey-sign-in').click()
    await expect(page.getByTestId('login-error')).toHaveText('That passkey did not work. Try again or use your password.')
    await expect(page).toHaveURL(/\/login/)
  })

  test('browser autofill signs in without the button', async ({ page }) => {
    await webLogin(page, email, PASSWORD)
    await addPasskey(page, 'E2E autofill')

    await openLoginSignedOut(page)
    await expect(page).not.toHaveURL(/\/login/)
    await openPasskeys(page)
    await expect(page.getByTestId('account-passkey-row')).toContainText('Last used')
  })
  test.describe('with the PIN rule turned off', () => {
    // The rule is instance-wide: always turn it back on, which needs no proof.
    test.afterEach(async () => {
      const { token } = await login(E2E_ADMIN.email, E2E_ADMIN.password)
      const res = await fetch(`${process.env['E2E_API_URL']}/api/admin/security/passkeys`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ requirePasskeyVerification: true }),
      })
      expect(res.ok).toBe(true)
    })

    test('an admin proves who they are, and a passkey then signs in without its PIN', async ({ page }) => {
      await disableAutofill(page)
      await webLogin(page, email, PASSWORD)
      await addPasskey(page, 'E2E no PIN')

      // While the rule is on, an answer without the PIN is refused.
      await skipPin()
      await openLoginSignedOut(page)
      await waitForHydration(page)
      const asked = page.waitForResponse(res => res.url().endsWith('/auth/login/passkey/options'))
      await page.getByTestId('passkey-sign-in').click()
      await asked
      // The browser refuses silently, so give a wrongly accepted sign-in the time to leave the page.
      await page.waitForTimeout(1_500)
      await expect(page).toHaveURL(/\/login/)

      await webLogin(page)
      await page.goto(`${webUrl()}/admin/security`)
      await waitForHydration(page)
      const rule = page.getByTestId('security-passkey-pin')
      await rule.click()
      await page.getByTestId('identity-proof-value').fill('WrongPassword1!')
      await page.getByTestId('identity-proof-confirm').click()
      await expect(page.getByTestId('identity-proof-error')).toHaveText('The current password is incorrect')
      await expect(page.getByTestId('identity-proof-value')).toBeFocused()
      await expect(rule).toBeChecked()
      await page.getByTestId('identity-proof-value').fill(E2E_ADMIN.password)
      await page.getByTestId('identity-proof-confirm').click()
      await expect(page.getByTestId('identity-proof-dialog')).toHaveCount(0)
      await page.reload()
      await waitForHydration(page)
      await expect(rule).not.toBeChecked()

      await openLoginSignedOut(page)
      await waitForHydration(page)
      await page.getByTestId('passkey-sign-in').click()
      await expect(page).not.toHaveURL(/\/login/)
    })
  })
})
