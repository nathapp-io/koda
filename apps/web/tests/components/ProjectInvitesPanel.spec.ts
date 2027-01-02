/**
 * US-007 — Project invites panel (create / resend / cancel).
 *
 * Permissions P1 US-014 moved the panel onto project role keys and four independent gates; the
 * gate matrix itself is pinned by `project-invites-role-keys.spec.ts` (which answers
 * `/me/permissions`). This spec keeps the create/resend/cancel behaviour mounted with every gate
 * open, so a regression in the writes is still caught here.
 *
 * Behavioural mount tests: the real .vue file is compiled and rendered by the
 * mount-sfc harness, the Nuxt auto-import `useProjectInvites` is aliased to a
 * recording double, and every assertion reads the rendered tree or the emitted
 * events — never the source text.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals'
import { existsSync } from 'fs'
import { h, ref, nextTick } from 'vue'
import { mountSfc, webFile, type Mounted, type FakeNode } from '../helpers/mount-sfc'
import { uiStubs, enI18n, enLocale, settingsPageCardsStub } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import { formatDate } from '../../lib/format-date-time'

const ORIGIN = 'http://localhost:3101'
const panelPath = webFile('components', 'ProjectInvitesPanel.vue')
const settingsPath = webFile('pages', '[project]', 'settings.vue')

/** Every gate US-014 introduced, open: this spec is about the writes. */
const ALL_INVITE_KEYS = ['invite.read', 'invite.create', 'invite.resend', 'invite.cancel'] as const

const confirm = jest.fn(async () => false)

const PROJECT_ROLES = [
  { id: 'r1', key: 'project-admin', name: 'Project Admin', description: '', system: true },
  { id: 'r2', key: 'developer', name: 'Developer', description: '', system: true },
  { id: 'r3', key: 'triager', name: 'Triager', description: '', system: false },
]

/** A window the compiled component can read for `window.location.origin` / `window.confirm`. */
function setWindow(confirmFn: (message?: string) => boolean = () => true): void {
  (globalThis as Record<string, unknown>).window = {
    location: { origin: ORIGIN },
    confirm: confirmFn,
  }
}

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

/** The first field whose name, id or data-testid matches. */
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

function fire(target: FakeNode, event: string): void {
  const fn = target.props[event]
  expect(fn).toBeInstanceOf(Function)
  ;(fn as (e: { target: Record<string, unknown>, preventDefault: () => void }) => unknown)({
    target: {}, preventDefault: () => undefined,
  })
}

function linkText(app: Mounted): string {
  const link = node(app, 'invite-link')
  return String(link.props.value ?? app.textOf(link))
}

function mountPanel(overrides: Record<string, unknown> = {}) {
  const invites = ref([{
    id: 'i1',
    email: 'pending@x.io',
    role: null,
    roleKey: 'developer',
    roleName: 'Developer',
    status: 'PENDING',
    inviterName: null,
    expiresAt: '2026-12-01T00:00:00Z',
    createdAt: '2026-11-01T00:00:00Z',
  }])
  const api = {
    invites,
    load: jest.fn(async () => undefined),
    create: jest.fn(async () => ({ outcome: 'INVITED', invitePath: '/invite/tok123', emailed: true })),
    resend: jest.fn(async () => ({ invitePath: '/invite/tok456', emailed: false })),
    cancel: jest.fn(async () => undefined),
    ...overrides,
  }
  const toast = { error: jest.fn(), success: jest.fn() }
  const app = mountSfc(panelPath, {
    props: { slug: 'my-project' },
    components: uiStubs,
    alias: { '~/composables/useProjectInvites': { useProjectInvites: () => api } },
    globals: {
      useI18n: () => enI18n(),
      useAppToast: () => toast,
      useProjectPermissions: () => projectPermissionsStub(ALL_INVITE_KEYS),
      useConfirm: () => ({ confirm }),
      useProjectRoles: () => ({
        roles: ref(PROJECT_ROLES),
        pending: ref(false),
        error: ref<unknown>(null),
        load: jest.fn(async () => PROJECT_ROLES),
      }),
    },
  })
  return { app, api, toast }
}

