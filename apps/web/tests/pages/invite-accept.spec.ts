/**
 * US-007 — public invite accept page (`pages/invite/[token].vue`).
 *
 * Mounts the real page with the mount-sfc harness: Nuxt auto-imports (useRoute,
 * useApi, useAuth, navigateTo, useI18n, useAppToast) are supplied as globals and
 * every assertion reads the rendered tree or the recorded calls.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals'
import { existsSync } from 'fs'
import { ref, nextTick } from 'vue'
import * as apiErrors from '../../composables/useApi'
import { mountSfc, webFile, type Mounted, type FakeNode } from '../helpers/mount-sfc'
import { uiStubs, enI18n, enLocale } from '../helpers/fleet-harness'

const pagePath = webFile('pages', 'invite', '[token].vue')

/** Resolve an i18n key against the real en.json tree, asserting the key exists. */
function copyOf(key: string): string {
  const value = key
    .split('.')
    .reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), enLocale)
  expect(typeof value).toBe('string')
  return value as string
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    await nextTick()
  }
}

function node(app: Mounted, id: string): FakeNode {
  const found = app.one(`[data-testid="${id}"]`)
  expect(found).toBeDefined()
  return found as FakeNode
}

function field(app: Mounted, name: string): FakeNode {
  const result = [...app.find('input'), ...app.find('select'), ...app.find('[data-stub="input"]')]
    .find((n) => n.props.name === name || n.props.id === name || n.props['data-testid'] === name)
  expect(result).toBeDefined()
  return result as FakeNode
}

function fill(target: FakeNode, value: string): void {
  const update = target.props['onUpdate:modelValue']
  expect(update).toBeInstanceOf(Function)
  ;(update as (v: string) => void)(value)
}

function submit(app: Mounted): void {
  const form = node(app, 'invite-accept-form')
  const fn = form.props.onSubmit
  expect(fn).toBeInstanceOf(Function)
  ;(fn as (e: { target: Record<string, unknown>, preventDefault: () => void }) => unknown)({
    target: {}, preventDefault: () => undefined,
  })
}

interface PageOverrides {
  token?: string
  isAuthenticated?: boolean
  get?: jest.Mock
  acceptInvite?: jest.Mock
}

function mountPage(over: PageOverrides = {}) {
  const get = over.get ?? jest.fn(async () => ({
    projectName: 'Acme Project',
    projectSlug: 'my-project',
    email: 'a@x.io',
    roleKey: 'triager',
    roleName: 'Triager',
  }))
  const acceptInvite = over.acceptInvite ?? jest.fn(async () => ({ project: { slug: 'my-project' } }))
  const navigateTo = jest.fn(() => undefined)
  const auth = { isAuthenticated: ref(over.isAuthenticated ?? false), acceptInvite }
  const toast = { error: jest.fn(), success: jest.fn() }
  const app = mountSfc(pagePath, {
    components: uiStubs,
    alias: { '~/composables/useApi': apiErrors },
    globals: {
      useRoute: () => ({ params: { token: over.token ?? 'tok123' } }),
      useApi: () => ({ $api: { get } }),
      useAuth: () => auth,
      navigateTo,
      useI18n: () => enI18n(),
      useAppToast: () => toast,
      definePageMeta: () => undefined,
      useHead: () => undefined,
    },
  })
  return { app, get, auth, navigateTo, toast }
}

