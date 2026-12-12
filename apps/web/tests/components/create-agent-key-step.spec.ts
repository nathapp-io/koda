/**
 * agent-accounts US-006: the create dialog's Key step.
 *
 * The dialog is mounted for real — its own steps, its own gates from `useGlobalPermissions`, the real
 * `useFirstSignIn` polling chain and the real `connectSnippets` helper — with only `useCreateAgent`
 * faked, because that contract is US-004's (useCreateAgent.spec.ts). The clock is faked so "5000 ms
 * later" is a statement about requests, and `navigator.clipboard`/`window.location.origin` are the two
 * browser globals the step reads.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { computed, defineComponent, h, inject, provide, ref } from 'vue'
import type { Ref } from 'vue'
import * as Vue from 'vue'
import { useField, useFieldError } from 'vee-validate'
import { mountSfc, webFile, type FakeNode, type Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { allById, byId, call } from '../helpers/roles-dom'
import { DEFAULT_AGENT_PROJECT_ROLE } from '../../composables/useCreateAgent'
import { connectSnippets } from '../../lib/agent-connect'
import { permissionSet } from '../../lib/permissions'
import { FIRST_SIGN_IN_MAX_POLLS, FIRST_SIGN_IN_POLL_MS } from '../../composables/useFirstSignIn'

const dialogPath = webFile('components', 'CreateAgentDialog.vue')

const ORIGIN = 'https://koda.test'
const API_KEY = 'koda_key_123'
const SIGNED_IN = '2027-01-13T09:00:00.000Z'

const PROJECTS = [
  { id: 'P1', slug: 'p1', name: 'Web' },
  { id: 'P2', slug: 'p2', name: 'Api' },
]

/** The two global keys the Projects step's listing is gated on; `agent.read` gates the sign-in check. */
const PROJECT_KEYS = ['role.read', 'role.binding.global']
const AGENT_READ = ['agent.read']

// ──────────────────────────────────────────────────────────────────────────────
// Stubs for what the SFC renders without importing (form fields, inputs, selects)
// ──────────────────────────────────────────────────────────────────────────────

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

const passthrough = (tag: string) => defineComponent({
  inheritAttrs: false,
  setup(_props: unknown, { attrs, slots }: { attrs: Record<string, unknown>; slots: Record<string, (() => unknown) | undefined> }) {
    return () => h(tag, { ...attrs }, (slots.default?.() ?? []) as never[])
  },
})

// ──────────────────────────────────────────────────────────────────────────────
// Harness
// ──────────────────────────────────────────────────────────────────────────────

interface FakeApi {
  get: jest.Mock
  post: jest.Mock
  patch: jest.Mock
  delete: jest.Mock
}

const createdAnswer = (grants: unknown[] = []) => ({
  kind: 'created',
  apiKey: API_KEY,
  agent: { id: 'a1', slug: 'bot', name: 'Bot' },
  grants,
})

/** A created answer for a named account, so two abandoned attempts stay distinguishable. */
const answerFor = (apiKey: string, slug: string) => ({
  kind: 'created',
  apiKey,
  agent: { id: `a-${slug}`, slug, name: slug },
  grants: [],
})

interface Options {
  keys: string[]
  create?: jest.Mock
  /** Answers `GET /agents/<slug>`; `{ lastUsedAt: null }` until the key is used. */
  read?: jest.Mock
}

interface Mount {
  app: Mounted
  api: FakeApi
  toast: { success: jest.Mock; error: jest.Mock }
  create: jest.Mock
  read: jest.Mock
}

