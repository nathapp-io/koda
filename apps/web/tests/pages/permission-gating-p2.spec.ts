import { afterEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, defineComponent, h, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useField } from 'vee-validate'
import { loadSfc, loadSourceModule, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import type { ToastRecorder } from '../helpers/fleet-harness'
import { fakeAsyncData, resetAsyncCalls } from '../helpers/permission-nav'
import { inputStub, textareaStub, wizardComposableAliases, wizardProjectPermissions } from '../helpers/project-wizard-harness'
import { useProjectPermissions } from '~/composables/usePermissions'

/**
 * web-ux-p2-fixes US-006: permission-aware controls and the deleted-ticket snapshot.
 *
 * Every page/component here is mounted for real. Permission keys come from the REAL
 * `useProjectPermissions` composable: the only thing supplied is `$api.get('/me/permissions')`, so a
 * gate that still read a role boolean (or read nothing at all) fails, and the fixture is an actual
 * key list — `ticket.update`, `comment.create`, `project.update`, `project.delete`, `kb.optimize`.
 */

const g = globalThis as Record<string, unknown>

// ─────────────────────────────────────────────────────────────────────────────
// shared harness
// ─────────────────────────────────────────────────────────────────────────────

/** i18n with the real English copy, plus the `locale` ref the ticket components format dates with. */
function pageI18n(): Record<string, unknown> {
  return { ...enI18n(), locale: ref('en') }
}

interface RouteAnswer {
  /** The project-scope keys `/me/permissions?project=<slug>` answers. */
  project?: readonly string[]
  /** Any other GET the mounted surface makes, by path. */
  routes?: Record<string, unknown>
}

/** A `$api.get` that answers the permissions endpoint from the key list, and other paths from `routes`. */
function permissionsApi(answer: RouteAnswer): jest.Mock {
  return jest.fn(async (path: string, options?: { query?: Record<string, string> }) => {
    if (path === '/me/permissions') {
      const project = options?.query?.project
      return project === undefined
        ? { scope: 'global', projectSlug: null, keys: [] }
        : { scope: 'project', projectSlug: project, keys: [...(answer.project ?? [])] }
    }
    if (answer.routes && path in answer.routes) return answer.routes[path]
    return {}
  })
}

/** Installs the two Nuxt auto-imports the real permissions composable resolves at runtime. */
function installPermissionsRuntime(get: jest.Mock): void {
  g.useAsyncData = fakeAsyncData
  g.useApi = () => ({ $api: { get } })
}

/** Drains the fetch microtasks plus the Vue scheduler. */
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
}

/** A component the spec does not assert on: it renders nothing. */
function inert(name: string): ReturnType<typeof defineComponent> {
  return defineComponent({ name, setup: () => () => null })
}

const byTestId = (app: Mounted, testId: string): FakeNode | undefined =>
  app.find(`[data-testid="${testId}"]`)[0]

/** The first stubbed button whose own text is exactly `label`, optionally within `scope`. */
function buttonByText(app: Mounted, label: string, scope?: FakeNode): FakeNode | undefined {
  return app.find('[data-stub="button"]', scope).find(button => app.textOf(button) === label)
}

/** A comment row's own Edit button is not the ticket's: the ticket header is the `<header>` element. */
const headerButtons = (app: Mounted, label: string): FakeNode | undefined => buttonByText(app, label, app.one('header'))

/** Every node under the tree whose `to` or `href` names this path. */
function linkTo(app: Mounted, path: string): FakeNode[] {
  const found: FakeNode[] = []
  const walk = (node: FakeNode): void => {
    if (node.props.to === path || node.props.href === path) found.push(node)
    node.children.forEach(walk)
  }
  walk(app.root)
  return found
}

afterEach(() => {
  delete g.useAsyncData
  delete g.useApi
  delete g.window
  resetAsyncCalls()
})

// ─────────────────────────────────────────────────────────────────────────────
// AC-1 … AC-6 — pages/[project]/tickets/[ref].vue
// ─────────────────────────────────────────────────────────────────────────────

const TICKET: Record<string, unknown> = {
  id: 't1',
  ref: 'WEB-1',
  title: 'Fix login',
  description: 'The login form 500s',
  type: 'BUG',
  priority: 'HIGH',
  status: 'CREATED',
  createdAt: '2026-10-01T00:00:00.000Z',
  assignee: null,
  labels: [],
  links: [],
  allowedActions: [],
}

