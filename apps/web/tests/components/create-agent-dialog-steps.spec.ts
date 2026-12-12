/**
 * agent-accounts US-005: the create dialog's Name and Projects steps.
 *
 * The dialog is mounted for real — its own vee-validate form, its own gates read from
 * `useGlobalPermissions`, the real `useCreateAgent` contract faked in place of the composable — so a
 * spec asserts what the user sees and the exact `create()` input the API would receive, not the shape
 * of the source file.
 */
import { describe, expect, jest, test } from '@jest/globals'
import { computed, defineComponent, h, inject, provide, ref } from 'vue'
import type { Ref } from 'vue'
import { useField, useFieldError } from 'vee-validate'
import { mountSfc, webFile, type FakeNode, type Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { allById, byId, call, settle } from '../helpers/roles-dom'
import { ApiError, extractApiError } from '../../composables/useApi'
import { DEFAULT_AGENT_PROJECT_ROLE } from '../../composables/useCreateAgent'
import { permissionSet } from '../../lib/permissions'
import type { Role } from '../../composables/useRoles'

const dialogPath = webFile('components', 'CreateAgentDialog.vue')

const PROJECTS = [
  { id: 'P1', slug: 'p1', name: 'Web' },
  { id: 'P2', slug: 'p2', name: 'Api' },
]

const role = (over: Partial<Role>): Role => ({
  id: 'r0', key: 'member', name: 'Member', description: '', scope: 'GLOBAL',
  system: true, locked: false, permissions: [], expandedKeys: [], ...over,
})
const MEMBER = role({ id: 'r1', key: 'member', name: 'Member' })
const DEVELOPER = role({ id: 'r2', key: 'developer', name: 'Developer', scope: 'PROJECT' })
const OWNER = role({ id: 'r4', key: 'owner', name: 'Owner', scope: 'PROJECT', locked: true })
const ROLES = [MEMBER, DEVELOPER, OWNER]

/** The two global keys the Projects step's list is gated on. */
const PROJECT_KEYS = ['role.read', 'role.binding.global']

/** FormField hands its slot the real vee-validate binding, so `componentField` reaches the Input. */
const FIELD_NAME = Symbol('field-name')
const FormField = defineComponent({
  props: { name: { type: String, required: true } },
  setup(props, { slots }) {
    provide(FIELD_NAME, props.name)
    const { value, handleChange, handleBlur } = useField<string>(() => props.name)
    return () => slots.default?.({ componentField: {
      modelValue: value.value,
      'onUpdate:modelValue': handleChange,
      onBlur: handleBlur,
    } })
  },
})

/** The real FormMessage reads the field's error through the form context; this stand-in does too. */
const FormMessage = defineComponent({
  setup() {
    const name = inject(FIELD_NAME, '') as string
    const error = useFieldError(() => name)
    return () => (error.value ? h('x-message', { 'data-role': 'field-message' }, error.value) : null)
  },
})

const Input = defineComponent({
  props: { modelValue: [String, Number] },
  emits: ['update:modelValue'],
  setup(props, { attrs, emit }) {
    return () => h('input', {
      ...attrs,
      value: props.modelValue,
      onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).value),
    })
  },
})

/** A passthrough stub: it renders its own tag, forwards every attr and both slots. */
const passthrough = (tag: string) => defineComponent({
  inheritAttrs: false,
  setup(_props: unknown, { attrs, slots }: { attrs: Record<string, unknown>; slots: Record<string, (() => unknown) | undefined> }) {
    return () => {
      const children: unknown[] = []
      for (const slot of [slots.default]) {
        const rendered = slot?.()
        if (Array.isArray(rendered)) children.push(...rendered)
      }
      return h(tag, { ...attrs }, children as never[])
    }
  },
})

/** The role select: radix keeps the value on the root, so the stub mirrors it onto the element. */
const Select = defineComponent({
  props: { modelValue: { type: String, default: '' } },
  emits: ['update:modelValue'],
  setup(props, { attrs, slots }: { attrs: Record<string, unknown>; slots: Record<string, (() => unknown) | undefined> }) {
    return () => h('x-select', { ...attrs, value: props.modelValue }, (slots.default?.() ?? []) as never[])
  },
})

interface FakeApi {
  get: jest.Mock
  post: jest.Mock
  patch: jest.Mock
  delete: jest.Mock
}

