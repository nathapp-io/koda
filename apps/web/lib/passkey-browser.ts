import {
  WebAuthnError,
  browserSupportsWebAuthn,
  browserSupportsWebAuthnAutofill,
  startAuthentication,
  startRegistration,
} from '@simplewebauthn/browser'

/**
 * The only module that imports `@simplewebauthn/browser`. Every call here is browser-only: callers
 * run it from client hooks or event handlers, never during SSR.
 */

export type PasskeyOptions = Parameters<typeof startAuthentication>[0]['optionsJSON']
export type PasskeyRegistrationOptions = Parameters<typeof startRegistration>[0]['optionsJSON']

export function passkeysSupported(): boolean {
  return typeof window !== 'undefined' && browserSupportsWebAuthn()
}

export async function passkeyAutofillSupported(): Promise<boolean> {
  return passkeysSupported() && (await browserSupportsWebAuthnAutofill())
}

// SimpleWebAuthn allocates its shared abort signal *after* awaiting conditional mediation.
// Own the signal before starting instead. A late library start can then only abort an unused
// library signal, never the one we passed to navigator.credentials for a newer prompt.
let prompt: AbortController | undefined

function beginPrompt(): AbortSignal {
  cancelPasskeyPrompt()
  prompt = new AbortController()
  return prompt.signal
}

export function registerPasskey(optionsJSON: PasskeyRegistrationOptions): Promise<unknown> {
  const signal = beginPrompt()
  return startRegistration({
    optionsJSON,
    overrideCreateOptions(options) {
      signal.throwIfAborted()
      return { ...options, signal }
    },
  })
}

export function signInPasskey(optionsJSON: PasskeyOptions, useBrowserAutofill = false): Promise<unknown> {
  const signal = beginPrompt()
  return startAuthentication({
    optionsJSON, useBrowserAutofill,
    overrideGetOptions(options) {
      signal.throwIfAborted()
      return { ...options, signal }
    },
  })
}

/** Cancel the open prompt or a start still waiting for browser support. */
export function cancelPasskeyPrompt(): void {
  prompt?.abort()
  prompt = undefined
}

/** The person cancelled, or a newer prompt replaced this one. */
export function isPasskeyCancelled(error: unknown): boolean {
  if (error instanceof WebAuthnError) {
    return error.code === 'ERROR_CEREMONY_ABORTED' || error.name === 'NotAllowedError' || error.name === 'AbortError'
  }
  const name = (error as { name?: unknown } | null)?.name
  return name === 'NotAllowedError' || name === 'AbortError'
}

/** This device already holds a passkey for the account. */
export function isPasskeyAlreadyRegistered(error: unknown): boolean {
  return error instanceof WebAuthnError && error.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED'
}

/** The page's own origin; a passkey works only at the address the server names. */
export function pageOrigin(): string {
  return typeof window === 'undefined' ? '' : window.location.origin
}