describe('/invite/[token] (US-007)', () => {
  beforeEach(() => {
    // RED guard: the page must exist before behaviour can be exercised.
    expect(existsSync(pagePath)).toBe(true)
  })

  test('AC8: loads and GETs /invites/<token>, displaying the preview projectName', async () => {
    expect(existsSync(pagePath)).toBe(true)
    const p = mountPage()
    await settle()

    expect(p.get).toHaveBeenCalledTimes(1)
    expect(p.get.mock.calls[0]?.[0]).toBe('/invites/tok123')
    expect(p.app.text()).toContain('Acme Project')
    p.app.unmount()
  })

  test('US-008 AC-1: encodes a route token as one API path segment', async () => {
    const p = mountPage({ token: '../projects/demo/labels?' })
    await settle()

    expect(p.get).toHaveBeenCalledWith('/invites/..%2Fprojects%2Fdemo%2Flabels%3F')
    p.app.unmount()
  })

  test('AC8 boundary: the token used is taken from the route param', async () => {
    const p = mountPage({ token: 'tokXYZ' })
    await settle()

    expect(p.get.mock.calls[0]?.[0]).toBe('/invites/tokXYZ')
    p.app.unmount()
  })

  test('Permissions P1 US-014: the preview roleName is shown, not the legacy role enum', async () => {
    const p = mountPage()
    await settle()

    expect(node(p.app, 'invite-role-name')).toBeDefined()
    expect(p.app.text()).toContain('Triager')
    p.app.unmount()
  })

  test('Permissions P1 US-014 boundary: an invite with no role shows no role line', async () => {
    const get = jest.fn(async () => ({
      projectName: 'Acme Project',
      projectSlug: 'my-project',
      email: 'a@x.io',
      roleKey: null,
      roleName: null,
    }))
    const p = mountPage({ get })
    await settle()

    expect(p.app.one('[data-testid="invite-role-name"]')).toBeUndefined()
    p.app.unmount()
  })

  test('Permissions P1 US-011 AC-9: a preview with roleName and no role property renders the role name', async () => {
    // The legacy `role` enum is gone from the preview; `roleName` is the only role copy the page has.
    const get = jest.fn(async () => ({
      projectName: 'Acme Project',
      projectSlug: 'my-project',
      email: 'a@x.io',
      roleKey: 'developer',
      roleName: 'Developer',
    }))
    const p = mountPage({ get })
    await settle()

    const roleLine = node(p.app, 'invite-role-name')
    expect(p.app.textOf(roleLine)).toBe(copyOf('invite.role').replace('{roleName}', 'Developer'))
    p.app.unmount()
  })

  test('AC9: a 404 preview shows invite.invalid and hides the accept form', async () => {
    const get = jest.fn(async () => { throw { status: 404 } })
    const p = mountPage({ get })
    await settle()

    expect(p.app.text()).toContain(copyOf('invite.invalid'))
    expect(p.app.one('[data-testid="invite-accept-form"]')).toBeUndefined()
    p.app.unmount()
  })

  test.each([404, 410])('normalized API error %i hides submission and shows the invalid link notice', async (code) => {
    const p = mountPage({ get: jest.fn(async () => { throw new apiErrors.ApiError(code, 'Unavailable invite') }) })
    await settle()
    expect(p.app.one('[data-testid="invite-invalid"]')).toBeDefined()
    expect(p.app.one('[data-testid="invite-accept-form"]')).toBeUndefined()
    p.app.unmount()
  })

  test('a failed preview stays blocked until a successful retry', async () => {
    const get = jest.fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new apiErrors.ApiError(503, 'Unavailable'))
      .mockResolvedValueOnce({ projectName: 'Recovered project', projectSlug: 'recovered', email: 'a@x.io' })
    const p = mountPage({ get })
    await settle()
    expect(p.app.one('[data-testid="invite-accept-form"]')).toBeUndefined()
    const retry = node(p.app, 'invite-retry')
    ;(retry.props.onClick as () => void)()
    await settle()
    expect(p.app.one('[data-testid="invite-load-error"]')).toBeUndefined()
    expect(p.app.text()).toContain('Recovered project')
    expect(p.app.one('[data-testid="invite-accept-form"]')).toBeDefined()
    p.app.unmount()
  })

  test('a pending preview never offers account creation', async () => {
    let resolve!: (v: unknown) => void
    const p = mountPage({ get: jest.fn(() => new Promise(r => { resolve = r })) })
    await nextTick()
    expect(p.app.one('[data-testid="invite-accept-form"]')).toBeUndefined()
    resolve({ projectName: 'Loaded', projectSlug: 'loaded', email: 'a@x.io' })
    await settle()
    expect(p.app.one('[data-testid="invite-accept-form"]')).toBeDefined()
    p.app.unmount()
  })

  test('AC9 boundary: a valid preview does not show the invalid notice', async () => {
    const p = mountPage()
    await settle()

    expect(p.app.text()).not.toContain(copyOf('invite.invalid'))
    p.app.unmount()
  })

  test('AC10: an authenticated visitor sees invite-signed-in instead of the accept form', async () => {
    const p = mountPage({ isAuthenticated: true })
    await settle()

    expect(node(p.app, 'invite-signed-in')).toBeDefined()
    expect(p.app.one('[data-testid="invite-accept-form"]')).toBeUndefined()
    p.app.unmount()
  })

  test('AC10 boundary: an unauthenticated visitor sees the accept form, not invite-signed-in', async () => {
    const p = mountPage({ isAuthenticated: false })
    await settle()

    expect(node(p.app, 'invite-accept-form')).toBeDefined()
    expect(p.app.one('[data-testid="invite-signed-in"]')).toBeUndefined()
    p.app.unmount()
  })

  test('AC11: submitting the accept form passes the token, credentials and project destination to acceptInvite', async () => {
    const p = mountPage()
    await settle()

    fill(field(p.app, 'name'), 'Jane Doe')
    fill(field(p.app, 'password'), 'Secret123!')
    await nextTick()
    submit(p.app)
    await settle()

    expect(p.auth.acceptInvite).toHaveBeenCalledTimes(1)
    expect(p.auth.acceptInvite).toHaveBeenCalledWith('tok123', { name: 'Jane Doe', password: 'Secret123!' }, '/my-project')
    p.app.unmount()
  })

  test('AC11 boundary: the route token is forwarded to acceptInvite', async () => {
    const p = mountPage({ token: 'tokXYZ' })
    await settle()

    fill(field(p.app, 'name'), 'Jane Doe')
    fill(field(p.app, 'password'), 'Secret123!')
    await nextTick()
    submit(p.app)
    await settle()

    expect(p.auth.acceptInvite).toHaveBeenCalledWith('tokXYZ', { name: 'Jane Doe', password: 'Secret123!' }, '/my-project')
    p.app.unmount()
  })

  test('AC12: after acceptInvite resolves the page navigates to /<projectSlug>', async () => {
    const p = mountPage()
    await settle()

    fill(field(p.app, 'name'), 'Jane Doe')
    fill(field(p.app, 'password'), 'Secret123!')
    await nextTick()
    submit(p.app)
    await settle()

    expect(p.navigateTo).toHaveBeenCalledTimes(1)
    expect(p.navigateTo).toHaveBeenCalledWith('/my-project')
    p.app.unmount()
  })

  test('AC12 boundary: a rejected acceptInvite does not navigate', async () => {
    const acceptInvite = jest.fn(async () => { throw { status: 500 } })
    const p = mountPage({ acceptInvite })
    await settle()

    fill(field(p.app, 'name'), 'Jane Doe')
    fill(field(p.app, 'password'), 'Secret123!')
    await nextTick()
    submit(p.app)
    await settle()

    expect(p.navigateTo).not.toHaveBeenCalled()
    p.app.unmount()
  })

  test.each([
    ['normalized API error', new apiErrors.ApiError(409, 'Account exists')],
    ['HTTP error', { status: 409 }],
  ])('AC14: a %s 409 accept rejection shows invite.accountExists and does not navigate', async (_shape, error) => {
    const acceptInvite = jest.fn(async () => { throw error })
    const p = mountPage({ acceptInvite })
    await settle()

    fill(field(p.app, 'name'), 'Jane Doe')
    fill(field(p.app, 'password'), 'Secret123!')
    await nextTick()
    submit(p.app)
    await settle()

    expect(p.app.text()).toContain(copyOf('invite.accountExists'))
    expect(p.navigateTo).not.toHaveBeenCalled()
    p.app.unmount()
  })

  test.each([404, 410])('an invitation that becomes unavailable during acceptance (%i) hides the form', async (status) => {
    const p = mountPage({ acceptInvite: jest.fn(async () => { throw { status } }) })
    await settle()
    fill(field(p.app, 'name'), 'Jane Doe')
    fill(field(p.app, 'password'), 'Secret123!')
    await nextTick()
    submit(p.app)
    await settle()
    expect(p.app.one('[data-testid="invite-invalid"]')).toBeDefined()
    expect(p.app.one('[data-testid="invite-accept-form"]')).toBeUndefined()
    expect(p.navigateTo).not.toHaveBeenCalled()
    p.app.unmount()
  })

  test('AC14 boundary: a non-409 rejection does not show invite.accountExists', async () => {
    const acceptInvite = jest.fn(async () => { throw { status: 400 } })
    const p = mountPage({ acceptInvite })
    await settle()

    fill(field(p.app, 'name'), 'Jane Doe')
    fill(field(p.app, 'password'), 'Secret123!')
    await nextTick()
    submit(p.app)
    await settle()

    expect(p.app.text()).not.toContain(copyOf('invite.accountExists'))
    p.app.unmount()
  })
})