const COMMENT = {
  id: 'c1',
  body: 'Existing note',
  type: 'GENERAL',
  createdAt: '2026-10-02T00:00:00.000Z',
  authorUserId: 'u1',
}

/** Records the props the ticket page hands TicketProperties. */
const TicketPropertiesRecorder = defineComponent({
  name: 'StubTicketProperties',
  props: { readOnly: { type: Boolean, default: false } },
  setup(props) {
    return () => h('x-stub-stub', {
      'data-testid': 'ticket-properties',
      'data-read-only': props.readOnly === true ? 'true' : 'false',
    })
  },
})

/**
 * The comment form binds its editor through vee-validate's `componentField`; the stub in `uiStubs`
 * hands back an inert binding, so a spec that types a comment draft supplies a real field.
 */
const FormFieldStub = defineComponent({
  name: 'StubCommentFormField',
  props: { name: { type: String, required: true } },
  setup(props, { slots }) {
    const { value, handleChange, handleBlur } = useField<string>(() => props.name)
    return () => slots.default?.({
      componentField: {
        modelValue: value.value,
        'onUpdate:modelValue': handleChange,
        onBlur: handleBlur,
      },
    })
  },
})

/** Records the `canWork` flag the ticket page hands the Fleet runs card (the unlink control). */
const FleetRunsRecorder = defineComponent({
  name: 'StubTicketFleetRuns',
  props: { canWork: { type: Boolean, default: false } },
  setup(props) {
    return () => h('x-stub-stub', {
      'data-testid': 'ticket-fleet-runs',
      'data-can-work': props.canWork === true ? 'true' : 'false',
    })
  },
})

/** MarkdownEditor without the sanitizer stack (aliased): a textarea the spec can type into. */
const MarkdownEditorStub = defineComponent({
  name: 'StubMarkdownEditor',
  props: { modelValue: { type: String, default: '' } },
  emits: ['update:modelValue'],
  setup(props, { attrs, emit }) {
    return () => h('textarea', {
      ...attrs,
      'data-stub': 'markdown-editor',
      value: props.modelValue,
      onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLTextAreaElement).value),
    })
  },
})

interface TicketPage {
  app: Mounted
  toasts: ToastRecorder
  get: jest.Mock
  patch: jest.Mock
  /** Fires a live ticket event for the open ticket through the page's own handler. */
  fire: (action: string) => void
  /** Presses a key on the window, as the page's own keydown listener sees it. */
  press: (key: string) => void
}