function mountDialog(options: Options): Mount {
  const toast = { success: jest.fn(), error: jest.fn() }
  const create = options.create ?? jest.fn(async () => createdAnswer())
  const read = options.read ?? jest.fn(async () => ({ lastUsedAt: null }))
  const api: FakeApi = {
    get: jest.fn(async (path: string) => {
      if (path === '/projects') return PROJECTS.map((project) => ({ ...project }))
      return read(path)
    }),
    post: jest.fn(async () => undefined),
    patch: jest.fn(async () => undefined),
    delete: jest.fn(async () => undefined),
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const useRolesStub = () => {
    const roles: Ref<Array<Record<string, unknown>>> = ref([])
    return {
      roles,
      catalog: ref([]),
      pending: ref(false),
      load: jest.fn(async () => {
        roles.value = [{ id: 'r2', key: 'developer', name: 'Developer', scope: 'PROJECT' }]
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
        permissions: computed(() => permissionSet(options.keys)),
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
      Select: passthrough('x-select'),
      SelectTrigger: passthrough('x-select-trigger'),
      SelectValue: passthrough('x-select-value'),
      SelectContent: passthrough('x-select-content'),
      SelectItem: passthrough('x-select-item'),
    },
    alias: {
      '~/composables/useCreateAgent': {
        __esModule: true,
        useCreateAgent: () => ({ create }),
        DEFAULT_AGENT_PROJECT_ROLE,
      },
    },
  })
  return { app, api, toast, create, read }
}

/**
 * Drains the macrotask/microtask hops a submit takes (vee-validate, then the create, then the render)
 * while the clock is faked: `advanceTimersByTimeAsync(0)` runs the zero-delay work and flushes the
 * promises in between, and the poll timers (5000 ms) are left alone.
 */
const STEP_MS = 5

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await jest.advanceTimersByTimeAsync(STEP_MS)
    await Vue.nextTick()
  }
}

/** Moves the fake clock on by `ms` and settles everything the timers and reads started. */
async function tick(ms: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms)
  await flush()
}

const form = (app: Mounted): FakeNode => byId(app, 'create-agent-form')

/**
 * Waits for `work` while the clock is faked: vee-validate validates behind a 5 ms debounce, so a bare
 * `await` on the submit promise would never let that timer fire.
 */
async function untilSettled(work: Promise<unknown>): Promise<void> {
  let settled = false
  void work.then(() => { settled = true }, () => { settled = true })
  for (let i = 0; i < 8 && !settled; i += 1) {
    await jest.advanceTimersByTimeAsync(STEP_MS)
    await Vue.nextTick()
  }
  expect(settled).toBe(true)
  await flush()
}

async function submit(app: Mounted): Promise<void> {
  await untilSettled(
    (form(app).props.onSubmit as (event: Event) => Promise<void>)({ preventDefault: () => undefined } as unknown as Event))
}

/** Name → Projects → Create, the way a person reaches the Key step. */
async function reachKeyStep(m: Mount): Promise<void> {
  const inputs = m.app.find('input', form(m.app))
  call(inputs[0] as FakeNode, 'onInput', { target: { value: 'Bot' } })
  call(inputs[1] as FakeNode, 'onInput', { target: { value: 'bot' } })
  await flush()
  await submit(m.app)
  await submit(m.app)
  expect(m.create).toHaveBeenCalled()
}

/** The text of a node exactly as rendered: the fake tree separates `#text` children. */
function rawText(node: FakeNode): string {
  if (node.tag === '#text') return node.text
  return node.children.map(rawText).join('')
}

const snippetText = (app: Mounted, id: string): string => rawText(byId(app, `create-agent-snippet-${id}`))

const agentReads = (api: FakeApi): string[] =>
  api.get.mock.calls.map(([path]) => String(path)).filter((path) => path.startsWith('/agents/'))

beforeEach(() => {
  jest.useFakeTimers()
  ;(globalThis as Record<string, unknown>).window = { location: { origin: ORIGIN } }
  ;(globalThis as Record<string, unknown>).navigator = { clipboard: { writeText: jest.fn(async () => undefined) } }
})

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
  delete (globalThis as Record<string, unknown>).window
  delete (globalThis as Record<string, unknown>).navigator
})

const clipboard = (): jest.Mock => (globalThis.navigator as unknown as { clipboard: { writeText: jest.Mock } }).clipboard.writeText

// ──────────────────────────────────────────────────────────────────────────────
// AC-1: the three snippets, built from the client origin and the key
// ──────────────────────────────────────────────────────────────────────────────

