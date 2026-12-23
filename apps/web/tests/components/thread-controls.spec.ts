import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, i18nStub, uiStubs } from '../helpers/fleet-harness'
import type { SessionLabel, ThreadWorktreeDto } from '~/lib/thread-types'

/**
 * US-007 AC8-AC11: components/fleet/threads/ThreadControls.vue — the creator's session
 * controls and the manager's archive action.
 *
 * Component contract (web context §4.62): props `isCreator`, `canManage`,
 * `sessionLabel: SessionLabel` and `archived: boolean`; emits `endSession`,
 * `raiseCap(value: number)` and `archive`. End session is the creator's while the
 * session is live, Raise cap is the creator's (a dialog validating the cap rule), and
 * Archive is the creator's or a project manager's (not shown once archived). A viewer
 * who is neither gets none of the three.
 *
 * Controls are reached by their rendered i18n key text (the key-returning `i18nStub`),
 * exactly how the fleet component specs find their buttons. The Raise cap flow is
 * driven through the dialog: trigger click, type 8 into the dialog input, confirm.
 */

const controlsFile = webFile('components', 'fleet', 'threads', 'ThreadControls.vue')

interface ControlsProps {
  isCreator?: boolean
  canManage?: boolean
  sessionLabel?: SessionLabel
  archived?: boolean
  maxCostUsd?: string
  /** worktree-cleanup US-009: the thread's worktrees, as the page hands them to the archive dialog. */
  worktrees?: ThreadWorktreeDto[]
  /** worktree-cleanup US-009: the page's reopen token after a 409 `threads.archiveUnpublished`. */
  archiveReopen?: number
  variant?: 'row' | 'menu'
  canMove?: boolean
  /** The translator a test asserts rendered copy with (`enI18n()` — the real English strings). */
  i18n?: () => { t: (key: string, named?: Record<string, unknown>) => string; te: (key: string) => boolean }
}

const menuContextKey = Symbol('thread-controls-menu')
const menuAwareDropdownStubs: Record<string, unknown> = {
  DropdownMenu: Vue.defineComponent({
    setup(_props, { slots }) {
      const open = Vue.ref(false)
      Vue.provide(menuContextKey, open)
      return () => Vue.h('x-menu-root', slots.default?.())
    },
  }),
  DropdownMenuTrigger: Vue.defineComponent({
    setup(_props, { slots }) {
      const open = Vue.inject<{ value: boolean }>(menuContextKey)
      return () => {
        const trigger = slots.default?.()[0]
        return trigger ? Vue.cloneVNode(trigger, { onClick: () => { if (open) open.value = true } }) : null
      }
    },
  }),
  DropdownMenuContent: Vue.defineComponent({
    setup(_props, { slots }) {
      const open = Vue.inject<{ value: boolean }>(menuContextKey)
      return () => open?.value ? Vue.h('x-menu-content', slots.default?.()) : null
    },
  }),
}

const mountControls = (over: ControlsProps = {}, menuAware = false): Mounted =>
  mountSfc(controlsFile, {
    props: {
      isCreator: over.isCreator ?? false,
      canManage: over.canManage ?? false,
      sessionLabel: over.sessionLabel ?? 'live',
      archived: over.archived ?? false,
      maxCostUsd: over.maxCostUsd ?? '5',
      ...(over.worktrees === undefined ? {} : { worktrees: over.worktrees }),
      ...(over.archiveReopen === undefined ? {} : { archiveReopen: over.archiveReopen }),
      ...(over.variant === undefined ? {} : { variant: over.variant }),
      ...(over.canMove === undefined ? {} : { canMove: over.canMove }),
    },
    components: menuAware ? { ...uiStubs, ...menuAwareDropdownStubs } : uiStubs,
    globals: { useI18n: over.i18n ?? (() => i18nStub()) },
  })

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
}

/** The first interactive (onClick) element whose rendered text contains `key`. */
function actionButton(app: Mounted, key: string): FakeNode | undefined {
  const found: FakeNode[] = []
  const walk = (node: FakeNode): void => {
    if (typeof node.props.onClick === 'function' && app.textOf(node).includes(key)) found.push(node)
    node.children.forEach(walk)
  }
  walk(app.root)
  return found[0]
}