function mountTicketPage(project: readonly string[]): TicketPage {
  const ticket = { ...TICKET }
  const get = permissionsApi({
    project,
    routes: {
      '/projects/web/tickets/WEB-1': ticket,
      '/projects/web/tickets/WEB-1/links': [],
      '/projects/web/tickets/WEB-1/comments': [COMMENT],
      '/projects/web/tickets/WEB-1/history': [],
      '/projects/web/tickets/WEB-1/watchers': { watching: false, count: 1 },
      '/projects/web/labels': [],
      '/projects/web/fleet/repos': { records: [] },
      '/projects/web/assignees': { items: [] },
    },
  })
  installPermissionsRuntime(get)

  const toasts = toastRecorder()
  const patch = jest.fn(async () => ({}))
  const $api = {
    get,
    post: jest.fn(async () => ({})),
    put: jest.fn(async () => ({ watching: true, count: 2 })),
    patch,
    delete: jest.fn(async () => ({})),
  }

  const handlers: { onEvent?: (event: Record<string, unknown>) => void } = {}
  const listeners: Array<(event: KeyboardEvent) => void> = []
  g.window = {
    addEventListener: (type: string, listener: (event: KeyboardEvent) => void) => {
      if (type === 'keydown') listeners.push(listener)
    },
    removeEventListener: (type: string, listener: (event: KeyboardEvent) => void) => {
      const at = listeners.indexOf(listener)
      if (at >= 0) listeners.splice(at, 1)
    },
  }

  const app = mountSfc(webFile('pages', '[project]', 'tickets', '[ref].vue'), {
    components: {
      ...uiStubs,
      FormField: FormFieldStub,
      // CommentThread resolves its editor through Nuxt's component directory (no explicit import).
      MarkdownEditor: MarkdownEditorStub,
      Select: uiStubs.Button,
      SelectTrigger: uiStubs.Button,
      SelectValue: uiStubs.Button,
      SelectContent: uiStubs.Button,
      SelectItem: uiStubs.Button,
    },
    alias: {
      '~/components/TicketProperties.vue': { __esModule: true, default: TicketPropertiesRecorder },
      '~/components/TicketFleetRuns.vue': { __esModule: true, default: FleetRunsRecorder },
      '~/components/MarkdownEditor.vue': { __esModule: true, default: MarkdownEditorStub },
      // The sanitizer is ESM-only and cannot load in Jest; its own rules are covered elsewhere.
      '~/lib/markdown': {
        renderMarkdownOrEscape: (markdown: string) => markdown,
        renderMarkdownWithoutImages: (markdown: string) => markdown,
      },
    },
    globals: {
      ref, computed, watch, nextTick, onMounted, onBeforeUnmount,
      useI18n: () => pageI18n(),
      useAppToast: () => toasts,
      useApi: () => ({ $api }),
      useAsyncData: fakeAsyncData,
      useNuxtData: () => ({ data: ref(null) }),
      useProjectEvents: (_slug: string, given: Record<string, unknown>) => { Object.assign(handlers, given) },
      useProjectPermissions,
      useRoute: () => ({ params: { project: 'web', ref: 'WEB-1' } }),
      useHead: () => undefined,
      useProjectMemberNames: () => ({ members: ref([]), load: async () => undefined, nameOf: () => 'Dana' }),
      useConfirm: () => ({ confirm: async () => true, settle: () => undefined, current: ref(null) }),
      navigateTo: jest.fn(async () => undefined),
    },
  })

  return {
    app,
    toasts,
    get,
    patch,
    fire: (action) => handlers.onEvent?.({
      id: `evt-${action}`,
      type: 'ticket',
      action,
      projectId: 'p1',
      ticketId: 't1',
      actorId: 'u1',
      at: '2026-10-03T00:00:00.000Z',
    }),
    press: (key) => {
      for (const listener of listeners) {
        listener({ key, target: { tagName: 'BODY' }, preventDefault: jest.fn() } as unknown as KeyboardEvent)
      }
    },
  }
}

/** The MarkdownEditor stub carrying this aria-label (the page holds more than one). */
function editor(app: Mounted, label: string): FakeNode | undefined {
  return app.find('[data-stub="markdown-editor"]').find(node => node.props['aria-label'] === label)
}

/**
 * Types into a stubbed control the way a keystroke does: the shadcn `Input`/`Textarea` stubs forward
 * `update:modelValue`, while the MarkdownEditor stub emits its value from the textarea's input event.
 */
async function typeInto(node: FakeNode | undefined, value: string): Promise<void> {
  expect(node).toBeDefined()
  const update = node?.props['onUpdate:modelValue'] as ((next: string) => void) | undefined
  const input = node?.props.onInput as ((event: { target: { value: string } }) => void) | undefined
  if (typeof update === 'function') update(value)
  else if (typeof input === 'function') input({ target: { value } })
  else throw new Error(`the control takes neither onUpdate:modelValue nor onInput: ${JSON.stringify(Object.keys(node?.props ?? {}))}`)
  await nextTick()
}

describe('US-006 AC-1: a ticket page without ticket.update offers no edit', () => {
  test('AC-1: Edit is not rendered and pressing E does not enter edit mode', async () => {
    const page = mountTicketPage([])
    await settle()

    expect(headerButtons(page.app, 'Edit')).toBeUndefined()
    page.press('E')
    await nextTick()
    expect(byTestId(page.app, 'ticket-title-input')).toBeUndefined()
    page.app.unmount()
  })
})

describe('US-006 AC-2: a ticket page with ticket.update keeps its edit', () => {
  test('AC-2: Edit is rendered and pressing E enters edit mode', async () => {
    const page = mountTicketPage(['ticket.update'])
    await settle()

    expect(headerButtons(page.app, 'Edit')).toBeDefined()
    page.press('E')
    await nextTick()
    expect(byTestId(page.app, 'ticket-title-input')).toBeDefined()
    page.app.unmount()
  })
})