const createdAnswer = (over: Record<string, unknown> = {}) => ({
  kind: 'created',
  apiKey: 'koda_key_123',
  agent: { id: 'a1', slug: 'bot', name: 'Bot' },
  grants: [],
  ...over,
})

interface Options {
  keys?: string[]
  projects?: Array<{ id: string; slug: string; name: string }>
  roles?: Role[]
  projectsReject?: unknown
  rolesReject?: unknown
  create?: jest.Mock
}

interface Mount {
  app: Mounted
  api: FakeApi
  toast: { success: jest.Mock; error: jest.Mock }
  create: jest.Mock
  /** How many times the dialog asked the roles listing for its rows. */
  rolesLoads: () => number
}

function mountDialog(options: Options = {}): Mount {
  const keys = options.keys ?? []
  const toast = { success: jest.fn(), error: jest.fn() }
  const create = options.create ?? jest.fn(async () => createdAnswer())
  let rolesLoads = 0

  const api: FakeApi = {
    get: jest.fn(async (path: string) => {
      if (path === '/projects') {
        if (options.projectsReject) throw options.projectsReject
        return (options.projects ?? PROJECTS).map((project) => ({ ...project }))
      }
      throw new Error(`unexpected GET ${path}`)
    }),
    post: jest.fn(async () => undefined),
    patch: jest.fn(async () => undefined),
    delete: jest.fn(async () => undefined),
  }

  // The real composable's contract, without its module-level refs: the dialog only needs the rows and
  // a `load()` that can refuse.
  const useRolesStub = () => {
    const roles: Ref<Role[]> = ref<Role[]>([])
    return {
      roles,
      catalog: ref([]),
      pending: ref(false),
      load: jest.fn(async () => {
        rolesLoads += 1
        if (options.rolesReject) throw options.rolesReject
        roles.value = (options.roles ?? ROLES).map((row) => ({ ...row }))
        return roles.value
      }),
      loadCatalog: jest.fn(async () => []),
      create: jest.fn(),
      update: jest.fn(),
      remove: jest.fn(),
    }
  }

  const app = mountSfc(dialogPath, {
    props: { open: true },
    globals: {
      useI18n: () => enI18n(),
      useAppToast: () => toast,
      useApi: () => ({ $api: api }),
      useGlobalPermissions: () => ({
        permissions: computed(() => permissionSet(keys)),
        pending: ref(false),
        error: ref(null),
        refresh: async () => undefined,
      }),
      useRoles: useRolesStub,
    },
    components: {
      ...uiStubs,
      FormField,
      FormMessage,
      Input,
      Select,
      SelectTrigger: passthrough('x-select-trigger'),
      SelectValue: passthrough('x-select-value'),
      SelectContent: passthrough('x-select-content'),
      SelectItem: passthrough('x-select-item'),
    },
    // The dialog's one write path, replaced so a spec reads the input it was handed.
    alias: {
      '~/composables/useCreateAgent': {
        __esModule: true,
        useCreateAgent: () => ({ create }),
        DEFAULT_AGENT_PROJECT_ROLE,
      },
    },
  })
  return { app, api, toast, create, rolesLoads: () => rolesLoads }
}

const form = (app: Mounted): FakeNode => byId(app, 'create-agent-form')
const stepOf = (app: Mounted): unknown => form(app).props['data-step']

/** Submitting the form is what both "Next" and "Create" do: one vee-validate handler, two steps. */
async function submit(app: Mounted): Promise<void> {
  await (form(app).props.onSubmit as (event: Event) => Promise<void>)({ preventDefault: () => undefined } as unknown as Event)
  await settle()
}

async function fillName(app: Mounted, name = 'Bot', slug = 'bot'): Promise<void> {
  const inputs = app.find('input', form(app))
  call(inputs[0] as FakeNode, 'onInput', { target: { value: name } })
  call(inputs[1] as FakeNode, 'onInput', { target: { value: slug } })
  await settle()
}

/** Name step → Projects step, the way a user gets there. */
async function openProjects(app: Mounted, name = 'Bot', slug = 'bot'): Promise<void> {
  await fillName(app, name, slug)
  await submit(app)
}