/** Submit the create form with the given email and role key. */
async function submitCreate(p: ReturnType<typeof mountPanel>, email: string, roleKey = 'developer'): Promise<void> {
  fill(field(p.app, 'email'), email)
  fill(field(p.app, 'role'), roleKey)
  await nextTick()
  fire(node(p.app, 'invite-create-form'), 'onSubmit')
  await settle()
}

describe('ProjectInvitesPanel (US-007)', () => {
  test('US-001 AC-4/5: visible invite label remains associated after filling email', async () => {
    const p = mountPanel()
    await settle()
    const input = field(p.app, 'invite-email')
    const label = p.app.find('label').find(item => item.props.for === 'invite-email')
    expect(label).toBeDefined()
    expect(p.app.textOf(label as FakeNode)).toBe(copyOf('projects.invites.emailLabel'))
    fill(input, 'someone@example.com')
    await nextTick()
    const currentInput = p.app.one('[id="invite-email"]')
    const currentLabel = p.app.find('label').find(item => item.props.for === 'invite-email')
    expect(currentInput).toBeDefined()
    expect(currentLabel).toBeDefined()
    expect(currentLabel?.props.for).toBe(currentInput?.props.id)
    expect(p.app.textOf(currentLabel as FakeNode)).toBe(copyOf('projects.invites.emailLabel'))
    p.app.unmount()
  })

  beforeEach(() => {
    setWindow()
    // RED guard: the component must exist before behaviour can be exercised.
    expect(existsSync(panelPath)).toBe(true)
  })

  test('AC1: submitting email new@x.io and the developer role calls create("new@x.io", "developer")', async () => {
    expect(existsSync(panelPath)).toBe(true)
    const p = mountPanel()
    await settle()

    await submitCreate(p, 'new@x.io', 'developer')

    expect(p.api.create).toHaveBeenCalledTimes(1)
    expect(p.api.create).toHaveBeenCalledWith('new@x.io', 'developer')
    p.app.unmount()
  })

  test('AC1 boundary: a rejected create surfaces the API error through the toast', async () => {
    const p = mountPanel({ create: jest.fn(async () => { throw { data: { message: 'Invite failed' } } }) })
    await settle()

    await submitCreate(p, 'new@x.io')

    expect(p.toast.error).toHaveBeenCalledTimes(1)
    expect(p.app.emitted('member-added')).toHaveLength(0)
    p.app.unmount()
  })

  test('AC2: outcome INVITED shows invite-link with origin joined to the returned invitePath', async () => {
    const p = mountPanel()
    await settle()

    await submitCreate(p, 'new@x.io')

    expect(linkText(p.app)).toBe(`${ORIGIN}/invite/tok123`)
    p.app.unmount()
  })

  test('AC2 boundary: no invite-link is shown before an invite is created', async () => {
    const p = mountPanel()
    await settle()

    expect(p.app.one('[data-testid="invite-link"]')).toBeUndefined()
    p.app.unmount()
  })

  test('AC3: emailed false displays the text of projects.invites.notEmailed', async () => {
    const p = mountPanel({
      create: jest.fn(async () => ({ outcome: 'INVITED', invitePath: '/invite/tok123', emailed: false })),
    })
    await settle()

    await submitCreate(p, 'new@x.io')

    expect(p.app.text()).toContain(copyOf('projects.invites.notEmailed'))
    p.app.unmount()
  })

  test('AC3 boundary: emailed true does not display the notEmailed notice', async () => {
    const p = mountPanel({
      create: jest.fn(async () => ({ outcome: 'INVITED', invitePath: '/invite/tok123', emailed: true })),
    })
    await settle()

    await submitCreate(p, 'new@x.io')

    expect(p.app.text()).not.toContain(copyOf('projects.invites.notEmailed'))
    p.app.unmount()
  })

  test('AC4: outcome ADDED emits member-added', async () => {
    const p = mountPanel({ create: jest.fn(async () => ({ outcome: 'ADDED' })) })
    await settle()

    await submitCreate(p, 'new@x.io')

    expect(p.app.emitted('member-added')).toHaveLength(1)
    p.app.unmount()
  })

  test('AC4 boundary: outcome INVITED emits no member-added', async () => {
    const p = mountPanel()
    await settle()

    await submitCreate(p, 'new@x.io')

    expect(p.app.emitted('member-added')).toHaveLength(0)
    p.app.unmount()
  })

  test('AC5: resending invite i1 shows invite-link with the invitePath resend returned', async () => {
    const p = mountPanel()
    await settle()

    fire(node(p.app, 'invite-resend-i1'), 'onClick')
    await settle()

    expect(p.api.resend).toHaveBeenCalledTimes(1)
    expect(p.api.resend).toHaveBeenCalledWith('i1')
    expect(linkText(p.app)).toBe(`${ORIGIN}/invite/tok456`)
    p.app.unmount()
  })

  test('a second resend while one is on its way sends nothing and the control is disabled', async () => {
    const held: Array<(value: unknown) => void> = []
    const p = mountPanel()
    p.api.resend.mockImplementation(() => new Promise((resolve) => { held.push(resolve as (value: unknown) => void) }))
    await settle()

    fire(node(p.app, 'invite-resend-i1'), 'onClick')
    await settle()
    expect(node(p.app, 'invite-resend-i1').props.disabled).toBe(true)
    fire(node(p.app, 'invite-resend-i1'), 'onClick')
    await settle()
    expect(p.api.resend).toHaveBeenCalledTimes(1)

    held[0]?.({ invitePath: '/invite/tok456', emailed: false })
    await settle()
    expect(linkText(p.app)).toBe(`${ORIGIN}/invite/tok456`)
    expect(node(p.app, 'invite-resend-i1').props.disabled).toBe(false)
  })

  test('AC5 boundary: resend is not called before the resend control is used', async () => {
    const p = mountPanel()
    await settle()

    expect(p.api.resend).not.toHaveBeenCalled()
    p.app.unmount()
  })

  test('AC5/6: confirm options name pending@x.io and declining does not cancel', async () => {
    confirm.mockResolvedValue(false)
    confirm.mockClear()
    const p = mountPanel()
    await settle()

    fire(node(p.app, 'invite-cancel-i1'), 'onClick')
    await settle()
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm).toHaveBeenCalledWith({ title: 'Cancel the invite for pending@x.io?', body: 'The invite link stops working.', confirmLabel: 'Cancel invite', destructive: true })
    expect(p.api.cancel).not.toHaveBeenCalled()
    p.app.unmount()
  })

  test('confirmed invite cancellation still calls cancel and reloads the list', async () => {
    confirm.mockResolvedValue(true)
    confirm.mockClear()
    const p = mountPanel()
    await settle()
    fire(node(p.app, 'invite-cancel-i1'), 'onClick')
    await settle()
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(p.api.cancel).toHaveBeenCalledWith('i1')
    expect(p.api.load.mock.calls.length).toBeGreaterThan(1)
    p.app.unmount()
  })

  test('AC4 wiring: settings refreshes its member data when the panel emits member-added', async () => {
    expect(existsSync(settingsPath)).toBe(true)
    const reload = jest.fn(async () => undefined)
    const app = mountSfc(settingsPath, {
      components: {
        ...uiStubs,
        ProjectInvitesPanel: {
          name: 'StubInvitesPanel',
          setup(_props: unknown, { attrs }: { attrs: Record<string, unknown> }) {
            return () => h('div', { 'data-testid': 'invites-child', ...attrs })
          },
        },
      },
      alias: settingsPageCardsStub,
      globals: {
        useRoute: () => ({ params: { project: 'my-project' } }), useRouter: () => ({ replace: async () => undefined }),
        useApi: () => ({ $api: { get: jest.fn(async () => ({})) } }),
        useI18n: () => enI18n(),
        useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
        useProjectPermissions: () => projectPermissionsStub([]),
        useAsyncData: () => ({ data: ref({ slug: 'my-project' }), pending: ref(false), error: ref(null), refresh: reload }),
        definePageMeta: () => undefined,
      },
    })
    await settle()

    fire(node(app, 'invites-child'), 'onMemberAdded')
    await settle()

    expect(reload.mock.calls.length).toBeGreaterThan(0)
    app.unmount()
  })

  test('locale: zh defines every projects.invites key that en defines', async () => {
    const zh = (await import('../../i18n/locales/zh.json')).default as Record<string, unknown>
    const flatten = (tree: unknown): string[] => {
      if (!tree || typeof tree !== 'object') return []
      return Object.entries(tree as Record<string, unknown>).flatMap(([key, value]) =>
        value && typeof value === 'object' ? flatten(value).map((k) => `${key}.${k}`) : [key],
      )
    }
    const nesting = (locale: Record<string, unknown>): unknown =>
      (locale.projects as Record<string, unknown> | undefined)?.invites
    const enInvites = flatten(nesting(enLocale))
    expect(enInvites.length).toBeGreaterThan(0)
    const missing = enInvites.filter((key) => !flatten(nesting(zh)).includes(key))
    expect(missing).toEqual([])
  })
})