describe('US-006 AC-3: the new comment composer follows comment.create', () => {
  test('AC-3: without comment.create the composer is not rendered and the history stays', async () => {
    const page = mountTicketPage([])
    await settle()

    expect(buttonByText(page.app, 'Add Comment')).toBeUndefined()
    expect(page.app.find('[data-stub="markdown-editor"]')).toHaveLength(0)
    // Withdrawing the composer never hides the comment history.
    const body = byTestId(page.app, 'comment-body')
    expect(body).toBeDefined()
    expect(String(body?.props.innerHTML)).toContain('Existing note')
    page.app.unmount()
  })

  test('AC-3 (control): with comment.create the composer is rendered alongside the history', async () => {
    const page = mountTicketPage(['comment.create'])
    await settle()

    expect(buttonByText(page.app, 'Add Comment')).toBeDefined()
    expect(byTestId(page.app, 'comment-body')).toBeDefined()
    page.app.unmount()
  })
})

describe('US-006 AC-4: a deleted ticket says it is a read-only copy and links back to the board', () => {
  test('AC-4: the notice carries the read-only copy and a Back to board link', async () => {
    const page = mountTicketPage(['ticket.update', 'comment.create'])
    await settle()

    page.fire('deleted')
    await nextTick()

    const notice = byTestId(page.app, 'ticket-deleted-notice')
    expect(notice).toBeDefined()
    expect(page.app.textOf(notice as FakeNode)).toContain('This ticket was deleted. You are viewing a read-only copy.')
    const board = linkTo(page.app, '/web')
    expect(board).toHaveLength(1)
    expect(page.app.textOf(board[0] as FakeNode)).toBe('Back to board')
    page.app.unmount()
  })
})

describe('US-006 AC-5: a deleted ticket withdraws every write path', () => {
  test('AC-5: Edit, the composer and the watch control are gone and E does not enter edit mode', async () => {
    const page = mountTicketPage(['ticket.update', 'comment.create', 'ticket.assign', 'ticket.delete'])
    await settle()

    // Before the deletion event the controls this AC withdraws are on screen.
    expect(headerButtons(page.app, 'Edit')).toBeDefined()
    expect(buttonByText(page.app, 'Add Comment')).toBeDefined()
    expect(byTestId(page.app, 'ticket-watch-toggle')).toBeDefined()

    page.fire('deleted')
    await settle()

    expect(headerButtons(page.app, 'Edit')).toBeUndefined()
    expect(buttonByText(page.app, 'Add Comment')).toBeUndefined()
    expect(page.app.find('[data-stub="markdown-editor"]')).toHaveLength(0)
    expect(byTestId(page.app, 'ticket-watch-toggle')).toBeUndefined()
    // Property writes are withdrawn with the rest.
    expect(byTestId(page.app, 'ticket-properties')?.props['data-read-only']).toBe('true')
    page.press('E')
    await nextTick()
    expect(byTestId(page.app, 'ticket-title-input')).toBeUndefined()
    page.app.unmount()
  })
})