const projectRow = (app: Mounted, projectId: string): FakeNode =>
  allById(app, 'create-agent-project-row').find((row) => row.props['data-project'] === projectId) as FakeNode

const switches = (app: Mounted): FakeNode[] => allById(app, 'create-agent-project-switch')

async function switchOn(app: Mounted, projectId: string): Promise<void> {
  call(byId(app, 'create-agent-project-switch', projectRow(app, projectId)), 'onUpdate:checked', true)
  await settle()
}

const roleSelectOf = (app: Mounted, projectId: string): FakeNode =>
  byId(app, 'create-agent-project-role', projectRow(app, projectId))

const offeredRoles = (app: Mounted, projectId: string): unknown[] =>
  app.find('x-select-item', roleSelectOf(app, projectId)).map((item) => item.props.value)

describe('AC-1: the Name step asks only for a name and a slug', () => {
  test('it renders the name and slug fields and no capabilities or Max Concurrent Tickets field', () => {
    const m = mountDialog({ keys: PROJECT_KEYS })

    expect(stepOf(m.app)).toBe('name')
    const inputs = m.app.find('input', form(m.app))
    expect(inputs).toHaveLength(2)
    expect(inputs[0]?.props.value).toBe('')
    const copy = m.app.textOf(form(m.app))
    expect(copy).toContain(enI18n().t('agents.form.name'))
    expect(copy).toContain(enI18n().t('agents.form.slug'))
    expect(copy).not.toContain(enI18n().t('agents.form.capabilities'))
    expect(copy).not.toContain(enI18n().t('agents.form.maxConcurrentTickets'))
  })
})

describe('AC-2: an empty name is refused on the Name step', () => {
  test('Next shows the nameRequired message and the dialog stays on Name', async () => {
    const m = mountDialog({ keys: PROJECT_KEYS })

    await submit(m.app)

    expect(m.app.textOf(form(m.app))).toContain(enI18n().t('agents.form.validation.nameRequired'))
    expect(stepOf(m.app)).toBe('name')
    // Nothing was requested: the Projects step was never entered.
    expect(m.api.get).not.toHaveBeenCalled()
    expect(m.create).not.toHaveBeenCalled()
  })
})

describe('AC-3: the Projects step lists one switch per project', () => {
  test('a caller holding both role keys sees a switch for each GET /projects row', async () => {
    const m = mountDialog({ keys: PROJECT_KEYS })

    await openProjects(m.app)

    expect(stepOf(m.app)).toBe('projects')
    expect(m.api.get).toHaveBeenCalledWith('/projects')
    expect(switches(m.app).map((node) => node.props['data-project'])).toEqual(['P1', 'P2'])
  })

  test('an empty listing says there are none, and Create is still allowed', async () => {
    const m = mountDialog({ keys: PROJECT_KEYS, projects: [] })

    await openProjects(m.app)
    expect(m.app.textOf(byId(m.app, 'create-agent-projects-empty'))).toBe(enI18n().t('agents.create.noProjects'))
    expect(switches(m.app)).toHaveLength(0)

    await submit(m.app)

    expect(m.create).toHaveBeenCalledWith({ name: 'Bot', slug: 'bot', grants: [] })
  })
})

describe('AC-4: a switched-on project offers only the PROJECT-scope roles', () => {
  test('the role select lists the PROJECT rows of GET /roles, not the GLOBAL ones', async () => {
    const m = mountDialog({ keys: PROJECT_KEYS })
    await openProjects(m.app)

    // The select only exists once the project is switched on.
    expect(allById(m.app, 'create-agent-project-role')).toHaveLength(0)
    await switchOn(m.app, 'P1')

    expect(offeredRoles(m.app, 'P1')).toEqual(['developer', 'owner'])
    // The GLOBAL member role is never offered for a project binding.
    expect(offeredRoles(m.app, 'P1')).not.toContain('member')
    expect(m.rolesLoads()).toBe(1)
  })
})

describe(`AC-5: a newly switched-on project defaults to ${DEFAULT_AGENT_PROJECT_ROLE}`, () => {
  test('the role select is preselected to developer when the roles listing has it', async () => {
    const m = mountDialog({ keys: PROJECT_KEYS })
    await openProjects(m.app)

    await switchOn(m.app, 'P1')

    expect(roleSelectOf(m.app, 'P1').props.value).toBe(DEFAULT_AGENT_PROJECT_ROLE)
  })

  test('when the listing has no developer role, the first PROJECT role is preselected', async () => {
    const m = mountDialog({ keys: PROJECT_KEYS, roles: [MEMBER, OWNER] })
    await openProjects(m.app)

    await switchOn(m.app, 'P1')

    expect(roleSelectOf(m.app, 'P1').props.value).toBe('owner')
  })
})