describe('AC-1: the Key step shows the Claude Code, Codex and CLI snippets', () => {
  test('each snippet is connectSnippets(window.location.origin, key), rendered verbatim', async () => {
    const m = mountDialog({ keys: AGENT_READ })
    await reachKeyStep(m)

    const expected = connectSnippets(ORIGIN, API_KEY)
    expect(snippetText(m.app, 'claude')).toBe(expected.claudeCode)
    expect(snippetText(m.app, 'codex')).toBe(expected.codex)
    expect(snippetText(m.app, 'cli')).toBe(expected.cli)
    // The origin came from the browser, not from a constant: the snippet names the API's MCP route.
    expect(snippetText(m.app, 'claude')).toContain(`${ORIGIN}/api/mcp`)
  })

  test('the Codex snippet keeps its three config lines apart, and the CLI snippet its two exports', async () => {
    const m = mountDialog({ keys: AGENT_READ })
    await reachKeyStep(m)

    expect(snippetText(m.app, 'codex').split('\n')).toEqual([
      '[mcp_servers.koda]',
      `url = "${ORIGIN}/api/mcp"`,
      'bearer_token_env_var = "KODA_API_KEY"',
    ])
    expect(snippetText(m.app, 'cli').split('\n')).toEqual([
      // The bare origin: the CLI's generated paths already start with /api.
      `export KODA_API_URL=${ORIGIN}`,
      `export KODA_API_KEY=${API_KEY}`,
    ])
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC-2: each snippet has its own Copy
// ──────────────────────────────────────────────────────────────────────────────

const SNIPPET_KEYS = { claude: 'claudeCode', codex: 'codex', cli: 'cli' } as const

describe('AC-2: a snippet Copy writes exactly that snippet', () => {
  test.each(['claude', 'codex', 'cli'] as const)('the %s Copy writes that snippet and no other', async (id) => {
    const m = mountDialog({ keys: AGENT_READ })
    await reachKeyStep(m)
    const expected = connectSnippets(ORIGIN, API_KEY)[SNIPPET_KEYS[id]]

    call(byId(m.app, `create-agent-copy-${id}`), 'onClick')
    await flush()

    expect(clipboard().mock.calls).toEqual([[expected]])
  })

  test('the key Copy still writes the key, not a snippet', async () => {
    const m = mountDialog({ keys: AGENT_READ })
    await reachKeyStep(m)

    call(byId(m.app, 'create-agent-copy-key'), 'onClick')
    await flush()

    expect(clipboard().mock.calls).toEqual([[API_KEY]])
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC-3 / AC-4: the grant outcomes, named by project
// ──────────────────────────────────────────────────────────────────────────────

describe('AC-3: a failed grant names its project and the reason', () => {
  test('it renders "Could not add to Web: nope" on the Key step', async () => {
    const m = mountDialog({
      keys: PROJECT_KEYS,
      create: jest.fn(async () => createdAnswer([{ projectId: 'P1', kind: 'failed', message: 'nope' }])),
    })
    await reachKeyStep(m)

    expect(rawText(byId(m.app, 'create-agent-grant-failed'))).toContain('Could not add to Web: nope')
  })

  test('a bound grant says nothing at all', async () => {
    const m = mountDialog({
      keys: PROJECT_KEYS,
      create: jest.fn(async () => createdAnswer([{ projectId: 'P1', kind: 'bound' }])),
    })
    await reachKeyStep(m)

    // On the Key step (its snippets are rendered), a bound grant adds nothing to read.
    expect(allById(m.app, 'create-agent-snippet-claude')).toHaveLength(1)
    expect(allById(m.app, 'create-agent-grant-failed')).toHaveLength(0)
    expect(allById(m.app, 'create-agent-grant-pending')).toHaveLength(0)
  })
})

describe('AC-4: a pending grant says the project waits for approval', () => {
  test('it renders "Adding to Web waits for approval" on the Key step', async () => {
    const m = mountDialog({
      keys: PROJECT_KEYS,
      create: jest.fn(async () => createdAnswer([{ projectId: 'P1', kind: 'pending' }])),
    })
    await reachKeyStep(m)

    expect(rawText(byId(m.app, 'create-agent-grant-pending'))).toContain('Adding to Web waits for approval')
  })

  test('each outcome is listed once per project', async () => {
    const m = mountDialog({
      keys: PROJECT_KEYS,
      create: jest.fn(async () => createdAnswer([
        { projectId: 'P1', kind: 'failed', message: 'nope' },
        { projectId: 'P2', kind: 'pending' },
      ])),
    })
    await reachKeyStep(m)

    expect(m.app.find('li', byId(m.app, 'create-agent-grant-failed'))).toHaveLength(1)
    expect(m.app.find('li', byId(m.app, 'create-agent-grant-pending'))).toHaveLength(1)
    expect(rawText(byId(m.app, 'create-agent-grant-failed'))).toContain('Could not add to Web: nope')
    expect(rawText(byId(m.app, 'create-agent-grant-pending'))).toContain('Adding to Api waits for approval')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC-5 / AC-6: the first sign-in check is permission-gated
// ──────────────────────────────────────────────────────────────────────────────

describe('AC-5: a caller holding global agent.read polls the new account', () => {
  test('the dialog requests GET /agents/bot 5000 ms after the created answer', async () => {
    const m = mountDialog({ keys: AGENT_READ })
    await reachKeyStep(m)

    // Nothing yet: the first read is one interval after the Key step opened.
    expect(agentReads(m.api)).toEqual([])

    await tick(FIRST_SIGN_IN_POLL_MS)

    expect(agentReads(m.api)).toEqual(['/agents/bot'])
  })

  test('the poll keeps reading the account while it has not signed in', async () => {
    const m = mountDialog({ keys: AGENT_READ })
    await reachKeyStep(m)

    await tick(FIRST_SIGN_IN_POLL_MS * 3)

    expect(agentReads(m.api)).toEqual(['/agents/bot', '/agents/bot', '/agents/bot'])
  })
})

describe('AC-6: a caller without agent.read is told why the check is missing', () => {
  test('the Key step shows agents.connect.unavailable and requests no GET /agents/bot', async () => {
    const m = mountDialog({ keys: PROJECT_KEYS })
    await reachKeyStep(m)

    expect(rawText(byId(m.app, 'create-agent-signin-unavailable')))
      .toContain(enI18n().t('agents.connect.unavailable'))

    await tick(FIRST_SIGN_IN_POLL_MS * 4)

    expect(agentReads(m.api)).toEqual([])
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC-11 / AC-12: what the check renders
// ──────────────────────────────────────────────────────────────────────────────

describe('AC-11: waiting shows while no read has reported a sign-in', () => {
  test('the Key step shows "Waiting for the first sign-in…" with a spinner', async () => {
    const m = mountDialog({ keys: AGENT_READ })
    await reachKeyStep(m)

    const waiting = byId(m.app, 'create-agent-signin-waiting')
    expect(m.app.textOf(waiting)).toBe(enI18n().t('agents.connect.waiting'))
    expect(enI18n().t('agents.connect.waiting')).toBe('Waiting for the first sign-in…')
    const spinner = m.app.find('i', waiting).find((node) => String(node.props.class ?? '').includes('animate-spin'))
    expect(spinner).toBeDefined()
  })
})

describe('AC-12: a reported sign-in replaces the wait', () => {
  test('the Key step shows "Signed in" with the done dot once state is signedIn', async () => {
    const m = mountDialog({ keys: AGENT_READ, read: jest.fn(async () => ({ lastUsedAt: SIGNED_IN })) })
    await reachKeyStep(m)
    expect(allById(m.app, 'create-agent-signin-signed-in')).toHaveLength(0)

    await tick(FIRST_SIGN_IN_POLL_MS)

    const signedIn = byId(m.app, 'create-agent-signin-signed-in')
    expect(m.app.textOf(signedIn)).toBe(enI18n().t('agents.connect.signedIn'))
    expect(enI18n().t('agents.connect.signedIn')).toBe('Signed in')
    expect(m.app.textOf(signedIn)).not.toContain(enI18n().t('agents.connect.waiting'))
    const dot = m.app.find('span', signedIn).find((node) => String(node.props.class ?? '').includes('bg-status-done'))
    expect(dot).toBeDefined()
  })

  test('it stops reading once signed in', async () => {
    const m = mountDialog({ keys: AGENT_READ, read: jest.fn(async () => ({ lastUsedAt: SIGNED_IN })) })
    await reachKeyStep(m)
    await tick(FIRST_SIGN_IN_POLL_MS)

    await tick(FIRST_SIGN_IN_POLL_MS * 4)

    expect(agentReads(m.api)).toEqual(['/agents/bot'])
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// The bound (brief: `stopped` renders stillWaiting with a Check again button)
// ──────────────────────────────────────────────────────────────────────────────

describe('the bound: the Key step offers a manual check', () => {
  test('after the maximum it says No sign-in yet, and Check again polls once more 5000 ms later', async () => {
    const m = mountDialog({ keys: AGENT_READ })
    await reachKeyStep(m)

    await tick(FIRST_SIGN_IN_POLL_MS * FIRST_SIGN_IN_MAX_POLLS)

    expect(agentReads(m.api)).toHaveLength(FIRST_SIGN_IN_MAX_POLLS)
    const stopped = byId(m.app, 'create-agent-signin-stopped')
    expect(m.app.textOf(stopped)).toContain(enI18n().t('agents.connect.stillWaiting'))
    expect(allById(m.app, 'create-agent-signin-waiting')).toHaveLength(0)

    call(byId(m.app, 'create-agent-signin-again'), 'onClick')
    await flush()
    // A manual check starts a fresh wait, so the spinner is back before its first read.
    expect(allById(m.app, 'create-agent-signin-waiting')).toHaveLength(1)
    expect(agentReads(m.api)).toHaveLength(FIRST_SIGN_IN_MAX_POLLS)

    await tick(FIRST_SIGN_IN_POLL_MS)

    expect(agentReads(m.api)).toHaveLength(FIRST_SIGN_IN_MAX_POLLS + 1)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC-13: Done disposes the poll
// ──────────────────────────────────────────────────────────────────────────────

describe('AC-13: Done closes the dialog and stops the poll', () => {
  test('it emits created and requests no further GET /agents/bot', async () => {
    const m = mountDialog({ keys: AGENT_READ })
    await reachKeyStep(m)
    await tick(FIRST_SIGN_IN_POLL_MS)
    expect(agentReads(m.api)).toEqual(['/agents/bot'])

    const done = m.app.find('[data-stub="button"]', byId(m.app, 'create-agent-key-step'))
      .find((node) => m.app.textOf(node) === enI18n().t('common.done'))
    expect(done).toBeDefined()
    call(done as FakeNode, 'onClick')
    await flush()

    expect(m.app.emitted('created')).toHaveLength(1)
    expect(m.app.emitted('update:open')).toEqual([[false]])

    await tick(FIRST_SIGN_IN_POLL_MS * 6)

    expect(agentReads(m.api)).toEqual(['/agents/bot'])
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// An outstanding create: the one-time key decides who may dismiss or re-attempt
// ──────────────────────────────────────────────────────────────────────────────

/** A `create` whose answer the test chooses when to deliver, so "still outstanding" is reachable. */
function deferredCreate() {
  const queue: Array<{ resolve: (value: unknown) => void }> = []
  const create = jest.fn(() => new Promise((resolve) => { queue.push({ resolve }) }))
  return { create, queue }
}

/** Name → Next: the Projects step, where Create is the only write left. */
async function reachProjectsStep(m: Mount): Promise<void> {
  const inputs = m.app.find('input', form(m.app))
  call(inputs[0] as FakeNode, 'onInput', { target: { value: 'Bot' } })
  call(inputs[1] as FakeNode, 'onInput', { target: { value: 'bot' } })
  await flush()
  await submit(m.app)
  expect(form(m.app).props['data-step']).toBe('projects')
}

/**
 * Submits without waiting for the call to settle: with a deferred `create` the write is still
 * outstanding, which is exactly the state these cases assert from.
 */
async function startSubmit(m: Mount): Promise<void> {
  void (form(m.app).props.onSubmit as (event: Event) => Promise<void>)(
    { preventDefault: () => undefined } as unknown as Event).catch(() => undefined)
  await flush()
}

/** The Dialog's own close request — Escape, the overlay, a close button. */
function requestDialogClose(app: Mounted, open: boolean): void {
  const dialog = app.one('[data-stub="dialog"]') as FakeNode
  const handler = dialog.props['onUpdate:open'] as (value: boolean) => void
  handler(open)
}

/** The Key step's Done: the one control that acknowledges a shown key. */
async function clickDone(m: Mount): Promise<void> {
  const done = m.app.find('[data-stub="button"]', byId(m.app, 'create-agent-key-step'))
    .find((node) => m.app.textOf(node) === enI18n().t('common.done'))
  expect(done).toBeDefined()
  call(done as FakeNode, 'onClick')
  await flush()
}

describe('an outstanding create owns the dialog until its key is shown', () => {
  test('Cancel cannot dismiss it while the create is open, and the key still arrives', async () => {
    const { create, queue } = deferredCreate()
    const m = mountDialog({ keys: AGENT_READ, create })
    await reachProjectsStep(m)

    await startSubmit(m)
    expect(create).toHaveBeenCalledTimes(1)

    // Both exits are refused: the Cancel button reports it, and a close request is dropped.
    expect(byId(m.app, 'create-agent-cancel').props.disabled).toBe(true)
    call(byId(m.app, 'create-agent-cancel'), 'onClick')
    requestDialogClose(m.app, false)
    await flush()
    expect(m.app.emitted('update:open')).toEqual([])

    queue[0].resolve(createdAnswer())
    await flush()

    // The dialog is still open, on the Key step, with the key the answer carried.
    expect(byId(m.app, 'create-agent-api-key').props.value).toBe(API_KEY)
    expect(m.app.emitted('update:open')).toEqual([])
  })

  test('a key whose dialog was closed before it arrived is handed over on the next opening', async () => {
    const { create, queue } = deferredCreate()
    const m = mountDialog({ keys: AGENT_READ, create })
    await reachProjectsStep(m)
    await startSubmit(m)

    // The page can still close the dialog itself (prop-driven): the attempt is abandoned.
    m.app.setProps({ open: false })
    await flush()
    queue[0].resolve(createdAnswer())
    await flush()

    // Nothing is shown and nothing is polled while the dialog is closed.
    expect(allById(m.app, 'create-agent-key-step')).toHaveLength(0)
    expect(allById(m.app, 'create-agent-api-key')).toHaveLength(0)
    await tick(FIRST_SIGN_IN_POLL_MS * 3)
    expect(agentReads(m.api)).toEqual([])

    // Reopened, the key the close swallowed is offered instead of lost — and only then polled.
    m.app.setProps({ open: true })
    await flush()

    expect(byId(m.app, 'create-agent-api-key').props.value).toBe(API_KEY)
    expect(rawText(byId(m.app, 'create-agent-key-recovered'))).toBe(enI18n().t('agents.create.recovered'))
    expect(agentReads(m.api)).toEqual([])

    await tick(FIRST_SIGN_IN_POLL_MS)

    expect(agentReads(m.api)).toEqual(['/agents/bot'])
  })

  test('Done acknowledges a recovered key, so the next opening starts a new account', async () => {
    const { create, queue } = deferredCreate()
    const m = mountDialog({ keys: AGENT_READ, create })
    await reachProjectsStep(m)
    await startSubmit(m)
    m.app.setProps({ open: false })
    await flush()
    queue[0].resolve(createdAnswer())
    await flush()
    m.app.setProps({ open: true })
    await flush()
    expect(byId(m.app, 'create-agent-api-key').props.value).toBe(API_KEY)

    await clickDone(m)

    expect(m.app.emitted('created')).toHaveLength(1)
    m.app.setProps({ open: false })
    await flush()
    m.app.setProps({ open: true })
    await flush()

    // The acknowledged key is not offered a second time: the dialog is back at the Name step.
    expect(allById(m.app, 'create-agent-key-step')).toHaveLength(0)
    expect(form(m.app).props['data-step']).toBe('name')
    // Acknowledged means the poll for it is over too.
    await tick(FIRST_SIGN_IN_POLL_MS * 3)
    expect(agentReads(m.api)).toEqual([])
  })

  test('two abandoned keys are both kept: the latest shows first and the older follows after Done', async () => {
    const { create, queue } = deferredCreate()
    const m = mountDialog({ keys: AGENT_READ, create })

    // Attempt 1 is abandoned by a forced close, then attempt 2 the same way.
    await reachProjectsStep(m)
    await startSubmit(m)
    m.app.setProps({ open: false })
    await flush()
    m.app.setProps({ open: true })
    await flush()
    await reachProjectsStep(m)
    await startSubmit(m)
    m.app.setProps({ open: false })
    await flush()
    expect(create).toHaveBeenCalledTimes(2)

    queue[0].resolve(answerFor('koda_key_one', 'one'))
    await flush()
    queue[1].resolve(answerFor('koda_key_two', 'two'))
    await flush()

    // Nothing was written while closed; the latest key arrives first on reopening.
    m.app.setProps({ open: true })
    await flush()
    expect(byId(m.app, 'create-agent-api-key').props.value).toBe('koda_key_two')

    await clickDone(m)
    m.app.setProps({ open: false })
    await flush()
    m.app.setProps({ open: true })
    await flush()

    // The earlier account's key was kept as well, so it is still recoverable.
    expect(byId(m.app, 'create-agent-api-key').props.value).toBe('koda_key_one')
  })

  test('a key that arrives after the reopen is shown at once, without waiting for another opening', async () => {
    const { create, queue } = deferredCreate()
    const m = mountDialog({ keys: AGENT_READ, create })
    await reachProjectsStep(m)
    await startSubmit(m)
    m.app.setProps({ open: false })
    await flush()
    m.app.setProps({ open: true })
    await flush()
    expect(allById(m.app, 'create-agent-key-step')).toHaveLength(0)

    // The write was still outstanding when the dialog came back: its answer owns the screen now.
    queue[0].resolve(createdAnswer())
    await flush()

    expect(byId(m.app, 'create-agent-api-key').props.value).toBe(API_KEY)
    expect(allById(m.app, 'create-agent-key-recovered')).toHaveLength(1)
  })

  test('a key that arrives while a new name is being typed is kept, not pushed over the form', async () => {
    const { create, queue } = deferredCreate()
    const m = mountDialog({ keys: AGENT_READ, create })
    await reachProjectsStep(m)
    await startSubmit(m)
    m.app.setProps({ open: false })
    await flush()
    m.app.setProps({ open: true })
    await flush()
    const inputs = m.app.find('input', form(m.app))
    call(inputs[0] as FakeNode, 'onInput', { target: { value: 'Second' } })
    await flush()

    queue[0].resolve(createdAnswer())
    await flush()

    // The form is untouched, and the kept key is still there for the next opening.
    expect(allById(m.app, 'create-agent-key-step')).toHaveLength(0)
    expect(form(m.app).props['data-step']).toBe('name')
    m.app.setProps({ open: false })
    await flush()
    m.app.setProps({ open: true })
    await flush()
    expect(byId(m.app, 'create-agent-api-key').props.value).toBe(API_KEY)
  })

  test('an old answer cannot overwrite the key a newer attempt returned', async () => {
    const { create, queue } = deferredCreate()
    const m = mountDialog({ keys: AGENT_READ, create })
    await reachProjectsStep(m)
    await startSubmit(m)

    // Attempt 1 is abandoned by a forced close, then attempt 2 runs to a created answer.
    m.app.setProps({ open: false })
    await flush()
    m.app.setProps({ open: true })
    await flush()
    await reachProjectsStep(m)
    await startSubmit(m)
    expect(create).toHaveBeenCalledTimes(2)
    queue[1].resolve({ ...createdAnswer(), apiKey: 'koda_key_new', agent: { id: 'a2', slug: 'bot2', name: 'Bot 2' } })
    await flush()
    expect(byId(m.app, 'create-agent-api-key').props.value).toBe('koda_key_new')

    // The old attempt answers last: its key and slug belong to no visible attempt.
    queue[0].resolve(createdAnswer())
    await flush()

    expect(byId(m.app, 'create-agent-api-key').props.value).toBe('koda_key_new')
    await tick(FIRST_SIGN_IN_POLL_MS)

    // Only the newer account is polled.
    expect(agentReads(m.api)).toEqual(['/agents/bot2'])
  })
})