describe('US-006 AC-6: a deletion during an edit keeps the draft as read-only text', () => {
  test('AC-6: the unsaved title stays visible as text and Save is gone', async () => {
    const page = mountTicketPage(['ticket.update'])
    await settle()

    page.press('E')
    await nextTick()
    await typeInto(byTestId(page.app, 'ticket-title-input'), 'Unsent title')
    // The description draft is kept as well.
    await typeInto(editor(page.app, 'Description'), 'Unsent description')

    page.fire('deleted')
    await settle()

    expect(byTestId(page.app, 'ticket-title-input')).toBeUndefined()
    expect(page.app.find('[data-stub="markdown-editor"]')).toHaveLength(0)
    expect(page.app.textOf(page.app.one('h1') as FakeNode)).toBe('Unsent title')
    // The description body renders through v-html, so its copy is the node's HTML.
    expect(String(byTestId(page.app, 'ticket-description-body')?.props.innerHTML)).toContain('Unsent description')
    expect(headerButtons(page.app, 'Save')).toBeUndefined()
    expect(headerButtons(page.app, 'Cancel')).toBeUndefined()
    page.app.unmount()
  })

  test('a comment draft typed before the deletion stays readable and copyable', async () => {
    const page = mountTicketPage(['comment.create'])
    await settle()

    await typeInto(editor(page.app, 'Comment'), 'Draft comment')
    page.fire('deleted')
    await settle()
    await settle()

    expect(buttonByText(page.app, 'Add Comment')).toBeUndefined()
    const draft = page.app.one('[data-testid="comment-draft-readonly"]') as FakeNode
    expect(draft).toBeDefined()
    expect(page.app.textOf(draft)).toContain('Draft comment')
    page.app.unmount()
  })

  test('a comment edit that was open when the ticket was deleted becomes read-only text with no Save', async () => {
    const page = mountTicketPage(['ticket.update', 'comment.create'])
    await settle()

    // The comment row's own Edit button, not the ticket header's.
    const row = page.app.one(`[data-feed-item="${COMMENT.id}"]`) as FakeNode
    expect(row).toBeDefined()
    const edit = buttonByText(page.app, 'Edit', row)
    expect(edit).toBeDefined()
    ;(edit?.props.onClick as () => void)()
    await nextTick()

    // The editor the edit opened is the first of the two 'Comment' editors (the composer follows it).
    await typeInto(editor(page.app, 'Comment'), 'Unsent comment edit')
    expect(buttonByText(page.app, 'Save')).toBeDefined()

    page.fire('deleted')
    await settle()

    // Save and the editor are gone; the draft stays readable and copyable as plain text.
    expect(page.app.find('[data-stub="markdown-editor"]')).toHaveLength(0)
    expect(buttonByText(page.app, 'Save')).toBeUndefined()
    const draft = page.app.one('[data-testid="comment-edit-draft-readonly"]') as FakeNode
    expect(draft).toBeDefined()
    expect(page.app.textOf(draft)).toContain('Unsent comment edit')
    page.app.unmount()
  })
})