/**
 * US-007 (finding 37-01): the invitation form's vee-validate errors are rendered. The schema's
 * messages already resolve through the page's i18n, so an assertion reads the same localized copy a
 * visitor would see — `copyOf` fails if the key has no entry in en.json.
 */
describe('/invite/[token] validation (US-007)', () => {
  /** The message element an input points at through aria-describedby. */
  function describedError(app: Mounted, id: string): FakeNode | undefined {
    const describedBy = field(app, id).props['aria-describedby']
    expect(typeof describedBy).toBe('string')
    return app.one(`[id="${String(describedBy)}"]`)
  }

  async function submitEmpty(): Promise<ReturnType<typeof mountPage>> {
    const p = mountPage()
    await settle()
    submit(p.app)
    await settle()
    return p
  }

  test('AC-9: an empty submit sends no accept request and shows both field errors', async () => {
    const p = await submitEmpty()

    expect(p.auth.acceptInvite).not.toHaveBeenCalled()
    expect(p.app.text()).toContain(copyOf('invite.validation.nameRequired'))
    expect(p.app.text()).toContain(copyOf('invite.validation.passwordMin'))
    p.app.unmount()
  })

  test('AC-10: each invalid input is aria-invalid and points at the element holding its error', async () => {
    const p = await submitEmpty()

    for (const [id, key] of [['name', 'invite.validation.nameRequired'], ['password', 'invite.validation.passwordMin']] as const) {
      expect(field(p.app, id).props['aria-invalid']).toBe('true')
      const error = describedError(p.app, id)
      expect(error).toBeDefined()
      expect(p.app.textOf(error as FakeNode)).toBe(copyOf(key))
    }
    p.app.unmount()
  })

  test('AC-11: filling only the name clears its error, leaves the password error and sends nothing', async () => {
    const p = await submitEmpty()

    fill(field(p.app, 'name'), 'Jane Doe')
    await nextTick()
    submit(p.app)
    await settle()

    expect(p.auth.acceptInvite).not.toHaveBeenCalled()
    expect(p.app.text()).toContain(copyOf('invite.validation.passwordMin'))
    expect(p.app.text()).not.toContain(copyOf('invite.validation.nameRequired'))
    expect(field(p.app, 'name').props['aria-invalid']).toBeUndefined()
    expect(field(p.app, 'password').props['aria-invalid']).toBe('true')
    p.app.unmount()
  })

  test('AC-12: a valid name and password shows no errors and sends the accept request', async () => {
    const p = mountPage()
    await settle()

    fill(field(p.app, 'name'), 'Jane Doe')
    fill(field(p.app, 'password'), 'Secret123!')
    await nextTick()
    submit(p.app)
    await settle()

    expect(p.auth.acceptInvite).toHaveBeenCalledTimes(1)
    expect(p.auth.acceptInvite).toHaveBeenCalledWith('tok123', { name: 'Jane Doe', password: 'Secret123!' }, '/my-project')
    expect(p.app.text()).not.toContain(copyOf('invite.validation.nameRequired'))
    expect(p.app.text()).not.toContain(copyOf('invite.validation.passwordMin'))
    expect(field(p.app, 'name').props['aria-invalid']).toBeUndefined()
    expect(field(p.app, 'password').props['aria-invalid']).toBeUndefined()
    p.app.unmount()
  })
})