describe('F1: a roles listing with no PROJECT role cannot produce a grant', () => {
  test('the switches are disabled, the step says no role is available, and Create sends no grants', async () => {
    // Only a GLOBAL role is listed, so no project binding is possible.
    const m = mountDialog({ keys: PROJECT_KEYS, roles: [MEMBER] })
    await openProjects(m.app)

    expect(m.app.textOf(byId(m.app, 'create-agent-projects-no-roles'))).toBe(enI18n().t('agents.create.noProjectRoles'))
    expect(switches(m.app)).toHaveLength(2)
    for (const node of switches(m.app)) expect([node.props['data-project'], node.props.disabled]).toEqual([node.props['data-project'], true])

    // Driving the switch anyway must not invent a role nobody was offered.
    call(byId(m.app, 'create-agent-project-switch', projectRow(m.app, 'P1')), 'onUpdate:checked', true)
    await settle()
    expect(allById(m.app, 'create-agent-project-role')).toHaveLength(0)

    await submit(m.app)
    expect(m.create).toHaveBeenCalledWith({ name: 'Bot', slug: 'bot', grants: [] })
  })

  test('an empty roles listing behaves the same way', async () => {
    const m = mountDialog({ keys: PROJECT_KEYS, roles: [] })
    await openProjects(m.app)

    expect(m.app.textOf(byId(m.app, 'create-agent-projects-no-roles'))).toBe(enI18n().t('agents.create.noProjectRoles'))
    await submit(m.app)
    expect(m.create).toHaveBeenCalledWith({ name: 'Bot', slug: 'bot', grants: [] })
  })
})

describe('AC-6: without both keys the step points at Settings → Members', () => {
  test('role.read alone shows the projectsLater text and no project list', async () => {
    const m = mountDialog({ keys: ['role.read'] })

    await openProjects(m.app)

    expect(m.app.textOf(byId(m.app, 'create-agent-projects-later'))).toBe(enI18n().t('agents.create.projectsLater'))
    expect(switches(m.app)).toHaveLength(0)
  })
})

describe('AC-7: without role.read the projects listing is never requested', () => {
  test('opening the Projects step requests neither GET /projects nor GET /roles', async () => {
    const m = mountDialog({ keys: [] })

    await openProjects(m.app)

    expect(m.app.textOf(byId(m.app, 'create-agent-projects-later'))).toBe(enI18n().t('agents.create.projectsLater'))
    expect(m.api.get).not.toHaveBeenCalled()
    expect(m.rolesLoads()).toBe(0)
  })
})

describe('AC-8: Back keeps what the Name step held', () => {
  test('Back returns to Name with the entered name still in the field', async () => {
    const m = mountDialog({ keys: PROJECT_KEYS })
    await openProjects(m.app, 'Second Bot', 'second-bot')
    expect(stepOf(m.app)).toBe('projects')

    call(byId(m.app, 'create-agent-back'), 'onClick')
    await settle()

    expect(stepOf(m.app)).toBe('name')
    const inputs = m.app.find('input', form(m.app))
    expect(inputs[0]?.props.value).toBe('Second Bot')
    expect(inputs[1]?.props.value).toBe('second-bot')
  })
})

describe('AC-9 / AC-10: a refused project listing', () => {
  test('Create still creates the account, with no grants, and toasts the API error', async () => {
    const err = new ApiError(40300, 'projects are not readable')
    const m = mountDialog({ keys: PROJECT_KEYS, projectsReject: err })

    await openProjects(m.app)
    expect(m.toast.error).toHaveBeenCalledWith(extractApiError(err))
    expect(switches(m.app)).toHaveLength(0)

    await submit(m.app)

    expect(m.create).toHaveBeenCalledWith({ name: 'Bot', slug: 'bot', grants: [] })
  })
})