describe('fix round 1 F1: the fleet-run unlink is a write on the ticket', () => {
  test('F1: after a deleted live event the Fleet runs card is handed can-work false', async () => {
    const page = mountTicketPage(['fleet.ticket-job.unlink'])
    await settle()

    expect(byTestId(page.app, 'ticket-fleet-runs')?.props['data-can-work']).toBe('true')

    page.fire('deleted')
    await settle()

    expect(byTestId(page.app, 'ticket-fleet-runs')?.props['data-can-work']).toBe('false')
    page.app.unmount()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// AC-7 … AC-9, AC-12 — pages/[project]/settings.vue
// ─────────────────────────────────────────────────────────────────────────────

const PROJECT = {
  id: 'p1',
  name: 'Web',
  slug: 'web',
  key: 'WEB',
  description: 'A project',
  brief: 'Old',
  webEnabled: false,
  webSearchBackend: null,
  webSearchBaseUrl: null,
}

interface SettingsPage {
  app: Mounted
  toasts: ToastRecorder
  patch: jest.Mock
  get: jest.Mock
}

function mountSettings(project: readonly string[], patch?: jest.Mock): SettingsPage {
  const get = permissionsApi({ project, routes: { '/projects/web': PROJECT, '/projects/web/vcs': {} } })
  installPermissionsRuntime(get)
  const toasts = toastRecorder()
  const patchMock = patch ?? jest.fn(async () => ({}))
  const $api = {
    get,
    patch: patchMock,
    post: jest.fn(async () => ({})),
    put: jest.fn(async () => ({})),
    delete: jest.fn(async () => ({})),
  }
  const globals = {
    ref, computed, watch, nextTick, onMounted, onBeforeUnmount,
    useI18n: () => pageI18n(),
    useAppToast: () => toasts,
    useApi: () => ({ $api }),
    useAsyncData: fakeAsyncData,
    useProjectPermissions,
    useRoute: () => ({ params: { project: 'web' }, query: {} }),
    useRouter: () => ({ replace: async () => undefined, push: async () => undefined }),
    navigateTo: jest.fn(async () => undefined),
    useConfirm: () => ({ confirm: async () => true, settle: () => undefined, current: ref(null) }),
  }
  const app = mountSfc(webFile('pages', '[project]', 'settings.vue'), {
    components: {
      ...uiStubs,
      // SettingsProjectCard is a Nuxt auto-import (not imported by the page), so the page's real
      // component registry entry has to be the real card — it is what these ACs assert on.
      SettingsProjectCard: loadSfc(webFile('components', 'SettingsProjectCard.vue'), globals),
      // The General and Danger zone cards are the components under test here; every other tab's
      // panel is irrelevant to these ACs.
      ProjectMembersPanel: inert('StubProjectMembersPanel'),
      ProjectInvitesPanel: inert('StubProjectInvitesPanel'),
      SettingsProviderKeysCard: inert('StubProviderKeysCard'),
      SettingsMemoryCard: inert('StubMemoryCard'),
      SettingsVcsCard: inert('StubVcsCard'),
      ProjectSkillsPanel: inert('StubProjectSkillsPanel'),
      SettingsKnowledgeCard: inert('StubKnowledgeCard'),
    },
    alias: {
      '~/components/SettingsWebCard.vue': { __esModule: true, default: inert('StubSettingsWebCard') },
      '~/components/SettingsDispatchCard.vue': { __esModule: true, default: inert('StubSettingsDispatchCard') },
      '~/components/SettingsMcpCard.vue': { __esModule: true, default: inert('StubSettingsMcpCard') },
    },
    globals,
  })
  return { app, toasts, patch: patchMock, get }
}

describe('US-006 AC-7: the General settings save follows project.update', () => {
  test('AC-7: without project.update Save is disabled and the card says why', async () => {
    const page = mountSettings([])
    await settle()

    const save = buttonByText(page.app, 'Save Project')
    expect(save).toBeDefined()
    expect(save?.props.disabled).toBe(true)
    expect(page.app.text()).toContain('You do not have permission to change this')
    page.app.unmount()
  })
})

describe('US-006 AC-8: Delete project follows project.delete', () => {
  test('AC-8: without project.delete the Delete project button is not rendered', async () => {
    const page = mountSettings(['project.update'])
    await settle()

    expect(byTestId(page.app, 'project-delete')).toBeUndefined()
    expect(page.app.text()).not.toContain('Delete Project')
    page.app.unmount()
  })
})

describe('US-006 AC-9: with both grants the settings page offers both writes', () => {
  test('AC-9: Save is enabled and Delete project is rendered', async () => {
    const page = mountSettings(['project.update', 'project.delete'])
    await settle()

    const save = buttonByText(page.app, 'Save Project')
    expect(save).toBeDefined()
    expect(save?.props.disabled).toBe(false)
    expect(byTestId(page.app, 'project-delete')).toBeDefined()
    expect(page.app.text()).not.toContain('You do not have permission to change this')
    page.app.unmount()
  })
})

describe('US-006 AC-12: a refused project PATCH still surfaces the API error', () => {
  test('AC-12: useAppToast().error receives extractApiError of the refusal', async () => {
    const patch = jest.fn(async () => {
      throw { data: { ret: 40003, message: 'You may not update this project' }, status: 403 }
    })
    const page = mountSettings(['project.update', 'project.delete'], patch)
    await settle()

    await typeInto(page.app.one('[data-stub="input"]'), 'Renamed web')
    const form = page.app.one('form')
    expect(form).toBeDefined()
    await (form?.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined })
    await settle()

    expect(patch).toHaveBeenCalledTimes(1)
    expect(patch.mock.calls[0][0]).toBe('/projects/web')
    expect(page.toasts.errors).toEqual(['You may not update this project'])
    page.app.unmount()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// AC-10 — pages/[project]/kb.vue
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The page's own `~/composables/useApi` module, loaded through the same harness that compiles the
 * page: an `ApiError` built from the spec's Jest import would be a different class object and
 * `instanceof` in the page would never match it.
 */
const pageApiModule = loadSourceModule(webFile('composables', 'useApi.ts'))

interface KbPage {
  app: Mounted
  toasts: ToastRecorder
  post: jest.Mock
}

function mountKb(project: readonly string[], post: jest.Mock = jest.fn(async () => ({}))): KbPage {
  const get = permissionsApi({
    project,
    routes: { '/projects/web/kb/documents': { items: [] } },
  })
  installPermissionsRuntime(get)
  const toasts = toastRecorder()
  const app = mountSfc(webFile('pages', '[project]', 'kb.vue'), {
    components: {
      ...uiStubs,
      KbAddDocumentDialog: inert('StubKbAddDocumentDialog'),
      KbResultCard: inert('StubKbResultCard'),
      KbVerdictBanner: inert('StubKbVerdictBanner'),
    },
    alias: { '~/composables/useApi': pageApiModule },
    globals: {
      ref, computed, watch, nextTick, onMounted, onBeforeUnmount,
      useI18n: () => pageI18n(),
      useAppToast: () => toasts,
      useApi: () => ({ $api: { get, post, delete: jest.fn(async () => undefined) } }),
      useAsyncData: fakeAsyncData,
      useProjectPermissions,
      useRoute: () => ({ params: { project: 'web' } }),
      useConfirm: () => ({ confirm: async () => true, settle: () => undefined, current: ref(null) }),
    },
  })
  return { app, toasts, post }
}

const optimizeButtons = (app: Mounted): FakeNode[] =>
  app.find('[data-stub="button"]').filter(button => app.textOf(button) === 'Optimize')

describe('US-006 AC-10: KB Optimize follows kb.optimize', () => {
  test('AC-10: without kb.optimize every Optimize is disabled and the page says why', async () => {
    const { app } = mountKb([])
    await settle()

    const buttons = optimizeButtons(app)
    expect(buttons.length).toBeGreaterThan(0)
    for (const button of buttons) expect(button.props.disabled).toBe(true)
    expect(app.text()).toContain('You do not have permission to change this')
    app.unmount()
  })

  test('AC-10 (control): with kb.optimize Optimize is enabled and no reason is shown', async () => {
    const { app } = mountKb(['kb.optimize'])
    await settle()

    const buttons = optimizeButtons(app)
    expect(buttons.length).toBeGreaterThan(0)
    for (const button of buttons) expect(button.props.disabled).toBe(false)
    expect(app.text()).not.toContain('You do not have permission to change this')
    app.unmount()
  })
})

describe('fix round 1 F2: a refused Optimize surfaces the API error, not a canned line', () => {
  test('F2: a 403 ApiError from /kb/optimize is toasted through extractApiError', async () => {
    const Refusal = pageApiModule.ApiError as new (code: number, message: string, errors?: unknown, status?: number) => Error
    const refusal = new Refusal(403, 'Optimize was refused by the API', undefined, 403)
    const post = jest.fn(async () => { throw refusal })
    const { app, toasts } = mountKb(['kb.optimize'], post)
    await settle()

    const button = optimizeButtons(app)[0]
    expect(button).toBeDefined()
    await (button?.props.onClick as () => Promise<void>)()
    await settle()

    expect(post).toHaveBeenCalledWith('/projects/web/kb/optimize')
    expect(toasts.errors).toEqual(['Optimize was refused by the API'])
    app.unmount()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// AC-11 — pages/projects/new.vue
// ─────────────────────────────────────────────────────────────────────────────

function mountWizard(): Mounted {
  const createProject = { has: (key: string) => key === 'project.create', hasOwn: (key: string) => key === 'project.create' }
  return mountSfc(webFile('pages', 'projects', 'new.vue'), {
    globals: {
      useRoute: () => ({ query: {} }),
      useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
      useI18n: () => enI18n(),
      useGlobalPermissions: () => ({ permissions: { value: createProject } }),
      useProjectPermissionsFor: () => wizardProjectPermissions(['fleet.repo.read']),
      definePageMeta: () => undefined,
    },
    components: {
      Input: inputStub(),
      Textarea: textareaStub(),
      Button: { template: '<button><slot /></button>' },
      PageHeader: { props: ['title'], template: '<header>{{ title }}</header>' },
      ErrorState: { template: '<div />' },
    },
    alias: wizardComposableAliases(),
  })
}

describe('US-006 AC-11: wizard steps after Basics wait for the project', () => {
  test('AC-11: the later steps are aria-disabled items carrying the reason, not buttons', () => {
    const app = mountWizard()

    const items = app.find('li')
    expect(items).toHaveLength(4)
    const locked = items.slice(1)
    expect(locked).toHaveLength(3)
    for (const item of locked) {
      const marker = app.find('[aria-disabled="true"]', item)[0]
      expect(marker).toBeDefined()
      expect(app.find('button', item)).toHaveLength(0)
    }
    expect(app.text()).toContain('Create the project first')
    app.unmount()
  })
})