function click(node: FakeNode): void {
  (node.props.onClick as () => void)()
}

/** The first visible text field in the tree (the cap dialog input), shadcn stub or native. */
function textField(app: Mounted): FakeNode | undefined {
  return app.one('[data-stub="input"]') ?? app.one('input') ?? app.one('[data-stub="textarea"]')
}

const END = 'fleet.threads.controls.endSession'
const RAISE = 'fleet.threads.controls.raiseCap'
const ARCHIVE = 'fleet.threads.controls.archive'

describe('US-007 AC8-AC11: ThreadControls', () => {
  test('AC8: for the creator of a live session, clicking End session emits endSession', async () => {
    const app = mountControls({ isCreator: true, sessionLabel: 'live' })

    const end = actionButton(app, END)
    expect(end).toBeDefined()
    if (end === undefined) {
      app.unmount()
      return
    }
    click(end)
    await settle()

    expect(app.emitted('endSession')).toEqual([[]])
    app.unmount()
  })

  test('AC9: a viewer who is neither creator nor project manager sees no End session, Raise cap or Archive control', () => {
    const app = mountControls({ isCreator: false, canManage: false, sessionLabel: 'live' })

    expect(actionButton(app, END)).toBeUndefined()
    expect(actionButton(app, RAISE)).toBeUndefined()
    expect(actionButton(app, ARCHIVE)).toBeUndefined()
    app.unmount()
  })

  test('AC10: a project manager who is not the creator sees Archive but not the creator-only controls', () => {
    const app = mountControls({ isCreator: false, canManage: true, sessionLabel: 'live' })

    expect(actionButton(app, ARCHIVE)).toBeDefined()
    expect(actionButton(app, END)).toBeUndefined()
    expect(actionButton(app, RAISE)).toBeUndefined()
    app.unmount()
  })

  test('AC-1: Raise cap is hidden when archived and visible when active', () => {
    const archived = mountControls({ isCreator: true, archived: true, maxCostUsd: '0.5' })
    expect(actionButton(archived, RAISE)).toBeUndefined()
    archived.unmount()
    const active = mountControls({ isCreator: true, archived: false, maxCostUsd: '0.5' })
    expect(actionButton(active, RAISE)).toBeDefined()
    active.unmount()
  })

  test('AC-2 and AC-10: prefills current cap without emitting until confirmation', async () => {
    const app = mountControls({ isCreator: true, maxCostUsd: '0.5' })
    const raise = actionButton(app, RAISE)
    expect(raise).toBeDefined()
    if (raise === undefined) {
      app.unmount()
      return
    }
    click(raise)
    await settle()
    const input = textField(app)
    expect(input?.props['model-value']).toBe('0.5')
    expect(app.emitted('raiseCap')).toEqual([])
    const confirm = actionButton(app, 'fleet.threads.controls.confirm')
    expect(confirm).toBeDefined()
    if (confirm === undefined) {
      app.unmount()
      return
    }
    click(confirm)
    await settle()
    expect(app.emitted('raiseCap')).toEqual([[0.5]])
    app.unmount()
  })

  test('AC-3: invalid prefilled cap keeps dialog open and emits nothing', async () => {
    const app = mountControls({ isCreator: true, maxCostUsd: '0.00001' })
    const raise = actionButton(app, RAISE)
    expect(raise).toBeDefined()
    if (raise === undefined) {
      app.unmount()
      return
    }
    click(raise)
    await settle()
    const confirm = actionButton(app, 'fleet.threads.controls.confirm')
    expect(confirm).toBeDefined()
    if (confirm === undefined) {
      app.unmount()
      return
    }
    click(confirm)
    await settle()
    expect(app.emitted('raiseCap')).toEqual([])
    expect(textField(app)).toBeDefined()
    app.unmount()
  })

  test('AC11: confirming the Raise cap dialog with 8 emits raiseCap with the number 8', async () => {
    const app = mountControls({ isCreator: true, sessionLabel: 'live' })

    const raise = actionButton(app, RAISE)
    expect(raise).toBeDefined()
    if (raise === undefined) {
      app.unmount()
      return
    }
    click(raise)
    await settle()

    const input = textField(app)
    expect(input).toBeDefined()
    if (input === undefined) {
      app.unmount()
      return
    }
    const onInput = input.props.onInput
    const onUpdate = input.props['onUpdate:modelValue']
    if (typeof onInput === 'function') {
      (onInput as (event: { target: { value: string } }) => void)({ target: { value: '8' } })
    } else if (typeof onUpdate === 'function') {
      (onUpdate as (value: string) => void)('8')
    }

    const confirm = actionButton(app, 'fleet.threads.controls.confirm') ?? actionButton(app, 'common.confirm')
    expect(confirm).toBeDefined()
    if (confirm === undefined) {
      app.unmount()
      return
    }
    click(confirm)
    await settle()

    expect(app.emitted('raiseCap')).toEqual([[8]])
    app.unmount()
  })
})

