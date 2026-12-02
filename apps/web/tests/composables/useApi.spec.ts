import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals'
import { readFileSync } from 'fs'
import { join } from 'path'
import { ref, computed } from 'vue'
import { useI18n as realUseI18n } from 'vue-i18n'
import { mountSetup } from '../helpers/mount-sfc'

const webDir = join(__dirname, '../..')
const composablePath = join(webDir, 'composables', 'useApi.ts')

// ──────────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────────

function makeFetchMock() {
  return jest.fn((_url: string, _opts?: Record<string, unknown>) =>
    Promise.resolve({ data: 'ok' })
  )
}

function makeAuthEnv() {
  // The API client no longer reads a token from JS. Auth state is only used
  // to know whether the user is signed in (for middleware / UI).
  const userRef = ref<unknown>(null)
  const isAuthenticated = computed(() => !!userRef.value)

  const fakeUseAuth = () => ({ user: userRef, isAuthenticated })
  const fakeRuntimeConfig = () => ({
    public: { apiBaseUrl: 'http://localhost:3100' },
    apiInternalUrl: 'http://localhost:3100',
  })

  return { userRef, fakeUseAuth, fakeRuntimeConfig }
}

function fakeUseI18n() {
  return {
    locale: ref('en'),
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// AC1 — useApi.ts no longer reads tokens from JS state (WEB-02)
// ──────────────────────────────────────────────────────────────────────────────

describe('AC1: composables/useApi.ts does not depend on a client-side auth token', () => {
  test('source file does NOT read auth.token from JS state', () => {
    const source = readFileSync(composablePath, 'utf-8')
    // The Authorization header is no longer set from a JS-readable cookie;
    // the httpOnly cookie is forwarded by the browser instead.
    expect(source).not.toMatch(/auth\.token/)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC1b — Authorization header is NOT injected (cookies carry the auth now)
// ──────────────────────────────────────────────────────────────────────────────

describe('AC1b: no Authorization header is set in JS (httpOnly cookie carries auth)', () => {
  beforeEach(() => {
    const g = globalThis as Record<string, unknown>
    g.useRuntimeConfig = undefined
    g.useAuth = undefined
    g.useI18n = undefined
    g.$fetch = undefined
    g.import = undefined
  })

  test('GET request does not include Authorization header (cookie carries auth)', async () => {
    const fetchMock = makeFetchMock()
    const { fakeUseAuth, fakeRuntimeConfig } = makeAuthEnv()

    ;(globalThis as Record<string, unknown>).useRuntimeConfig = fakeRuntimeConfig
    ;(globalThis as Record<string, unknown>).useAuth = fakeUseAuth
    ;(globalThis as Record<string, unknown>).useI18n = fakeUseI18n
    ;(globalThis as Record<string, unknown>).$fetch = fetchMock

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await $api.get('/projects')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, calledOpts] = fetchMock.mock.calls[0]
    const headers = (calledOpts?.headers ?? {}) as Record<string, string>
    expect(headers['Authorization']).toBeUndefined()
  })

  test('POST request does not include Authorization header (cookie carries auth)', async () => {
    const fetchMock = makeFetchMock()
    const { fakeUseAuth, fakeRuntimeConfig } = makeAuthEnv()

    ;(globalThis as Record<string, unknown>).useRuntimeConfig = fakeRuntimeConfig
    ;(globalThis as Record<string, unknown>).useAuth = fakeUseAuth
    ;(globalThis as Record<string, unknown>).useI18n = fakeUseI18n
    ;(globalThis as Record<string, unknown>).$fetch = fetchMock

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await $api.post('/tickets', { title: 'test' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, calledOpts] = fetchMock.mock.calls[0]
    const headers = (calledOpts?.headers ?? {}) as Record<string, string>
    expect(headers['Authorization']).toBeUndefined()
  })

  test('PATCH request does not include Authorization header (cookie carries auth)', async () => {
    const fetchMock = makeFetchMock()
    const { fakeUseAuth, fakeRuntimeConfig } = makeAuthEnv()

    ;(globalThis as Record<string, unknown>).useRuntimeConfig = fakeRuntimeConfig
    ;(globalThis as Record<string, unknown>).useAuth = fakeUseAuth
    ;(globalThis as Record<string, unknown>).useI18n = fakeUseI18n
    ;(globalThis as Record<string, unknown>).$fetch = fetchMock

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await $api.patch('/tickets/1', { status: 'VERIFIED' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, calledOpts] = fetchMock.mock.calls[0]
    const headers = (calledOpts?.headers ?? {}) as Record<string, string>
    expect(headers['Authorization']).toBeUndefined()
  })

  test('DELETE request does not include Authorization header (cookie carries auth)', async () => {
    const fetchMock = makeFetchMock()
    const { fakeUseAuth, fakeRuntimeConfig } = makeAuthEnv()

    ;(globalThis as Record<string, unknown>).useRuntimeConfig = fakeRuntimeConfig
    ;(globalThis as Record<string, unknown>).useAuth = fakeUseAuth
    ;(globalThis as Record<string, unknown>).useI18n = fakeUseI18n
    ;(globalThis as Record<string, unknown>).$fetch = fetchMock

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await $api.delete('/tickets/1')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, calledOpts] = fetchMock.mock.calls[0]
    const headers = (calledOpts?.headers ?? {}) as Record<string, string>
    expect(headers['Authorization']).toBeUndefined()
  })

  test('PUT sends the body with method PUT and no Authorization header (S4a)', async () => {
    const fetchMock = makeFetchMock()
    const { fakeUseAuth, fakeRuntimeConfig } = makeAuthEnv()

    ;(globalThis as Record<string, unknown>).useRuntimeConfig = fakeRuntimeConfig
    ;(globalThis as Record<string, unknown>).useAuth = fakeUseAuth
    ;(globalThis as Record<string, unknown>).useI18n = fakeUseI18n
    ;(globalThis as Record<string, unknown>).$fetch = fetchMock

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await $api.put('/me/notification-preferences', { items: [{ category: 'ASSIGNED', inApp: false }] })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, calledOpts] = fetchMock.mock.calls[0]
    expect(url).toBe('http://localhost:3100/me/notification-preferences')
    expect(calledOpts?.method).toBe('PUT')
    expect(calledOpts?.body).toEqual({ items: [{ category: 'ASSIGNED', inApp: false }] })
    const headers = (calledOpts?.headers ?? {}) as Record<string, string>
    expect(headers['Authorization']).toBeUndefined()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC5 — useApi baseURL computation based on import.meta.server
// ──────────────────────────────────────────────────────────────────────────────

describe('AC5: useApi baseURL uses import.meta.server for SSR', () => {
  test('source uses import.meta.server instead of process.server', () => {
    const source = readFileSync(composablePath, 'utf-8')
    expect(source).toContain('import.meta.server')
    expect(source).not.toMatch(/process\.server\s*\?/)
  })

  test('source references apiInternalUrl config', () => {
    const source = readFileSync(composablePath, 'utf-8')
    expect(source).toContain('apiInternalUrl')
  })

  test('source references public.apiBaseUrl config', () => {
    const source = readFileSync(composablePath, 'utf-8')
    expect(source).toContain('public.apiBaseUrl')
  })

  test('source code conditionally assigns baseURL using import.meta.server', () => {
    const source = readFileSync(composablePath, 'utf-8')
    expect(source).toMatch(/const\s+baseURL\s*=\s*import\.meta\.server\s*\?\s*[^:]+:\s*config\.public\.apiBaseUrl/)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// H9 — SSR cookie forwarding + caller header merging
// ──────────────────────────────────────────────────────────────────────────────

describe('H9: mergeHeaders merges caller headers over the locale base', () => {
  test('caller headers are added on top of base headers', async () => {
    const mod = await import(`${composablePath}`)
    const merged = mod.mergeHeaders({ 'X-Caller': '1' }, { 'Accept-Language': 'en' })
    expect(merged).toEqual({ 'X-Caller': '1', 'Accept-Language': 'en' })
  })

  test('caller headers win on key conflicts', async () => {
    const mod = await import(`${composablePath}`)
    const merged = mod.mergeHeaders(
      { 'Accept-Language': 'zh' },
      { 'Accept-Language': 'en', lang: 'en' },
    )
    expect(merged).toEqual({ 'Accept-Language': 'zh', lang: 'en' })
  })

  test('missing caller headers falls back to the base', async () => {
    const mod = await import(`${composablePath}`)
    const merged = mod.mergeHeaders(undefined, { 'Accept-Language': 'en' })
    expect(merged).toEqual({ 'Accept-Language': 'en' })
  })
})

describe('H9: useApi merges (not replaces) caller headers at request time', () => {
  const g = globalThis as Record<string, unknown>

  beforeEach(() => {
    g.useRuntimeConfig = () => ({
      public: { apiBaseUrl: '/api' },
      apiInternalUrl: 'http://localhost:3100',
    })
    // Outside a component setup the locale comes from the Nuxt app's i18n composer, which is the
    // only source a route middleware has (see resolveApiLocale).
    g.useNuxtApp = () => ({ $i18n: { locale: ref('en') } })
  })

  afterEach(() => {
    g.__JEST_IS_SERVER__ = false
    delete g.useNuxtApp
  })

  test('client-side request passes caller headers alongside locale headers', async () => {
    const fetchMock = makeFetchMock()
    g.$fetch = fetchMock

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await $api.get('/projects', { headers: { 'X-Caller': '1' } })

    const [, calledOpts] = fetchMock.mock.calls[0]
    const headers = (calledOpts?.headers ?? {}) as Record<string, string>
    expect(headers['X-Caller']).toBe('1')
    expect(headers['Accept-Language']).toBe('en')
    expect(headers['lang']).toBe('en')
  })

  test('caller headers override the locale base on conflict', async () => {
    const fetchMock = makeFetchMock()
    g.$fetch = fetchMock

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await $api.get('/projects', { headers: { 'Accept-Language': 'zh' } })

    const [, calledOpts] = fetchMock.mock.calls[0]
    const headers = (calledOpts?.headers ?? {}) as Record<string, string>
    expect(headers['Accept-Language']).toBe('zh')
  })
})

describe('H9: useApi routes server-side calls through useRequestFetch', () => {
  const g = globalThis as Record<string, unknown>

  beforeEach(() => {
    g.useRuntimeConfig = () => ({
      public: { apiBaseUrl: '/api' },
      apiInternalUrl: 'http://localhost:3100',
    })
    // No component instance here: the app composer is where the locale comes from.
    g.useNuxtApp = () => ({ $i18n: { locale: ref('en') } })
    // SSR reads the client IP resolved by server/middleware/client-ip.ts.
    g.useRequestEvent = () => ({ context: { clientIp: '203.0.113.20' } })
  })

  afterEach(() => {
    g.__JEST_IS_SERVER__ = false
    g.useRequestFetch = undefined
    delete g.useRequestEvent
    delete g.useNuxtApp
  })

  test('source conditionally selects useRequestFetch on the server', () => {
    const source = readFileSync(composablePath, 'utf-8')
    expect(source).toMatch(/if \(import\.meta\.server\)/)
    expect(source).toContain('useRequestFetch()')
    // The fetch instance must feed the request call site
    expect(source).toMatch(/await requestFetch\(/)
  })

  test('server-side request goes through the useRequestFetch instance', async () => {
    const requestFetchMock = makeFetchMock()
    const clientFetchMock = makeFetchMock()
    g.__JEST_IS_SERVER__ = true
    g.useRequestFetch = () => requestFetchMock
    g.$fetch = clientFetchMock

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await $api.get('/projects/1')

    expect(requestFetchMock).toHaveBeenCalledTimes(1)
    expect(clientFetchMock).not.toHaveBeenCalled()
    // SSR calls hit the internal upstream URL, not the client /api proxy
    const [calledUrl] = requestFetchMock.mock.calls[0]
    expect(calledUrl).toBe('http://localhost:3100/api/projects/1')
  })

  test('server-side request still merges caller headers', async () => {
    const requestFetchMock = makeFetchMock()
    g.__JEST_IS_SERVER__ = true
    g.useRequestFetch = () => requestFetchMock
    g.$fetch = makeFetchMock()

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await $api.get('/projects/1', { headers: { 'X-Caller': '1' } })

    const [, calledOpts] = requestFetchMock.mock.calls[0]
    const headers = (calledOpts?.headers ?? {}) as Record<string, string>
    expect(headers['X-Caller']).toBe('1')
    expect(headers['Accept-Language']).toBe('en')
  })

  test('server-side request names the browser socket peer, which a caller cannot override', async () => {
    const requestFetchMock = makeFetchMock()
    g.__JEST_IS_SERVER__ = true
    g.useRequestFetch = () => requestFetchMock
    g.$fetch = makeFetchMock()

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await $api.get('/projects/1', { headers: { 'x-client-ip': '6.6.6.6' } })

    const [, calledOpts] = requestFetchMock.mock.calls[0]
    const headers = (calledOpts?.headers ?? {}) as Record<string, string>
    expect(headers['x-client-ip']).toBe('203.0.113.20')
  })

  test('server-side request names the browser in x-forwarded-for, which a caller cannot override (#445)', async () => {
    const requestFetchMock = makeFetchMock()
    g.__JEST_IS_SERVER__ = true
    g.useRequestFetch = () => requestFetchMock
    g.$fetch = makeFetchMock()

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await $api.get('/projects/1', { headers: { 'x-forwarded-for': '6.6.6.6' } })

    const [, calledOpts] = requestFetchMock.mock.calls[0]
    const headers = (calledOpts?.headers ?? {}) as Record<string, string>
    expect(headers['x-forwarded-for']).toBe('203.0.113.20')
  })

  test('client-side request still sends no x-forwarded-for (the /api proxy sets it)', async () => {
    const clientFetchMock = makeFetchMock()
    g.__JEST_IS_SERVER__ = false
    g.$fetch = clientFetchMock

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await $api.get('/projects/1')

    const [, calledOpts] = clientFetchMock.mock.calls[0]
    const headers = (calledOpts?.headers ?? {}) as Record<string, string>
    expect(headers['x-forwarded-for']).toBeUndefined()
  })

  test('client-side request sends no x-client-ip (the /api proxy sets it)', async () => {
    const clientFetchMock = makeFetchMock()
    g.__JEST_IS_SERVER__ = false
    g.$fetch = clientFetchMock

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await $api.get('/projects/1')

    const [, calledOpts] = clientFetchMock.mock.calls[0]
    const headers = (calledOpts?.headers ?? {}) as Record<string, string>
    expect(headers['x-client-ip']).toBeUndefined()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// M22 — one silent refresh + retry on 401 (client only)
// ──────────────────────────────────────────────────────────────────────────────

describe('M22: shouldRetryAfter401 retry decision helper', () => {
  test('retries on 401 for a client-side call that has not been retried', async () => {
    const mod = await import(`${composablePath}`)
    expect(mod.shouldRetryAfter401(401, true, false)).toBe(true)
  })

  test('does not retry on other statuses', async () => {
    const mod = await import(`${composablePath}`)
    expect(mod.shouldRetryAfter401(403, true, false)).toBe(false)
    expect(mod.shouldRetryAfter401(500, true, false)).toBe(false)
  })

  test('does not retry when the status is unknown', async () => {
    const mod = await import(`${composablePath}`)
    expect(mod.shouldRetryAfter401(undefined, true, false)).toBe(false)
  })

  test('does not retry on the server (SSR must not silently refresh)', async () => {
    const mod = await import(`${composablePath}`)
    expect(mod.shouldRetryAfter401(401, false, false)).toBe(false)
  })

  test('does not retry when the request was already retried (loop guard)', async () => {
    const mod = await import(`${composablePath}`)
    expect(mod.shouldRetryAfter401(401, true, true)).toBe(false)
  })
})

describe('M22: extractErrorStatus helper', () => {
  test('reads err.status first', async () => {
    const mod = await import(`${composablePath}`)
    expect(mod.extractErrorStatus({ status: 401 })).toBe(401)
  })

  test('falls back to err.response.status', async () => {
    const mod = await import(`${composablePath}`)
    expect(mod.extractErrorStatus({ response: { status: 401 } })).toBe(401)
  })

  test('returns undefined for non-object errors and missing fields', async () => {
    const mod = await import(`${composablePath}`)
    expect(mod.extractErrorStatus('boom')).toBeUndefined()
    expect(mod.extractErrorStatus(null)).toBeUndefined()
    expect(mod.extractErrorStatus({})).toBeUndefined()
    expect(mod.extractErrorStatus({ status: '401' })).toBeUndefined()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// B3 — field-validation errors are not "the link is dead"
// ──────────────────────────────────────────────────────────────────────────────

describe('B3: extractFieldError helper', () => {
  test('reads the field message off an unwrapped ApiError envelope', async () => {
    const mod = await import(`${composablePath}`)
    const error = new mod.ApiError(-2, 'Validation failed', { newPassword: ['Password must contain an uppercase letter'] })
    expect(mod.extractFieldError(error, 'newPassword')).toBe('Password must contain an uppercase letter')
  })

  test('reads the same envelope off a raw $fetch error body', async () => {
    const mod = await import(`${composablePath}`)
    const error = { status: 400, data: { ret: -2, errors: { newPassword: ['too short'] } } }
    expect(mod.extractFieldError(error, 'newPassword')).toBe('too short')
  })

  test('skips blank messages', async () => {
    const mod = await import(`${composablePath}`)
    const error = new mod.ApiError(-2, 'Validation failed', { newPassword: ['  ', 'real message'] })
    expect(mod.extractFieldError(error, 'newPassword')).toBe('real message')
  })

  test('answers undefined for another field and for a failure with no field errors', async () => {
    const mod = await import(`${composablePath}`)
    // A refused reset token is a ValidationAppException with no field key at all.
    expect(mod.extractFieldError(new mod.ApiError(-2, 'This reset link is invalid or has expired'), 'newPassword'))
      .toBeUndefined()
    expect(mod.extractFieldError(new mod.ApiError(-2, 'Validation failed', { token: ['required'] }), 'newPassword'))
      .toBeUndefined()
    expect(mod.extractFieldError('boom', 'newPassword')).toBeUndefined()
    expect(mod.extractFieldError(null, 'newPassword')).toBeUndefined()
  })
})

describe('M22: useApi client wrapper retries once through /api/auth/refresh on 401', () => {
  const g = globalThis as Record<string, unknown>

  beforeEach(() => {
    g.__JEST_IS_SERVER__ = false
    g.useRuntimeConfig = () => ({
      public: { apiBaseUrl: 'http://localhost:3100' },
      apiInternalUrl: 'http://localhost:3100',
    })
    g.useI18n = () => ({ locale: ref('en') })
  })

  afterEach(() => {
    g.__JEST_IS_SERVER__ = false
    g.useAuth = undefined
    delete g.useRequestEvent
  })

  function make401FetchMock(successBody: unknown = { ret: 0, data: 'ok' }) {
    return jest.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { status: 401 }))
      .mockResolvedValueOnce(successBody)
  }

  test('calls refresh once then retries the original request on 401', async () => {
    const fetchMock = make401FetchMock()
    const refreshMock = jest.fn(() => Promise.resolve(true))
    g.$fetch = fetchMock
    g.useAuth = () => ({ refresh: refreshMock })

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    const result = await $api.get('/projects')

    expect(result).toBe('ok')
    expect(refreshMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0][0]).toBe(fetchMock.mock.calls[1][0])
  })

  test('the retried request never leaks the __retried flag onto the wire', async () => {
    const fetchMock = make401FetchMock()
    g.$fetch = fetchMock
    g.useAuth = () => ({ refresh: jest.fn(() => Promise.resolve(true)) })

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await $api.get('/projects')

    const [, retryOpts] = fetchMock.mock.calls[1] as [string, Record<string, unknown>]
    expect('__retried' in retryOpts).toBe(false)
  })

  test('does not retry when refresh fails — the original 401 surfaces', async () => {
    const fetchMock = make401FetchMock()
    g.$fetch = fetchMock
    g.useAuth = () => ({ refresh: jest.fn(() => Promise.resolve(false)) })

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await expect($api.get('/projects')).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test('does not retry on non-401 failures', async () => {
    const fetchMock = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }))
    g.$fetch = fetchMock
    const refreshMock = jest.fn(() => Promise.resolve(true))
    g.useAuth = () => ({ refresh: refreshMock })

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await expect($api.get('/projects')).rejects.toThrow()
    expect(refreshMock).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test('does not retry on the server (SSR errors surface immediately)', async () => {
    const requestFetchMock = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error('Unauthorized'), { status: 401 }))
    const refreshMock = jest.fn(() => Promise.resolve(true))
    g.__JEST_IS_SERVER__ = true
    g.useRequestFetch = () => requestFetchMock
    g.useRequestEvent = () => ({ context: {} })
    g.$fetch = makeFetchMock()
    g.useAuth = () => ({ refresh: refreshMock })

    const mod = await import(`${composablePath}`)
    const { $api } = mod.useApi()

    await expect($api.get('/projects')).rejects.toThrow()
    expect(refreshMock).not.toHaveBeenCalled()
    expect(requestFetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('M22: retry wiring source assertions', () => {
  test('useApi.ts wires the refresh retry inside request()', () => {
    const source = readFileSync(composablePath, 'utf-8')
    expect(source).toContain('shouldRetryAfter401')
    expect(source).toMatch(/__retried/)
  })

  test('the refresh call is made through useAuth (shared state, no duplicate refresh logic)', () => {
    const source = readFileSync(composablePath, 'utf-8')
    expect(source).toMatch(/useAuth\(\)/)
  })
})

/**
 * B1: `useI18n()` refuses to run outside a component setup, which is where a route middleware calls
 * `useApi()` (`middleware/project.global.ts`). The locale therefore resolves in two steps — the
 * component's composer when there is one, the Nuxt app's `$i18n` composer otherwise — and a request
 * issued before the i18n plugin has run names no locale at all.
 */
describe('B1: the API locale resolves with and without a component instance', () => {
  const g = globalThis as Record<string, unknown>

  beforeEach(() => {
    g.__JEST_IS_SERVER__ = false
    g.useRuntimeConfig = () => ({ public: { apiBaseUrl: '/api' }, apiInternalUrl: 'http://localhost:3100' })
  })

  afterEach(() => {
    g.__JEST_IS_SERVER__ = false
    delete g.useNuxtApp
    delete g.useRuntimeConfig
    delete g.$fetch
    delete g.useI18n
  })

  test('outside a component setup it reads the Nuxt app composer, so the real useI18n is never called', async () => {
    // The real vue-i18n composable, which throws SyntaxError when there is no instance to reach.
    g.useI18n = realUseI18n
    g.useNuxtApp = () => ({ $i18n: { locale: ref('zh') } })

    const mod = await import(`${composablePath}`)

    expect(mod.resolveApiLocale()?.value).toBe('zh')
  })

  test('inside a component setup it keeps the reactive composer useI18n() returns', async () => {
    const locale = ref('zh')
    g.useI18n = () => ({ locale })
    // A different locale on the app composer proves which one won.
    g.useNuxtApp = () => ({ $i18n: { locale: ref('en') } })

    const mod = await import(`${composablePath}`)
    let resolved: { value: string } | undefined
    const host = mountSetup(() => { resolved = mod.resolveApiLocale() })

    expect(resolved?.value).toBe('zh')
    // A real ref, not a snapshot: switching the language mid-session changes the header.
    locale.value = 'en'
    expect(resolved?.value).toBe('en')
    host.unmount()
  })

  test('before the i18n plugin has run it resolves no locale, and the request names none', async () => {
    // The first navigation runs inside the pages router plugin, before `$i18n` exists; guessing a
    // language would override the browser's own Accept-Language, which survives without a header.
    g.useI18n = realUseI18n
    g.useNuxtApp = () => ({})

    const mod = await import(`${composablePath}`)
    expect(mod.resolveApiLocale()).toBeUndefined()

    const fetchMock = makeFetchMock()
    g.$fetch = fetchMock
    await mod.useApi().$api.get('/projects')
    const [, options] = fetchMock.mock.calls[0]
    expect((options?.headers ?? {}) as Record<string, string>).toEqual({})
  })
})

/**
 * US-001 AC-14: three approval-gated writes now read the `ApprovalRequestSummary` a 202 carries, so the
 * request/response path must stay status-agnostic — another route answers 202 with `{ queued: true }` and
 * nothing else in the shape of an approval request. This pins the adapter's part of that contract.
 */
describe('US-001 AC-14: a 202 is delivered whatever its body is', () => {
  const g = globalThis as Record<string, unknown>

  /**
   * ofetch's contract in one function: a 2xx response resolves with its parsed body, a non-2xx throws an
   * error carrying `status` and `data`. The `Response` is real, so the status under test is the wire one.
   */
  function fetchAnswering(status: number, body: unknown) {
    return jest.fn(async () => {
      const response = new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })
      if (!response.ok) {
        throw Object.assign(new Error(response.statusText), { status: response.status, data: body })
      }
      return body
    })
  }

  /** The queue acknowledgement the knowledge reindex route answers with (HTTP 202). */
  const QUEUED = { queued: true }

  /** The other 202 body: what the approval filter serializes for a gated write. */
  const APPROVAL_SUMMARY = {
    id: 'approval-ticket.create',
    permissionKey: 'ticket.create',
    projectId: 'p1',
    actorType: 'USER',
    actorId: 'u1',
    onBehalfOfType: null,
    onBehalfOfId: null,
    origin: 'rest',
    redeem: false,
    requiredMode: 'human',
    status: 'pending',
    satisfiedBy: null,
    approverType: null,
    approverId: null,
    expiresAt: '2026-11-25T00:10:00.000Z',
    decidedAt: null,
    settledAt: null,
    createdAt: '2026-11-25T00:00:00.000Z',
  }

  beforeEach(() => {
    g.__JEST_IS_SERVER__ = false
    g.useRuntimeConfig = () => ({ public: { apiBaseUrl: '/api' }, apiInternalUrl: 'http://localhost:3100' })
    g.useNuxtApp = () => ({ $i18n: { locale: ref('en') } })
  })

  afterEach(() => {
    g.__JEST_IS_SERVER__ = false
    delete g.$fetch
    delete g.useNuxtApp
    delete g.useRuntimeConfig
  })

  test('AC-14: a queued-reindex 202 still delivers { queued: true } to its caller', async () => {
    g.$fetch = fetchAnswering(202, { ret: 0, data: QUEUED })
    const mod = await import(`${composablePath}`)

    await expect(mod.useApi().$api.post('/projects/web/knowledge/repos/r1/reindex')).resolves.toEqual({ queued: true })
  })

  test('AC-14 (control): the same 202 carrying an approval summary arrives as that summary, unwrapped', async () => {
    g.$fetch = fetchAnswering(202, { ret: 0, data: APPROVAL_SUMMARY })
    const mod = await import(`${composablePath}`)

    await expect(mod.useApi().$api.post('/projects/web/tickets', { title: 'Proof ticket' })).resolves.toEqual(APPROVAL_SUMMARY)
  })
})

/**
 * US-003 branch fix B2: the classifier that decides "unavailable" reads the errors this adapter actually
 * throws. An enveloped failure is an `ApiError` whose `code` is the API's `ret` (a refused permission is
 * `40003`, answered with HTTP 403), so the HTTP status has to travel with it — a 403 and a 404 must reach
 * the same presentation, and neither may be told apart from a retryable 503.
 */
describe('US-003 B2: a failed request keeps both the envelope code and the HTTP status', () => {
  const g = globalThis as Record<string, unknown>

  /** ofetch's contract: a non-2xx throws an error carrying `status` and the parsed body under `data`. */
  function fetchAnswering(status: number, body: unknown) {
    return jest.fn(async () => {
      const response = new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
      if (!response.ok) throw Object.assign(new Error(response.statusText), { status: response.status, data: body })
      return body
    })
  }

  beforeEach(() => {
    g.__JEST_IS_SERVER__ = false
    g.useRuntimeConfig = () => ({ public: { apiBaseUrl: '/api' }, apiInternalUrl: 'http://localhost:3100' })
    g.useNuxtApp = () => ({ $i18n: { locale: ref('en') } })
  })

  afterEach(() => {
    g.__JEST_IS_SERVER__ = false
    delete g.$fetch
    delete g.useNuxtApp
    delete g.useRuntimeConfig
  })

  test('an enveloped 403 (ret 40003) is an unavailable ApiError carrying status 403', async () => {
    g.$fetch = fetchAnswering(403, { ret: 40003, message: 'permissions' })
    const mod = await import(`${composablePath}`)

    const error = await mod.useApi().$api.get('/projects/web/threads/th1').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(mod.ApiError)
    expect(error).toMatchObject({ code: 40003, status: 403 })
    expect(mod.isUnavailableError(error)).toBe(true)
  })

  test('an enveloped 404 (ret 404) is an unavailable ApiError carrying status 404', async () => {
    g.$fetch = fetchAnswering(404, { ret: 404, message: 'threads.notFound' })
    const mod = await import(`${composablePath}`)

    const error = await mod.useApi().$api.get('/projects/web/threads/th1').catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 404, status: 404 })
    expect(mod.isUnavailableError(error)).toBe(true)
  })

  test('an enveloped 503 stays retryable, not unavailable', async () => {
    g.$fetch = fetchAnswering(503, { ret: 50000, message: 'downstream down' })
    const mod = await import(`${composablePath}`)

    const error = await mod.useApi().$api.get('/projects/web/threads/th1').catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 50000, status: 503 })
    expect(mod.isUnavailableError(error)).toBe(false)
  })
})

describe('US-003 B2: isUnavailableError recognizes every shape a caller receives', () => {
  test('forbidden and missing envelope codes count, whatever their HTTP status', async () => {
    const mod = await import(`${composablePath}`)
    expect(mod.isUnavailableError(new mod.ApiError(40003, 'permissions'))).toBe(true)
    expect(mod.isUnavailableError(new mod.ApiError(404, 'threads.notFound'))).toBe(true)
    expect(mod.isUnavailableError(new mod.ApiError(40004, 'projects'))).toBe(true)
  })

  test('a raw fetch failure is read from status, statusCode or response.status', async () => {
    const mod = await import(`${composablePath}`)
    expect(mod.isUnavailableError({ status: 403 })).toBe(true)
    expect(mod.isUnavailableError({ statusCode: 404 })).toBe(true)
    expect(mod.isUnavailableError({ response: { status: 403 } })).toBe(true)
  })

  test('anything else is not unavailable', async () => {
    const mod = await import(`${composablePath}`)
    expect(mod.isUnavailableError(new mod.ApiError(503, 'threads.unavailable'))).toBe(false)
    expect(mod.isUnavailableError({ status: 503 })).toBe(false)
    expect(mod.isUnavailableError({ status: '403' })).toBe(false)
    expect(mod.isUnavailableError(new Error('boom'))).toBe(false)
    expect(mod.isUnavailableError(null)).toBe(false)
    expect(mod.isUnavailableError('403')).toBe(false)
  })
})
/**
 * thread-images US-013 AC-5 / AC-13: `postRaw` carries a blob with its own content type, and `post`
 * keeps the JSON object-body contract it has always had.
 *
 * Both go through the same `request()` helper, which is what keeps SSR cookie forwarding, the locale
 * headers and the client 401 retry identical to every other call — the two assertions below are the
 * wire contract of that sharing.
 */
describe('US-013 AC-5, AC-13: $api.postRaw sends raw bytes and $api.post keeps its JSON body', () => {
  const g = globalThis as Record<string, unknown>

  beforeEach(() => {
    g.__JEST_IS_SERVER__ = false
    g.useRuntimeConfig = () => ({
      public: { apiBaseUrl: 'http://localhost:3100' },
      apiInternalUrl: 'http://localhost:3100',
    })
    // The locale comes from the Nuxt app composer (see resolveApiLocale): no component here.
    g.useNuxtApp = () => ({ $i18n: { locale: ref('en') } })
  })

  afterEach(() => {
    g.__JEST_IS_SERVER__ = false
    delete g.$fetch
    delete g.useNuxtApp
    delete g.useRuntimeConfig
  })

  test('AC-5: postRaw POSTs the blob to the API base URL plus the path, with that Content-Type', async () => {
    const stored = { id: 'img_1', mime: 'image/png', sizeBytes: 4, width: 1, height: 1 }
    const fetchMock = jest.fn(async () => ({ ret: 0, data: stored }))
    g.$fetch = fetchMock

    const mod = await import(`${composablePath}`)
    const blob = new Blob([new Uint8Array(4)], { type: 'image/png' })

    await expect(mod.useApi().$api.postRaw('/x', blob, 'image/png')).resolves.toEqual(stored)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, calledOpts] = fetchMock.mock.calls[0] as [string, Record<string, unknown>]
    expect(url).toBe('http://localhost:3100/x')
    expect(calledOpts.method).toBe('POST')
    expect(calledOpts.body).toBe(blob)
    const headers = (calledOpts.headers ?? {}) as Record<string, string>
    expect(headers['Content-Type']).toBe('image/png')
    // Sharing request() means the locale headers are still there.
    expect(headers['Accept-Language']).toBe('en')
  })

  test('AC-13: post still forwards its object body, unchanged and without a raw content type', async () => {
    const fetchMock = jest.fn(async () => ({ ret: 0, data: { ok: true } }))
    g.$fetch = fetchMock

    const mod = await import(`${composablePath}`)
    const body = { text: 'hi' }

    await expect(mod.useApi().$api.post('/x', body)).resolves.toEqual({ ok: true })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, calledOpts] = fetchMock.mock.calls[0] as [string, Record<string, unknown>]
    expect(url).toBe('http://localhost:3100/x')
    expect(calledOpts.method).toBe('POST')
    expect(calledOpts.body).toBe(body)
    expect((calledOpts.headers as Record<string, string>)['Content-Type']).toBeUndefined()
  })
})