describe('AC-11: a refused roles listing', () => {
  test('Create still creates the account, with no grants', async () => {
    const err = new ApiError(50000, 'roles are down')
    const m = mountDialog({ keys: PROJECT_KEYS, rolesReject: err })

    await openProjects(m.app)
    expect(switches(m.app)).toHaveLength(0)

    await submit(m.app)

    expect(m.create).toHaveBeenCalledWith({ name: 'Bot', slug: 'bot', grants: [] })
  })
})

describe('AC-12: the switched-on projects travel with the create', () => {
  test('one project switched on sends exactly that grant and its role', async () => {
    const m = mountDialog({ keys: PROJECT_KEYS })
    await openProjects(m.app)
    await switchOn(m.app, 'P1')

    await submit(m.app)

    expect(m.create).toHaveBeenCalledWith({
      name: 'Bot',
      slug: 'bot',
      grants: [{ projectId: 'P1', roleKey: DEFAULT_AGENT_PROJECT_ROLE }],
    })
  })
})

describe('AC-13 / AC-14: a refused create', () => {
  test('the dialog toasts the API error and stays on Projects', async () => {
    const err = new ApiError(40003, 'You may not create agents')
    const m = mountDialog({ keys: PROJECT_KEYS, create: jest.fn(async () => { throw err }) })

    await openProjects(m.app)
    await submit(m.app)

    expect(m.toast.error).toHaveBeenCalledWith(extractApiError(err))
    expect(stepOf(m.app)).toBe('projects')
    expect(allById(m.app, 'create-agent-form')).toHaveLength(1)
  })
})

describe('AC-15: a pending creation', () => {
  test('it shows the pending text and no API key input', async () => {
    const request = { id: 'apr-1', permissionKey: 'agent.create', status: 'pending' }
    const m = mountDialog({ keys: PROJECT_KEYS, create: jest.fn(async () => ({ kind: 'pending', request })) })

    await openProjects(m.app)
    await submit(m.app)

    expect(m.app.textOf(byId(m.app, 'create-agent-pending'))).toBe(enI18n().t('agents.create.pending'))
    expect(allById(m.app, 'create-agent-api-key')).toHaveLength(0)
    expect(m.app.find('input').filter((input) => input.props.readonly !== undefined)).toHaveLength(0)
    // The create form is gone too: the request cannot be sent twice while it waits.
    expect(allById(m.app, 'create-agent-form')).toHaveLength(0)
  })
})

describe('a created answer keeps the key reveal until US-006', () => {
  test('the read-only key shows with Copy and Done, and Done emits created', async () => {
    const m = mountDialog({ keys: PROJECT_KEYS })
    await openProjects(m.app)
    await submit(m.app)

    expect(m.create).toHaveBeenCalled()
    const key = byId(m.app, 'create-agent-api-key')
    expect(key.props.value).toBe('koda_key_123')
    expect(key.props.readonly).toBeDefined()

    const done = m.app.find('[data-stub="button"]').find((node) => m.app.textOf(node) === enI18n().t('common.done'))
    expect(done).toBeDefined()
    call(done as FakeNode, 'onClick')
    await settle()

    expect(m.app.emitted('created')).toHaveLength(1)
    expect(m.app.emitted('update:open')).toEqual([[false]])
  })
})

describe('the new copy is bilingual', () => {
  const locales = ['en', 'zh'] as const
  const copy = (locale: string): Record<string, unknown> =>
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    (require(`../../i18n/locales/${locale}.json`) as { agents: { create: Record<string, unknown> } }).agents.create

  test.each(locales)('%s defines every agents.create key as a non-empty string or subtree', (locale) => {
    const create = copy(locale)
    for (const key of ['title', 'next', 'submit', 'submitting', 'projectsLater', 'noProjects', 'noProjectRoles', 'roleLabel', 'rolePlaceholder', 'pending']) {
      expect([key, typeof create[key], String(create[key]).trim().length > 0]).toEqual([key, 'string', true])
    }
    // The subtitle is looked up dynamically (`agents.create.steps.${step}`), so it is pinned here.
    const steps = create.steps as Record<string, unknown>
    expect(Object.keys(steps).sort()).toEqual(['key', 'name', 'projects'])
    for (const step of ['name', 'projects', 'key']) {
      expect([step, typeof steps[step], String(steps[step]).trim().length > 0]).toEqual([step, 'string', true])
    }
  })
})