describe('US-009: ThreadControls menu variant', () => {
  test('AC-1: creator of an active thread sees the thread-more trigger', () => {
    const app = mountControls({ variant: 'menu', isCreator: true, archived: false })
    expect(app.one('[data-testid="thread-more"]')).toBeDefined()
    app.unmount()
  })

  test('AC-2 and AC-3: opening thread-more reveals the cap and archive items', async () => {
    const app = mountControls({ variant: 'menu', isCreator: true, archived: false }, true)
    const trigger = app.one('[data-testid="thread-more"]')
    expect(trigger).toBeDefined()
    expect(app.one('[data-testid="thread-raise-cap"]')).toBeUndefined()
    expect(app.one('[data-testid="thread-archive"]')).toBeUndefined()
    if (trigger) click(trigger)
    await settle()
    expect(app.one('[data-testid="thread-raise-cap"]')).toBeDefined()
    expect(app.one('[data-testid="thread-archive"]')).toBeDefined()
    app.unmount()
  })

  test('the menu Archive item opens the existing archive confirmation', async () => {
    const app = mountControls({ variant: 'menu', isCreator: true })
    const archive = app.one('[data-testid="thread-archive"]')
    expect(archive).toBeDefined()
    if (archive) click(archive)
    await settle()
    expect(app.text()).toContain('fleet.threads.controls.archiveTitle')
    app.unmount()
  })

  test('AC-4 and AC-5: canMove adds a menu item that emits move', () => {
    const app = mountControls({ variant: 'menu', isCreator: true, canMove: true })
    const move = app.one('[data-testid="thread-move"]')
    expect(move).toBeDefined()
    if (move) click(move)
    expect(app.emitted('move')).toEqual([[]])
    app.unmount()
  })

  test('AC-6: the menu variant never renders End session', () => {
    const app = mountControls({ variant: 'menu', isCreator: true, sessionLabel: 'live' })
    expect(app.one('[data-testid="thread-end-session"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-7: a viewer has no trigger while a manager with Archive permission does', () => {
    const manager = mountControls({ variant: 'menu', isCreator: false, canManage: true, canMove: false })
    expect(manager.one('[data-testid="thread-more"]')).toBeDefined()
    manager.unmount()

    const viewer = mountControls({ variant: 'menu', isCreator: false, canManage: false, canMove: false })
    expect(viewer.one('[data-testid="thread-more"]')).toBeUndefined()
    viewer.unmount()
  })

  test('AC-8: choosing Raise cap opens the dialog prefilled from maxCostUsd', async () => {
    const app = mountControls({ variant: 'menu', isCreator: true, maxCostUsd: '2.75' })
    const raise = app.one('[data-testid="thread-raise-cap"]')
    const menuContent = app.one('[data-stub="dropdown-menu-content"]')
    expect(raise).toBeDefined()
    expect(menuContent).toBeDefined()
    if (raise) click(raise)
    await settle()
    expect(textField(app)?.props['model-value']).toBe('2.75')
    app.unmount()
  })

  test('AC-9: exposed openCap opens the cap dialog', async () => {
    const app = mountControls({ variant: 'menu', isCreator: true })
    const openCap = app.instance()?.expose?.openCap
    expect(typeof openCap).toBe('function')
    if (typeof openCap === 'function') openCap()
    await settle()
    expect(textField(app)).toBeDefined()
    app.unmount()
  })

  test('AC-10: omitted variant preserves the three row controls', () => {
    const app = mountControls({ isCreator: true, sessionLabel: 'live' })
    expect(app.one('[data-testid="thread-end-session"]')).toBeDefined()
    expect(app.one('[data-testid="thread-raise-cap"]')).toBeDefined()
    expect(app.one('[data-testid="thread-archive"]')).toBeDefined()
    app.unmount()
  })

  test('AC-11 and US-010 AC-14: every thread header key is non-empty in both locales', () => {
    const en = JSON.parse(readFileSync(join(__dirname, '../../i18n/locales/en.json'), 'utf8')) as { fleet: { threads: { header: Record<string, string> } } }
    const zh = JSON.parse(readFileSync(join(__dirname, '../../i18n/locales/zh.json'), 'utf8')) as { fleet: { threads: { header: Record<string, string> } } }
    const enHeader = en.fleet.threads.header
    const zhHeader = zh.fleet.threads.header
    expect(Object.keys(zhHeader).sort()).toEqual(Object.keys(enHeader).sort())
    for (const key of Object.keys(enHeader)) {
      expect(enHeader[key].trim().length).toBeGreaterThan(0)
      expect(zhHeader[key].trim().length).toBeGreaterThan(0)
    }
  })
})

test('R3-26: the raise control and its dialog name the thread spending cap', () => {
  const en = JSON.parse(readFileSync(join(__dirname, '../../i18n/locales/en.json'), 'utf8')) as { fleet: { threads: { controls: Record<string, string> } } }
  expect(en.fleet.threads.controls.raiseCap).toBe('Raise spending cap')
  expect(en.fleet.threads.controls.raiseCapTitle).toBe('Raise the thread spending cap')
})

/**
 * worktree-cleanup US-009: the archive dialog names the thread's unpublished worktrees and asks for an explicit
 * "Archive anyway" confirmation when there are any. The brief's contract: the dialog lists each unpublished
 * worktree's repository with its count of unpublished files, its confirm reads "Archive anyway" and emits
 * `archive` with `{ force: true }`; the ordinary confirmation keeps its existing copy and emits `{ force: false }`.
 */
const unpublishedWorktree = (over: Partial<ThreadWorktreeDto> = {}): ThreadWorktreeDto => ({
  id: 'tw1',
  threadId: 'th1',
  repoId: 'r1',
  repo: 'owner/r1',
  feature: 'f',
  baseRef: 'main',
  specPath: '.nax/features/f/spec.md',
  writtenPaths: [],
  publishedSha: null, mocksAhead: false, mockSkipReason: null, uiMockGap: null, latestSpecUiImpact: null,
  specPublished: false,
  lastWrite: null,
  stale: false,
  prUrl: null,
  prNumber: null,
  prError: null,
  prReviewJobId: null,
  prReviewError: null,
  handoff: { plan: null, run: null },
  unpublished: true,
  removedAt: null,
  removedReason: null,
  ...over,
})

/** Opens the archive dialog on a mounted control set, the way a person does: by clicking Archive. */
async function openArchiveDialog(app: Mounted, label = ARCHIVE): Promise<void> {
  const archive = actionButton(app, label)
  expect(archive).toBeDefined()
  if (archive !== undefined) click(archive)
  await settle()
}

describe('worktree-cleanup US-009: the archive dialog names unpublished work', () => {
  test('AC-4: the dialog lists owner/r1 with 2 files not published and labels the confirm Archive anyway', async () => {
    const app = mountControls({
      isCreator: true,
      i18n: () => enI18n(),
      worktrees: [
        unpublishedWorktree({ writtenPaths: ['src/a.ts', 'src/b.ts'] }),
        // A spec-only unpublished worktree is listed too, with its own (zero) file count.
        unpublishedWorktree({ id: 'tw2', repoId: 'r2', repo: 'owner/r2' }),
        // A published worktree is not unpublished work: it is never listed here.
        unpublishedWorktree({ id: 'tw3', repoId: 'r3', repo: 'owner/r3', unpublished: false, writtenPaths: ['src/c.ts'] }),
      ],
    })

    await openArchiveDialog(app, 'Archive')

    const list = app.one('[data-testid="thread-archive-unpublished"]')
    expect(list).toBeDefined()
    if (list === undefined) {
      app.unmount()
      return
    }
    const rows = app.find('[data-testid="thread-archive-unpublished-worktree"]', list)
    expect(rows).toHaveLength(2)
    expect(app.textOf(rows[0])).toContain('owner/r1')
    expect(app.textOf(rows[0])).toContain('2 files not published')
    expect(app.textOf(rows[1])).toContain('owner/r2')
    expect(app.textOf(rows[1])).toContain('0 files not published')
    expect(app.text()).not.toContain('owner/r3')

    const confirm = actionButton(app, 'Archive anyway')
    expect(confirm).toBeDefined()
    app.unmount()
  })

  test('AC-5: confirming that dialog emits archive with { force: true }', async () => {
    const app = mountControls({
      isCreator: true,
      i18n: () => enI18n(),
      worktrees: [unpublishedWorktree({ writtenPaths: ['src/a.ts', 'src/b.ts'] })],
    })

    await openArchiveDialog(app, 'Archive')
    const confirm = actionButton(app, 'Archive anyway')
    expect(confirm).toBeDefined()
    if (confirm === undefined) {
      app.unmount()
      return
    }
    click(confirm)
    await settle()

    expect(app.emitted('archive')).toEqual([[{ force: true }]])
    app.unmount()
  })

  test('AC-6: a thread with no unpublished worktree keeps the existing confirm copy and emits { force: false }', async () => {
    const app = mountControls({
      isCreator: true,
      i18n: () => enI18n(),
      worktrees: [unpublishedWorktree({ unpublished: false, writtenPaths: ['src/a.ts'] })],
    })

    await openArchiveDialog(app, 'Archive')

    expect(app.one('[data-testid="thread-archive-unpublished"]')).toBeUndefined()
    expect(app.text()).toContain('The thread is closed to new turns. You cannot undo this.')
    expect(app.text()).not.toContain('Archive anyway')

    const confirm = actionButton(app, 'Confirm')
    expect(confirm).toBeDefined()
    if (confirm === undefined) {
      app.unmount()
      return
    }
    click(confirm)
    await settle()

    expect(app.emitted('archive')).toEqual([[{ force: false }]])
    app.unmount()
  })

  test('review W-L2: a dialog reopened after the unpublished-work refusal offers Archive anyway even when the reload listed none', async () => {
    const app = mountControls({ isCreator: true, i18n: () => enI18n(), worktrees: [], archiveReopen: 0 })
    app.setProps({ archiveReopen: 1 })
    await settle()

    expect(app.one('[data-testid="thread-archive-unpublished"]')).toBeDefined()
    const anyway = actionButton(app, 'Archive anyway')
    expect(anyway).toBeDefined()
    if (anyway === undefined) {
      app.unmount()
      return
    }
    click(anyway)
    await settle()

    expect(app.emitted('archive')).toEqual([[{ force: true }]])
    app.unmount()
  })

  test('a caller that passes no worktrees at all (the workspace page) gets the ordinary confirmation', async () => {
    const app = mountControls({ isCreator: true, i18n: () => enI18n() })

    await openArchiveDialog(app, 'Archive')

    expect(app.one('[data-testid="thread-archive-unpublished"]')).toBeUndefined()
    const confirm = actionButton(app, 'Confirm')
    expect(confirm).toBeDefined()
    if (confirm === undefined) {
      app.unmount()
      return
    }
    click(confirm)
    await settle()

    expect(app.emitted('archive')).toEqual([[{ force: false }]])
    app.unmount()
  })
})

describe('mock-publish: the archive dialog and a mock-only change', () => {
  test('says a mock is unpublished instead of counting zero files', async () => {
    const app = mountControls({
      isCreator: true,
      i18n: () => enI18n(),
      worktrees: [unpublishedWorktree({ mocksAhead: true })],
    })
    await openArchiveDialog(app, 'Archive')
    const row = app.one('[data-testid="thread-archive-unpublished-worktree"]')
    expect(app.textOf(row as NonNullable<typeof row>)).toContain('An approved mock is not published')
    expect(app.textOf(row as NonNullable<typeof row>)).not.toContain('0 files')
    app.unmount()
  })
})
