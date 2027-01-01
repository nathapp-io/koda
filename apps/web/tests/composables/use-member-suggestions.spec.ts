/**
 * UX round 4 US-004 — suggestions for the project member e-mail field.
 *
 * The composable is exercised directly (its `useApi` / `useGlobalPermissions` auto-imports are
 * injected on globalThis, the same way `tests/composables/useFirstSignIn.spec.ts` does), and the
 * mounted `ProjectMembersPanel` is exercised for the datalist wiring it owns.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { computed, nextTick, ref } from 'vue'
import type { Ref } from 'vue'
import { useMemberSuggestions } from '~/composables/useMemberSuggestions'
import type { MemberSuggestion } from '~/composables/useMemberSuggestions'
import type { AdminUser } from '~/composables/useAdminUsers'
import { EMPTY_PERMISSIONS, permissionSet } from '~/lib/permissions'
import { mountSfc, mountSetup, webFile, type Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { globalPermissionsStub, projectPermissionsStub } from '../helpers/permission-nav'
import { byId, typeInto } from '../helpers/roles-dom'

const g = globalThis as Record<string, unknown>

const user = (over: Partial<AdminUser> = {}): AdminUser => ({
  id: 'u1',
  email: 'ann@example.com',
  name: 'Ann Lee',
  disabled: false,
  twoFactorEnabled: false,
  passkeyCount: 0,
  createdAt: '2026-01-01T00:00:00Z',
  ...over,
})

const page = (records: AdminUser[]) => ({
  records, total: records.length, current: 1, size: 20, hasNext: false, hasPrev: false,
})

/** Drains the microtasks a resolved promise (a read, or a render) left behind. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
  await nextTick()
}

async function advance(ms: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms)
  await flush()
}

interface HarnessOptions {
  keys?: string[]
  listed?: string[]
  get?: jest.Mock
}

interface Harness {
  suggestions: Ref<MemberSuggestion[]>
  search: (text: string) => void
  get: jest.Mock
  keys: Ref<string[]>
  pending: Ref<boolean>
  unmount: () => void
}

function setupComposable(options: HarnessOptions = {}): Harness {
  const keys = ref<string[]>(options.keys ?? ['user.read'])
  const listed = ref<string[]>(options.listed ?? [])
  const pending = ref(false)
  const get = options.get ?? jest.fn(async () => page([]))
  g.useApi = () => ({ $api: { get } })
  // The real `useGlobalPermissions` fails closed while a read is in flight, so the double does too.
  g.useGlobalPermissions = () => ({
    permissions: computed(() => (pending.value ? EMPTY_PERMISSIONS : permissionSet(keys.value))),
    pending,
    error: ref(null),
    refresh: async () => undefined,
  })
  const captured: Array<ReturnType<typeof useMemberSuggestions>> = []
  const { unmount } = mountSetup(() => {
    captured.push(useMemberSuggestions(() => listed.value))
  })
  const api = captured[0]
  if (!api) throw new Error('useMemberSuggestions was not called during setup')
  return { suggestions: api.suggestions, search: api.search, get, keys, pending, unmount }
}

interface PanelOptions {
  adminGet?: jest.Mock
}

async function mountPanel(options: PanelOptions = {}) {
  const toast = { success: jest.fn(), error: jest.fn() }
  const adminCalls: Array<Record<string, string> | undefined> = []
  const adminGet = options.adminGet ?? jest.fn(async () => page([user()]))
  const get = jest.fn(async (path: string, request?: { query?: Record<string, string> }) => {
    if (path === '/admin/users') {
      adminCalls.push(request?.query)
      return adminGet(path, request)
    }
    throw new Error(`unexpected GET ${path}`)
  })
  const app = mountSfc(webFile('components', 'ProjectMembersPanel.vue'), {
    props: { slug: 'web', projectId: 'p1' },
    components: uiStubs,
    globals: {
      useProjectMembers: () => ({
        members: ref([]), total: ref(0), current: ref(1), hasNext: ref(false),
        load: jest.fn(async () => undefined), reload: jest.fn(async () => undefined),
        loadMore: jest.fn(async () => undefined), add: jest.fn(async () => undefined),
      }),
      useProjectRoles: () => ({
        roles: ref([{ id: 'r1', key: 'developer', name: 'Developer', description: '', system: true }]),
        load: jest.fn(async () => []),
      }),
      useRoleBindings: () => ({ create: jest.fn(async () => undefined), remove: jest.fn(async () => undefined) }),
      useProjectPermissions: () => projectPermissionsStub(['member.add']),
      useGlobalPermissions: () => globalPermissionsStub(['user.read']),
      useAuth: () => ({ user: ref({ id: 'me' }) }),
      useApi: () => ({ $api: { get, post: jest.fn(async () => undefined), delete: jest.fn(async () => undefined) } }),
      useI18n: () => enI18n(),
      useAppToast: () => toast,
      useConfirm: () => ({ confirm: async () => true }),
    },
  })
  await flush()
  return { app, toast, get, adminCalls }
}

const suggestionList = (app: Mounted) =>
  app.find('datalist').find((node) => node.props.id === 'member-add-suggestions')

beforeEach(() => {
  jest.useFakeTimers()
})

afterEach(() => {
  jest.useRealTimers()
  delete g.useApi
  delete g.useGlobalPermissions
})

describe('useMemberSuggestions', () => {
  test('AC-1: search("ann") with user.read waits 300 ms then sends one GET /admin/users for { email: "ann", size: "20" }', async () => {
    const get = jest.fn(async () => page([user()]))
    const h = setupComposable({ get })

    h.search('ann')
    await advance(299)
    expect(get).not.toHaveBeenCalled()

    await advance(1)
    expect(get).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledWith('/admin/users', { query: { email: 'ann', size: '20' } })
    expect(h.suggestions.value).toEqual([{ email: 'ann@example.com', name: 'Ann Lee' }])
    h.unmount()
  })

  test('the text is trimmed before it is counted and sent', async () => {
    const get = jest.fn(async () => page([user()]))
    const h = setupComposable({ get })

    h.search('  ann  ')
    await advance(300)

    expect(get).toHaveBeenCalledWith('/admin/users', { query: { email: 'ann', size: '20' } })
    h.unmount()
  })

  test('AC-2: search("an") followed within 300 ms by search("ann") sends one request, for "ann"', async () => {
    const get = jest.fn(async () => page([]))
    const h = setupComposable({ get })

    h.search('an')
    await advance(200)
    h.search('ann')
    await advance(299)
    expect(get).not.toHaveBeenCalled()

    await advance(1)
    expect(get).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledWith('/admin/users', { query: { email: 'ann', size: '20' } })
    h.unmount()
  })

  test('AC-3: search("a") sends no request and empties the suggestions', async () => {
    const get = jest.fn(async () => page([user()]))
    const h = setupComposable({ get })

    h.search('ann')
    await advance(300)
    expect(h.suggestions.value).toHaveLength(1)

    h.search('a')
    expect(h.suggestions.value).toEqual([])
    await advance(1000)
    expect(get).toHaveBeenCalledTimes(1)
    h.unmount()
  })

  test('AC-4: search("ann") by a viewer without user.read sends no request', async () => {
    const get = jest.fn(async () => page([user()]))
    const h = setupComposable({ keys: [], get })

    h.search('ann')
    await advance(1000)

    expect(get).not.toHaveBeenCalled()
    expect(h.suggestions.value).toEqual([])

    // The same search reads once the key is held: the test would notice a composable that never
    // asks, not only one that asks for a viewer who may not.
    h.keys.value = ['user.read']
    h.search('ann')
    await advance(300)
    expect(get).toHaveBeenCalledTimes(1)
    h.unmount()
  })

  test('a viewer who loses user.read is left with no suggestions', async () => {
    const get = jest.fn(async () => page([user()]))
    const h = setupComposable({ get })
    h.search('ann')
    await advance(300)
    expect(h.suggestions.value).toHaveLength(1)

    h.keys.value = []
    h.search('ann')
    expect(h.suggestions.value).toEqual([])
    await advance(300)
    expect(get).toHaveBeenCalledTimes(1)
    h.unmount()
  })

  test('B2: revoking user.read during the debounce cancels the waiting read without another search', async () => {
    const get = jest.fn(async () => page([user()]))
    const h = setupComposable({ keys: ['user.read'], get })

    h.search('ann')
    await advance(100)
    h.keys.value = []
    await flush()
    await advance(1000)

    expect(get).not.toHaveBeenCalled()
    expect(h.suggestions.value).toEqual([])
    h.unmount()
  })

  test('B2: revoking user.read during an outstanding request drops the answer without another search', async () => {
    let resolveRead: (value: unknown) => void = () => undefined
    const get = jest.fn(() => new Promise((resolve) => { resolveRead = resolve }))
    const h = setupComposable({ keys: ['user.read'], get })

    h.search('ann')
    await advance(300)
    expect(get).toHaveBeenCalledTimes(1)

    h.keys.value = []
    await flush()
    resolveRead(page([user()]))
    await flush()

    expect(h.suggestions.value).toEqual([])
    h.unmount()
  })

  test('B2: revoking user.read after suggestions are shown clears them without another search', async () => {
    const get = jest.fn(async () => page([user()]))
    const h = setupComposable({ keys: ['user.read'], get })

    h.search('ann')
    await advance(300)
    expect(h.suggestions.value).toHaveLength(1)

    h.keys.value = []
    await flush()

    expect(h.suggestions.value).toEqual([])
    expect(get).toHaveBeenCalledTimes(1)
    h.unmount()
  })

  test('B2: a permission refresh fails closed and clears the shown suggestions without another search', async () => {
    const get = jest.fn(async () => page([user()]))
    const h = setupComposable({ keys: ['user.read'], get })

    h.search('ann')
    await advance(300)
    expect(h.suggestions.value).toHaveLength(1)

    h.pending.value = true
    await flush()

    expect(h.suggestions.value).toEqual([])
    h.unmount()
  })

  test('AC-5: a record with disabled true is not in the suggestions', async () => {
    const get = jest.fn(async () => page([
      user({ id: 'u1', email: 'ann@example.com', name: 'Ann Lee' }),
      user({ id: 'u2', email: 'anna@example.com', name: 'Anna Off', disabled: true }),
    ]))
    const h = setupComposable({ get })

    h.search('ann')
    await advance(300)

    expect(h.suggestions.value).toEqual([{ email: 'ann@example.com', name: 'Ann Lee' }])
    h.unmount()
  })

  test('AC-6: with listedEmails() answering Ann@example.com, ann@example.com is not in the suggestions', async () => {
    const get = jest.fn(async () => page([
      user({ id: 'u1', email: 'ann@example.com', name: 'Ann Lee' }),
      user({ id: 'u2', email: 'joanne@example.com', name: 'Joanne Park' }),
    ]))
    const h = setupComposable({ listed: ['Ann@example.com'], get })

    h.search('an')
    await advance(300)

    expect(h.suggestions.value).toEqual([{ email: 'joanne@example.com', name: 'Joanne Park' }])
    h.unmount()
  })

  test('AC-7: from 12 records whose first 2 are disabled, the suggestions hold the 3rd to the 10th', async () => {
    const records = Array.from({ length: 12 }, (_, index) => user({
      id: `u${index + 1}`,
      email: `person${index + 1}@example.com`,
      name: `Person ${index + 1}`,
      disabled: index < 2,
    }))
    const get = jest.fn(async () => page(records))
    const h = setupComposable({ get })

    h.search('person')
    await advance(300)

    expect(h.suggestions.value.map((suggestion) => suggestion.email))
      .toEqual(records.slice(2, 10).map((record) => record.email))
    h.unmount()
  })

  test('AC-8: when the answer to search("ann") arrives after that to a later search("bob"), the suggestions hold bob', async () => {
    const pending: Array<(value: unknown) => void> = []
    const get = jest.fn(() => new Promise((resolve) => { pending.push(resolve) }))
    const h = setupComposable({ get })

    h.search('ann')
    await advance(300)
    h.search('bob')
    await advance(300)
    expect(pending).toHaveLength(2)

    pending[1]?.(page([user({ id: 'u-bob', email: 'bob@example.com', name: 'Bob' })]))
    await flush()
    expect(h.suggestions.value.map((suggestion) => suggestion.email)).toEqual(['bob@example.com'])

    pending[0]?.(page([user({ id: 'u-ann', email: 'ann@example.com', name: 'Ann' })]))
    await flush()
    expect(h.suggestions.value.map((suggestion) => suggestion.email)).toEqual(['bob@example.com'])
    h.unmount()
  })

  test('AC-11: when the request rejects the suggestions are empty', async () => {
    const get = jest.fn()
      .mockImplementationOnce(async () => page([user()]))
      .mockImplementationOnce(async () => { throw new Error('refused') })
    const h = setupComposable({ get })

    h.search('ann')
    await advance(300)
    expect(h.suggestions.value).toHaveLength(1)

    h.search('anna')
    await advance(300)
    expect(h.suggestions.value).toEqual([])
    h.unmount()
  })

  test('a rejecting first read leaves no suggestions and no error', async () => {
    const get = jest.fn(async () => { throw new Error('network down') })
    const h = setupComposable({ get })

    h.search('ann')
    await advance(300)

    expect(get).toHaveBeenCalledTimes(1)
    expect(h.suggestions.value).toEqual([])
    h.unmount()
  })

  test('the pending read is cancelled when the scope ends', async () => {
    const get = jest.fn(async () => page([user()]))
    const h = setupComposable({ get })

    h.search('ann')
    await advance(100)
    h.unmount()
    await advance(1000)

    expect(get).not.toHaveBeenCalled()
  })
})

describe('ProjectMembersPanel suggestions (US-004)', () => {
  test('AC-9: typing ann renders one option per suggestion in member-add-suggestions, with the address as its value', async () => {
    const adminGet = jest.fn(async () => page([
      user({ id: 'u1', email: 'ann@example.com', name: 'Ann Lee' }),
      user({ id: 'u2', email: 'joanne@example.com', name: 'Joanne Park' }),
    ]))
    const m = await mountPanel({ adminGet })

    typeInto(byId(m.app, 'member-add-email'), 'ann')
    await nextTick()
    await advance(300)

    const list = suggestionList(m.app)
    expect(list).toBeDefined()
    const options = list?.options ?? []
    expect(options.map((option) => String(option.props.value))).toEqual(['ann@example.com', 'joanne@example.com'])
    expect(options.map((option) => m.app.textOf(option))).toEqual(['Ann Lee', 'Joanne Park'])
    m.app.unmount()
  })

  test('AC-10: the member-add-email input names the member-add-suggestions list', async () => {
    const m = await mountPanel()

    expect(byId(m.app, 'member-add-email').props.list).toBe('member-add-suggestions')
    expect(suggestionList(m.app)).toBeDefined()
    m.app.unmount()
  })

  test('AC-12: when the request of the mounted panel rejects, no error is toasted', async () => {
    const adminGet = jest.fn(async () => { throw new Error('forbidden') })
    const m = await mountPanel({ adminGet })

    typeInto(byId(m.app, 'member-add-email'), 'ann')
    await nextTick()
    await advance(300)

    expect(adminGet).toHaveBeenCalled()
    expect(m.toast.error).not.toHaveBeenCalled()
    expect(m.toast.success).not.toHaveBeenCalled()
    expect((suggestionList(m.app)?.options ?? [])).toHaveLength(0)
    m.app.unmount()
  })

  test('AC-13: when the panel is unmounted within 300 ms of typing ann, no GET /admin/users is sent', async () => {
    // Positive control: a panel that stays mounted sends the read after the same 300 ms, so this
    // test also fails when the panel never asks at all.
    const staying = await mountPanel()
    typeInto(byId(staying.app, 'member-add-email'), 'ann')
    await nextTick()
    await advance(300)
    expect(staying.adminCalls).toHaveLength(1)
    staying.app.unmount()

    const m = await mountPanel()
    typeInto(byId(m.app, 'member-add-email'), 'ann')
    await nextTick()
    await advance(100)
    m.app.unmount()
    await advance(1000)

    expect(m.adminCalls).toHaveLength(0)
    expect(m.get.mock.calls.map((args) => args[0])).not.toContain('/admin/users')
  })
})