/**
 * US-003 — the invite list tells a pending invite from an expired one.
 *
 * `GET /projects/:slug/invites` already answers `PENDING`, `EXPIRED` (worked out on read),
 * `ACCEPTED` and `CANCELLED`. The panel lists the two an admin can still act on — in the API's
 * order — marks the expired one with a chip and an `Expired {date}` line, and reads the list again
 * after a resend, because a resend makes an expired invite pending again.
 */
describe('ProjectInvitesPanel (US-003: pending and expired invites)', () => {
  const SENT_AT = '2026-11-01T00:00:00Z'
  const EXPIRES_AT = '2026-12-01T00:00:00Z'
  const EXPIRED_AT = '2026-11-09T00:00:00Z'

  /** One invite with every field the row renders; `over` sets the status, id and dates. */
  function invite(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: 'i1',
      email: 'pending@x.io',
      role: null,
      roleKey: 'developer',
      roleName: 'Developer',
      status: 'PENDING',
      inviterName: null,
      expiresAt: EXPIRES_AT,
      createdAt: SENT_AT,
      ...over,
    }
  }

  /** The real English copy with `{date}` filled in, exactly as the row renders it. */
  function line(key: string, iso: string): string {
    return copyOf(key).replace('{date}', formatDate(iso, undefined))
  }

  function rowsOf(app: Mounted): FakeNode[] {
    return app.find('[data-testid="invite-row"]')
  }

  beforeEach(() => { setWindow() })

  test('AC-1: a PENDING invite renders one invite-row with the Expires line and its date', async () => {
    const p = mountPanel({ invites: ref([invite()]) })
    await settle()

    expect(rowsOf(p.app)).toHaveLength(1)
    expect(p.app.textOf(node(p.app, 'invite-row-dates')))
      .toBe(`${line('projects.invites.sent', SENT_AT)} · ${line('projects.invites.expires', EXPIRES_AT)}`)
    expect(p.app.one('[data-testid="invite-expired-i1"]')).toBeUndefined()
    p.app.unmount()
  })

  test('AC-2: an EXPIRED invite i2 renders invite-expired-i2 with the text Expired', async () => {
    const p = mountPanel({ invites: ref([invite({ id: 'i2', email: 'old@x.io', status: 'EXPIRED' })]) })
    await settle()

    expect(copyOf('projects.invites.expired')).toBe('Expired')
    expect(p.app.textOf(node(p.app, 'invite-expired-i2'))).toBe('Expired')
    p.app.unmount()
  })

  test('AC-3: the dates line of an EXPIRED invite reads Expired and the date, a PENDING one Expires', async () => {
    const p = mountPanel({
      invites: ref([
        invite({ id: 'i1', email: 'pending@x.io' }),
        invite({ id: 'i2', email: 'old@x.io', status: 'EXPIRED', expiresAt: EXPIRED_AT }),
      ]),
    })
    await settle()

    const dates = p.app.find('[data-testid="invite-row-dates"]').map((cell) => p.app.textOf(cell))
    expect(dates).toEqual([
      `${line('projects.invites.sent', SENT_AT)} · ${line('projects.invites.expires', EXPIRES_AT)}`,
      `${line('projects.invites.sent', SENT_AT)} · ${line('projects.invites.expiredOn', EXPIRED_AT)}`,
    ])
    p.app.unmount()
  })

  test('AC-4: an EXPIRED invite renders its invite-resend control for a viewer with invite.resend', async () => {
    const p = mountPanel({ invites: ref([invite({ id: 'i2', email: 'old@x.io', status: 'EXPIRED' })]) })
    await settle()

    expect(p.app.one('[data-testid="invite-resend-i2"]')).toBeDefined()
    p.app.unmount()
  })

  test('AC-5: an EXPIRED invite renders its invite-cancel control for a viewer with invite.cancel', async () => {
    const p = mountPanel({ invites: ref([invite({ id: 'i2', email: 'old@x.io', status: 'EXPIRED' })]) })
    await settle()

    expect(p.app.one('[data-testid="invite-cancel-i2"]')).toBeDefined()
    p.app.unmount()
  })

  test('AC-6: an ACCEPTED invite renders no invite-row', async () => {
    const p = mountPanel({
      invites: ref([
        invite({ id: 'i1', email: 'pending@x.io' }),
        invite({ id: 'i3', email: 'joined@x.io', status: 'ACCEPTED' }),
      ]),
    })
    await settle()

    expect(rowsOf(p.app)).toHaveLength(1)
    expect(p.app.text()).not.toContain('joined@x.io')
    p.app.unmount()
  })

  test('AC-7: a CANCELLED invite renders no invite-row', async () => {
    const p = mountPanel({
      invites: ref([
        invite({ id: 'i1', email: 'pending@x.io' }),
        invite({ id: 'i4', email: 'gone@x.io', status: 'CANCELLED' }),
      ]),
    })
    await settle()

    expect(rowsOf(p.app)).toHaveLength(1)
    expect(p.app.text()).not.toContain('gone@x.io')
    p.app.unmount()
  })

  test('AC-8: only accepted and cancelled invites leaves the empty text', async () => {
    const p = mountPanel({
      invites: ref([
        invite({ id: 'i3', email: 'joined@x.io', status: 'ACCEPTED' }),
        invite({ id: 'i4', email: 'gone@x.io', status: 'CANCELLED' }),
      ]),
    })
    await settle()

    expect(rowsOf(p.app)).toHaveLength(0)
    expect(p.app.text()).toContain(copyOf('projects.invites.empty'))
    p.app.unmount()
  })

  test('order: the rows keep the order the API answered, expired row included', async () => {
    const p = mountPanel({
      invites: ref([
        invite({ id: 'i2', email: 'old@x.io', status: 'EXPIRED' }),
        invite({ id: 'i1', email: 'pending@x.io' }),
      ]),
    })
    await settle()

    const emails = rowsOf(p.app).map((row) => p.app.textOf(row))
    expect(emails[0]).toContain('old@x.io')
    expect(emails[1]).toContain('pending@x.io')
    p.app.unmount()
  })

  test('AC-9: a successful resend reads the invite list once more', async () => {
    const p = mountPanel()
    await settle()
    const readsBefore = p.api.load.mock.calls.length

    fire(node(p.app, 'invite-resend-i1'), 'onClick')
    await settle()

    expect(p.api.resend).toHaveBeenCalledWith('i1')
    expect(p.api.load.mock.calls.length).toBe(readsBefore + 1)
    p.app.unmount()
  })

  /** The mount read succeeds; every later read — the one the resend triggers — fails. */
  function failingReload() {
    let reads = 0
    return jest.fn(async () => {
      reads += 1
      if (reads > 1) throw { data: { message: 'Invite list read failed' } }
      return undefined
    })
  }

  test('AC-10: a failed list read after a resend still shows the link the resend returned', async () => {
    const p = mountPanel({ load: failingReload() })
    await settle()

    fire(node(p.app, 'invite-resend-i1'), 'onClick')
    await settle()

    expect(p.api.load.mock.calls.length).toBe(2)
    expect(linkText(p.app)).toBe(`${ORIGIN}/invite/tok456`)
    p.app.unmount()
  })

  test('AC-11: a failed list read after a resend toasts its own message as an error', async () => {
    const p = mountPanel({ load: failingReload() })
    await settle()

    fire(node(p.app, 'invite-resend-i1'), 'onClick')
    await settle()

    expect(p.api.load.mock.calls.length).toBe(2)
    expect(p.toast.error).toHaveBeenCalledTimes(1)
    expect(p.toast.error).toHaveBeenCalledWith('Invite list read failed')
    p.app.unmount()
  })

  /**
   * The panel over the real `useProjectInvites`: the resend refresh and the cancel refresh overlap,
   * which a `load` double cannot show.
   */
  function mountPanelWithStore(get: jest.Mock, post: jest.Mock, del: jest.Mock) {
    const toast = { error: jest.fn(), success: jest.fn() }
    const app = mountSfc(panelPath, {
      props: { slug: 'my-project' },
      components: uiStubs,
      globals: {
        useI18n: () => enI18n(),
        useAppToast: () => toast,
        useProjectPermissions: () => projectPermissionsStub(ALL_INVITE_KEYS),
        useConfirm: () => ({ confirm }),
        useProjectRoles: () => ({
          roles: ref(PROJECT_ROLES),
          pending: ref(false),
          error: ref<unknown>(null),
          load: jest.fn(async () => PROJECT_ROLES),
        }),
        useApi: () => ({ $api: { get, post, delete: del } }),
      },
    })
    return { app, toast }
  }

  test('B3: a slower resend refresh does not restore a row the cancellation refresh already dropped', async () => {
    confirm.mockResolvedValue(true)
    const lists: Array<(value: unknown) => void> = []
    const get = jest.fn(() => new Promise((resolve) => { lists.push(resolve) }))
    const post = jest.fn(async () => ({ invite: invite(), invitePath: '/invite/tok456', emailed: false }))
    const del = jest.fn(async () => undefined)
    const p = mountPanelWithStore(get, post, del)
    await settle()

    // The mount read answers with one expired invite.
    expect(lists).toHaveLength(1)
    lists[0]?.([invite({ id: 'i1', email: 'old@x.io', status: 'EXPIRED' })])
    await settle()
    expect(rowsOf(p.app)).toHaveLength(1)

    // Resend: its refresh stays outstanding.
    fire(node(p.app, 'invite-resend-i1'), 'onClick')
    await settle()
    expect(post).toHaveBeenCalledTimes(1)
    expect(lists).toHaveLength(2)

    // Cancel while the resend refresh is still outstanding: a second refresh starts.
    fire(node(p.app, 'invite-cancel-i1'), 'onClick')
    await settle()
    expect(del).toHaveBeenCalledTimes(1)
    expect(lists).toHaveLength(3)

    // The cancellation refresh answers first: the row is gone.
    lists[2]?.([])
    await settle()
    expect(rowsOf(p.app)).toHaveLength(0)

    // The older resend refresh answers last and must not put the cancelled row back.
    lists[1]?.([invite({ id: 'i1', email: 'old@x.io', status: 'PENDING' })])
    await settle()
    expect(rowsOf(p.app)).toHaveLength(0)
    p.app.unmount()
  })
})
