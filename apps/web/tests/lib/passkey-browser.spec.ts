import { afterEach, beforeEach, expect, jest, test } from '@jest/globals'
import {
  cancelPasskeyPrompt, isPasskeyAlreadyRegistered, isPasskeyCancelled, registerPasskey, signInPasskey,
} from '../../lib/passkey-browser'

// Exercise the installed browser library. Only the platform credentials API is fake.
const get = jest.fn<(_options: CredentialRequestOptions) => Promise<never>>()
const create = jest.fn<() => Promise<never>>()
const supported = jest.fn<() => Promise<boolean>>()
const originals = Object.getOwnPropertyDescriptors(globalThis)
const options = { challenge: 'YQ' }

beforeEach(() => {
  get.mockReset().mockImplementation(() => new Promise(() => undefined))
  supported.mockReset().mockResolvedValue(true)
  Object.defineProperties(globalThis, {
    navigator: { configurable: true, value: { credentials: { get, create } } },
    document: { configurable: true, value: { querySelectorAll: () => [{}] } },
    PublicKeyCredential: { configurable: true, value: class { static isConditionalMediationAvailable = supported } },
  })
})
afterEach(() => {
  cancelPasskeyPrompt()
  for (const key of ['navigator', 'document', 'PublicKeyCredential']) {
    if (originals[key]) Object.defineProperty(globalThis, key, originals[key])
    else Reflect.deleteProperty(globalThis, key)
  }
})

test('autofill uses conditional mediation and cancellation aborts the active browser request', async () => {
  void signInPasskey(options, true)
  await Promise.resolve()
  const request = get.mock.calls[0][0]
  expect(request.mediation).toBe('conditional')
  expect(request.publicKey?.allowCredentials).toEqual([])
  expect(request.signal?.aborted).toBe(false)
  cancelPasskeyPrompt()
  expect(request.signal?.aborted).toBe(true)
})

test('cancellation during the support check prevents a late prompt even without a replacement', async () => {
  const result = signInPasskey(options, true).catch(isPasskeyCancelled)
  cancelPasskeyPrompt()
  await Promise.resolve()
  expect(get).not.toHaveBeenCalled()
  await expect(result).resolves.toBe(true)
})

test('a late conditional support check cannot open a prompt or abort its explicit replacement', async () => {
  let release!: (ok: boolean) => void
  supported.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
  const old = signInPasskey(options, true).catch(isPasskeyCancelled)
  cancelPasskeyPrompt()
  void signInPasskey(options)
  const explicit = get.mock.calls[0][0]
  expect(explicit.mediation).toBeUndefined()
  release(true)
  await Promise.resolve()
  expect(get).toHaveBeenCalledTimes(1)
  expect(explicit.signal?.aborted).toBe(false)
  await expect(old).resolves.toBe(true)
})

test.each(['InvalidStateError', 'NotAllowedError', 'AbortError'])('classifies registration %s', async name => {
  create.mockRejectedValueOnce(Object.assign(new Error(), { name }))
  const error = await registerPasskey({
    ...options, rp: { name: 'Koda' }, user: { id: 'YQ', name: 'Ada', displayName: 'Ada' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
  }).catch((err: unknown) => err)
  expect(isPasskeyAlreadyRegistered(error)).toBe(name === 'InvalidStateError')
  expect(isPasskeyCancelled(error)).toBe(name !== 'InvalidStateError')
  expect(isPasskeyCancelled(new Error())).toBe(false)
})
