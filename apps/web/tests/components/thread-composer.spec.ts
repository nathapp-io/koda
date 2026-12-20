import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { defineComponent, h, nextTick } from 'vue'
import { loadSourceModule, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, i18nStub, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import type { ThreadActionResult } from '~/lib/thread-controller'
import type { ThreadImageDto } from '~/lib/thread-image-upload'
import type { ComposerReason } from '~/lib/thread-types'

/**
 * US-007 AC1-AC4, AC6-AC7: components/fleet/threads/ThreadComposer.vue — the creator's
 * composer and the viewer's read-only note.
 *
 * Component contract (web context §4.62): props `composerState: { canSend, reason }`
 * (`reason` is a `ComposerReason`: a `ThreadSendRefusal` or `readOnly`),
 * `showStop: boolean` and a `send(text)` promise callback; emits `stop` only. Enter
 * sends the trimmed draft and clears it on success, Shift+Enter inserts a newline (never
 * sends), whitespace sends nothing, a refused composerState renders the
 * `fleet.threads.refusal.<reason>` text, a readOnly state renders
 * `fleet.threads.composer.readOnly` instead of a textarea, and a running turn renders a
 * Stop control that emits `stop`.
 *
 * The textarea is driven the same way the MarkdownEditor spec drives its textarea stub:
 * the value is typed through the input/update handler the composer binds, then Enter is
 * fired through the keydown handler. Every assertion is on the component's observable
 * contract (the emitted event, or the rendered key text through the key-returning
 * `i18nStub`), never on internals.
 */

interface ComposerState {
  canSend: boolean
  reason: ComposerReason | null
}

const composerFile = webFile('components', 'fleet', 'threads', 'ThreadComposer.vue')

const mountComposer = (
  composerState: ComposerState,
  send: (text: string, imageIds: string[]) => Promise<ThreadActionResult> = async () => ({ ok: true }),
  showStop = false,
  toastError = jest.fn(),
  i18n: () => { t: (key: string, named?: Record<string, unknown>) => string; te: () => boolean } = () => i18nStub(),
  /** thread-steer US-007: the turn/backend/waiting context the page hands the hint. */
  extraProps: Record<string, unknown> = {},
  alias: Record<string, unknown> = {},
  components: Record<string, unknown> = {},
  slots: Record<string, () => unknown> = {},
): Mounted =>
  mountSfc(composerFile, {
    ...(Object.keys(slots).length > 0 ? { slots } : {}),
    // thread-images US-014: the images half of the composer is covered by thread-composer-images.spec.ts, so these
    // tests mount it without the upload control they never drive.
    props: { composerState, send, showStop, uploadPath: '/projects/web/thread-images', canUploadImages: false, ...extraProps },
    components: { ...uiStubs, ...components },
    alias,
    globals: { useI18n: i18n, useAppToast: () => ({ error: toastError }) },
  })

/** web-ux-p2-fixes US-007: a Textarea stub whose `$el` answers `setSelectionRange`, as a real textarea does. */
function textareaWithSelection(setSelectionRange: jest.Mock) {
  return defineComponent({
    name: 'StubSelectionTextarea',
    inheritAttrs: false,
    setup(_props: unknown, { attrs, expose }) {
      expose({ $el: { setSelectionRange } })
      return () => h('x-stub-stub', { ...(attrs as Record<string, unknown>), 'data-stub': 'textarea' })
    },
  })
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
}

/** The textarea stub (or a native textarea, if the component renders one directly). */
const textarea = (app: Mounted): FakeNode | undefined =>
  app.one('[data-stub="textarea"]') ?? app.one('textarea')

/** Types `value` through whichever input binding the composer exposes on the textarea. */
function typeText(app: Mounted, value: string): void {
  const el = textarea(app)
  if (el === undefined) return
  const onInput = el.props.onInput
  const onUpdate = el.props['onUpdate:modelValue']
  if (typeof onInput === 'function') {
    (onInput as (event: { target: { value: string } }) => void)({ target: { value } })
  } else if (typeof onUpdate === 'function') {
    (onUpdate as (value: string) => void)(value)
  }
}

/** Fires Enter (or Shift+Enter) at the textarea's keydown handler, the way a browser would. */
function pressEnter(app: Mounted, shift = false): void {
  const el = textarea(app)
  if (el === undefined) return
  const onKeydown = el.props.onKeydown
  if (typeof onKeydown === 'function') {
    (onKeydown as (event: { key: string; shiftKey?: boolean; preventDefault: () => void }) => void)({
      key: 'Enter',
      shiftKey: shift,
      preventDefault: () => undefined,
    })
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

const mcpCatalog = {
  docs: {
    at: '2026-12-08T09:00:00.000Z',
    resources: [{ uri: 'docs://guide/intro', name: 'Intro' }],
    prompts: [
      { name: 'review', arguments: [{ name: 'path', required: true }], description: 'Review a file' },
      { name: 'revise', arguments: [], description: 'Revise a file' },
      { name: 'summarize', arguments: [], description: 'Summarize a file' },
    ],
  },
}

function pressKey(app: Mounted, key: string): void {
  const onKeydown = textarea(app)?.props.onKeydown
  if (typeof onKeydown === 'function') {
    (onKeydown as (event: { key: string; shiftKey?: boolean; preventDefault: () => void }) => void)({
      key, preventDefault: () => undefined,
    })
  }
}

describe('US-018: composer MCP listbox', () => {
  test('AC-1 and AC-2: slash trigger shows prompt label and usage', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, false, jest.fn(), () => enI18n(), { mcpCatalog })
    typeText(app, '/')
    await settle()
    expect(app.text()).toContain('docs:review')
    expect(app.text()).toContain('/docs:review <path>')
    app.unmount()
  })

  test('AC-3: filters prompt rows as the trigger query is typed', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, false, jest.fn(), () => enI18n(), { mcpCatalog })
    typeText(app, '/rev')
    await settle()
    expect(app.text()).toContain('docs:review')
    expect(app.text()).toContain('docs:revise')
    expect(app.text()).not.toContain('docs:summarize')
    app.unmount()
  })

  test('AC-4 and AC-5: Enter inserts the highlighted row without sending', async () => {
    const send = jest.fn(async () => ({ ok: true }))
    const app = mountComposer({ canSend: true, reason: null }, send, false, jest.fn(), () => enI18n(), { mcpCatalog })
    typeText(app, '/')
    await settle()
    pressKey(app, 'Enter')
    await settle()
    expect(textarea(app)?.props['model-value']).toBe('/docs:review ')
    expect(send).not.toHaveBeenCalled()
    app.unmount()
  })

  test('AC-6 and AC-7: clicking a row inserts it and closes the listbox', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, false, jest.fn(), () => enI18n(), { mcpCatalog })
    typeText(app, '/')
    await settle()
    const row = app.find('[data-testid="thread-composer-mcp-row"]')[0]
    expect(row).toBeDefined()
    if (typeof row?.props.onClick === 'function') (row.props.onClick as () => void)()
    await settle()
    expect(textarea(app)?.props['model-value']).toBe('/docs:review ')
    expect(app.find('[data-testid="thread-composer-mcp-row"]')).toHaveLength(0)
    app.unmount()
  })

  test('AC-8: ArrowDown moves the highlight to the second row', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, false, jest.fn(), () => enI18n(), { mcpCatalog })
    typeText(app, '/')
    await settle()
    pressKey(app, 'ArrowDown')
    await settle()
    const rows = app.find('[data-testid="thread-composer-mcp-row"]')
    expect(rows).toHaveLength(3)
    expect(rows[1].props['data-highlighted']).toBe('true')
    app.unmount()
  })

  test('AC-9 and AC-10: Escape closes the listbox without changing the draft', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, false, jest.fn(), () => enI18n(), { mcpCatalog })
    typeText(app, '/rev')
    await settle()
    pressKey(app, 'Escape')
    const onKeyup = textarea(app)?.props.onKeyup
    if (typeof onKeyup === 'function') {
      (onKeyup as (event: { key: string; target: { selectionStart: number } }) => void)({ key: 'Escape', target: { selectionStart: 4 } })
    }
    await settle()
    expect(textarea(app)?.props['model-value']).toBe('/rev')
    expect(app.find('[data-testid="thread-composer-mcp-row"]')).toHaveLength(0)
    app.unmount()
  })

  test('AC-11: resource trigger shows catalog resource', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, false, jest.fn(), () => enI18n(), { mcpCatalog })
    typeText(app, 'see @')
    await settle()
    expect(app.text()).toContain('Intro')
    app.unmount()
  })

  test('AC-12: absent catalog keeps the listbox closed', async () => {
    const app = mountComposer({ canSend: true, reason: null })
    typeText(app, '/')
    await settle()
    expect(app.find('[data-testid="thread-composer-mcp-row"]')).toHaveLength(0)
    app.unmount()
  })

  test('AC-13: Enter without a catalog preserves normal send behavior', async () => {
    const send = jest.fn(async () => ({ ok: true }))
    const app = mountComposer({ canSend: true, reason: null }, send)
    typeText(app, 'hello')
    pressEnter(app)
    await settle()
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('hello', [])
    app.unmount()
  })
})

describe('US-019 composer listbox states and accessibility', () => {
  test('AC-1: hides the listbox while a native running turn will be steered', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, false, jest.fn(), () => enI18n(), {
      mcpCatalog, turnRunning: true, backendKind: 'native', hasWaitingMessage: false,
    })
    typeText(app, '/')
    await settle()
    expect(app.one('[data-testid="thread-composer-mcp-listbox"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-2: keeps the listbox open for a queued send behind the running turn', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, false, jest.fn(), () => enI18n(), {
      mcpCatalog, turnRunning: true, backendKind: 'native', hasWaitingMessage: true,
    })
    typeText(app, '/')
    await settle()
    expect(app.one('[data-testid="thread-composer-mcp-listbox"]')).toBeDefined()
    app.unmount()
  })

  test('AC-3: shows the partial catalog note when an entry is truncated', async () => {
    const catalog = { ...mcpCatalog, partial: { ...mcpCatalog.docs, truncated: true as const } }
    const app = mountComposer({ canSend: true, reason: null }, undefined, false, jest.fn(), () => enI18n(), { mcpCatalog: catalog })
    typeText(app, '/')
    await settle()
    expect(app.text()).toContain('Some MCP prompts or resources are not shown because the catalog was truncated.')
    app.unmount()
  })

  test('AC-4: omits the partial note when no catalog entry is truncated', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, false, jest.fn(), () => enI18n(), { mcpCatalog })
    typeText(app, '/')
    await settle()
    expect(app.one('[data-testid="thread-composer-mcp-partial"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-5: gives the open listbox the listbox role', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, false, jest.fn(), () => enI18n(), { mcpCatalog })
    typeText(app, '/')
    await settle()
    expect(app.one('[data-testid="thread-composer-mcp-listbox"]')?.props.role).toBe('listbox')
    app.unmount()
  })

  test('AC-6: gives every suggestion the option role', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, false, jest.fn(), () => enI18n(), { mcpCatalog })
    typeText(app, '/')
    await settle()
    const rows = app.find('[data-testid="thread-composer-mcp-row"]')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((row) => row.props.role === 'option')).toBe(true)
    app.unmount()
  })

  test('AC-7: points the textarea at the highlighted option id', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, false, jest.fn(), () => enI18n(), { mcpCatalog })
    typeText(app, '/')
    await settle()
    const input = textarea(app)
    const highlighted = app.find('[data-testid="thread-composer-mcp-row"]')[0]
    expect(input?.props['aria-activedescendant']).toBe(highlighted?.props.id)
    expect(highlighted?.props.id).toEqual(expect.any(String))
    app.unmount()
  })
})

describe('US-011 composer leading slot', () => {
  test('AC-1: leading content precedes Send in the bottom row', () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, false, jest.fn(), () => i18nStub(), {}, {}, {}, {
      leading: () => Vue.h('span', { 'data-testid': 'thread-mode' }, 'Read'),
    })
    const mode = app.one('[data-testid="thread-mode"]')
    const send = app.one('[data-testid="thread-send"]')
    expect(mode).toBeDefined()
    expect(send).toBeDefined()
    expect(mode?.parent).toBe(send?.parent)
    expect(mode?.parent?.children.indexOf(mode as FakeNode)).toBeLessThan(mode?.parent?.children.indexOf(send as FakeNode) ?? -1)
    app.unmount()
  })

  test('AC-2: leading content remains when readOnly hides input and Stop', () => {
    const app = mountComposer({ canSend: false, reason: 'readOnly' }, undefined, false, jest.fn(), () => i18nStub(), {}, {}, {}, {
      leading: () => Vue.h('span', { 'data-testid': 'thread-mode' }, 'Read'),
    })
    expect(app.one('[data-testid="thread-mode"]')).toBeDefined()
    app.unmount()
  })
})

describe('US-007 AC1-AC4, AC6-AC7: ThreadComposer', () => {
  test('US-010 AC-6 exposed insertQuote sets empty draft with trailing blank line', async () => {
    const app = mountComposer({ canSend: true, reason: null })
    try {
      const insertQuote = app.exposed?.insertQuote
      expect(typeof insertQuote).toBe('function')
      ;(insertQuote as (text: string) => void)('> AC-3')
      await nextTick()
      expect(textarea(app)?.props['model-value']).toBe('> AC-3\n\n')
    } finally {
      app.unmount()
    }
  })
  test('AC-1: successful send clears the draft and does not render an error', async () => {
    const send = jest.fn(async () => ({ ok: true }))
    const app = mountComposer({ canSend: true, reason: null }, send)

    typeText(app, 'hello')
    pressEnter(app)
    await settle()

    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('hello', [])
    expect(textarea(app)?.props['model-value']).toBe('')
    expect(app.one('[data-testid="thread-composer-error"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-2: refused send preserves draft and re-enables the button', async () => {
    const send = jest.fn(async () => ({ ok: false, error: new Error('refused') }))
    const app = mountComposer({ canSend: true, reason: null }, send)
    typeText(app, 'hello')
    pressEnter(app)
    await settle()
    expect(send).toHaveBeenCalledTimes(1)
    expect(textarea(app)?.props['model-value']).toBe('hello')
    expect(app.one('[data-testid="thread-send"]')?.props.disabled).toBe(false)
    app.unmount()
  })

  test('R5: only an actionable closed session explains the cost of another run', () => {
    for (const [sessionClosed, reason, turnRunning, visible] of [
      [true, null, false, true],
      [false, null, false, false],
      [true, 'readOnly', false, false],
      [true, 'costCap', false, false],
      [true, null, true, false],
    ] as const) {
      const app = mountComposer({ canSend: !reason, reason }, undefined, false, jest.fn(), () => enI18n(), { sessionClosed, turnRunning })
      expect(app.text().includes('remaining thread budget')).toBe(visible)
      expect(String(textarea(app)?.props['aria-describedby']).includes('thread-restart-hint')).toBe(visible)
      app.unmount()
    }
  })

  test('R5: cancelling navigation keeps an unsent draft and clearing it removes the prompt', async () => {
    let leave!: (to: { path: string }) => boolean | Promise<boolean>
    type Route = { params: { id: string; project?: string } }
    let update!: (to: Route, from: Route) => boolean | Promise<boolean>
    const confirm = jest.fn(async () => false)
    const app = mountSfc(composerFile, {
      props: { composerState: { canSend: true, reason: null }, send: jest.fn(), showStop: false, uploadPath: '/thread-images', canUploadImages: false },
      components: uiStubs,
      globals: {
        useI18n: () => i18nStub(),
        useConfirm: () => ({ confirm }),
        onBeforeRouteLeave: (guard: typeof leave) => { leave = guard },
        onBeforeRouteUpdate: (guard: typeof update) => { update = guard },
      },
    })
    typeText(app, 'still writing')
    await settle()
    const original = { params: { project: 'sandbox', id: 'first' } }
    expect(await update({ params: { ...original.params } }, original)).toBe(true)
    expect(confirm).not.toHaveBeenCalled()
    expect(await update({ params: { project: 'sandbox', id: 'second' } }, original)).toBe(false)
    expect(await update({ params: { project: 'other', id: 'first' } }, original)).toBe(false)
    expect(await update({ params: { id: 'b' } }, { params: { id: 'a' } })).toBe(false)
    expect(await leave({ path: '/threads' })).toBe(false)
    expect(textarea(app)?.props['model-value']).toBe('still writing')
    typeText(app, '')
    await settle()
    expect(await leave({ path: '/threads' })).toBe(true)
    expect(confirm).toHaveBeenCalledTimes(4)
    app.unmount()
  })

  test('R5: confirming an IME candidate does not send the draft', async () => {
    const send = jest.fn(async () => ({ ok: true }))
    const app = mountComposer({ canSend: true, reason: null }, send)
    typeText(app, '草稿')
    const preventDefault = jest.fn()
    const keydown = textarea(app)?.props.onKeydown as (event: Partial<KeyboardEvent>) => void
    keydown({ key: 'Enter', isComposing: true, preventDefault })
    keydown({ key: 'Enter', keyCode: 229, preventDefault })
    await settle()
    expect(preventDefault).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    app.unmount()
  })

  test('AC2: pressing Shift+Enter inserts a newline at the caret, restores it and emits no send', async () => {
    const send = jest.fn(async () => ({ ok: true }))
    const setSelectionRange = jest.fn()
    const app = mountComposer(
      { canSend: true, reason: null },
      send,
      false,
      jest.fn(),
      () => enI18n(),
      {},
      {},
      { Textarea: textareaWithSelection(setSelectionRange) },
    )

    typeText(app, 'hello')
    pressEnter(app, true)
    await nextTick()
    await settle()

    expect(send).not.toHaveBeenCalled()
    // The draft holds the newline (US-007: "Shift+Enter inserts a newline"), so a later
    // Enter sends the multi-line text rather than nothing. The stub forwards the
    // `model-value` attr kebab-cased (the fake renderer's patchProp key).
    expect(textarea(app)?.props['model-value']).toBe('hello\n')
    // web-ux-p2-fixes US-007: the browser would put the caret at the end after the
    // programmatic draft update; the composer puts it right after the newline instead.
    expect(setSelectionRange).toHaveBeenCalledWith(6, 6)
    typeText(app, 'hello\nworld')
    pressEnter(app)
    await settle()
    expect(send).toHaveBeenCalledWith('hello\nworld', [])
    app.unmount()
  })

  test('AC-6: whitespace and over-length drafts never send; over-length shows an error', async () => {
    const send = jest.fn(async () => ({ ok: true }))
    const app = mountComposer({ canSend: true, reason: null }, send)

    typeText(app, '   ')
    pressEnter(app)
    await settle()

    expect(send).not.toHaveBeenCalled()
    typeText(app, 'é'.repeat(16_385))
    pressEnter(app)
    await settle()
    expect(send).not.toHaveBeenCalled()
    expect(app.text()).toContain('fleet.threads.message.tooLong')
    app.unmount()
  })

  test('pending-send regression: successful send preserves a newer draft entered while waiting', async () => {
    let resolveSend: ((result: { ok: boolean }) => void) | undefined
    const send = jest.fn(() => new Promise<{ ok: boolean }>((resolve) => { resolveSend = resolve }))
    const app = mountComposer({ canSend: true, reason: null }, send)
    typeText(app, 'first message')
    pressEnter(app)
    await settle()

    typeText(app, 'next draft')
    await settle()
    resolveSend?.({ ok: true })
    await settle()

    expect(send).toHaveBeenCalledTimes(1)
    expect(textarea(app)?.props['model-value']).toBe('next draft')
    app.unmount()
  })

  test('B1 regression: a draft edited while validation is pending still sends the submitted text', async () => {
    const send = jest.fn(async () => ({ ok: true }))
    const app = mountComposer({ canSend: true, reason: null }, send)

    typeText(app, 'first message')
    pressEnter(app)
    // Edited with no await in between, so the schema validation started by Enter is still pending:
    // the submission the user already requested must not be cancelled by this edit.
    typeText(app, 'next draft')
    await settle()

    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('first message', [])
    // A success for the older text must not clear the newer draft the user is typing.
    expect(textarea(app)?.props['model-value']).toBe('next draft')
    app.unmount()
  })

  test('AC-3: a pending send blocks Enter and click until it settles', async () => {
    let resolveSend: ((result: { ok: boolean }) => void) | undefined
    const send = jest.fn(() => new Promise<{ ok: boolean }>((resolve) => { resolveSend = resolve }))
    const app = mountComposer({ canSend: true, reason: null }, send)
    typeText(app, 'hello')
    pressEnter(app)
    await settle()
    expect(send).toHaveBeenCalledTimes(1)
    expect(app.one('[data-testid="thread-send"]')?.props.disabled).toBe(true)
    pressEnter(app)
    const button = app.one('[data-testid="thread-send"]')
    if (typeof button?.props.onClick === 'function') (button.props.onClick as () => void)()
    await settle()
    expect(send).toHaveBeenCalledTimes(1)
    resolveSend?.({ ok: true })
    await settle()
    app.unmount()
  })

  test('AC-4 and AC-10: rejection preserves the draft, enables send and does not toast', async () => {
    const send = jest.fn(async () => { throw new Error('rejected') })
    const toastError = jest.fn()
    const app = mountComposer({ canSend: true, reason: null }, send, false, toastError)
    typeText(app, 'hello')
    pressEnter(app)
    await settle()
    expect(send).toHaveBeenCalledTimes(1)
    expect(textarea(app)?.props['model-value']).toBe('hello')
    expect(app.one('[data-testid="thread-send"]')?.props.disabled).toBe(false)
    expect(toastError).not.toHaveBeenCalled()
    app.unmount()
  })

  test('AC-5: send enabled state follows non-whitespace content', async () => {
    const app = mountComposer({ canSend: true, reason: null })
    typeText(app, 'hello')
    await settle()
    expect(app.one('[data-testid="thread-send"]')?.props.disabled).toBe(false)
    typeText(app, '   ')
    await settle()
    expect(app.one('[data-testid="thread-send"]')?.props.disabled).toBe(true)
    app.unmount()
  })

  test('AC-4: archived refusal shows only the archived text without input or Send', () => {
    const app = mountComposer({ canSend: false, reason: 'archived' })
    expect(app.text()).toContain('fleet.threads.refusal.archived')
    expect(textarea(app)).toBeUndefined()
    expect(app.one('[data-testid="thread-send"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-5: closing refusal shows its text and a disabled input', () => {
    const app = mountComposer({ canSend: false, reason: 'closing' })
    expect(app.text()).toContain('fleet.threads.refusal.closing')
    expect(textarea(app)?.props.disabled).toBe(true)
    app.unmount()
  })

  test('AC6: a readOnly composer shows fleet.threads.composer.readOnly and renders no textarea', () => {
    const app = mountComposer({ canSend: false, reason: 'readOnly' })

    expect(app.text()).toContain('fleet.threads.composer.readOnly')
    expect(textarea(app)).toBeUndefined()
    app.unmount()
  })

  test('AC7: with showStop true, clicking Stop emits stop', async () => {
    const app = mountComposer({ canSend: true, reason: null }, async () => ({ ok: true }), true)

    const stop = actionButton(app, 'fleet.threads.composer.stop')
    expect(stop).toBeDefined()
    if (stop === undefined) {
      app.unmount()
      return
    }
    (stop.props.onClick as () => void)()
    await settle()

    expect(app.emitted('stop')).toEqual([[]])
    app.unmount()
  })
})
describe('US-001 AC-3, AC-8: a send that waits for approval', () => {
  const REQUEST_ID = 'approval-thread.message.send'
  const pending = async (): Promise<ThreadActionResult> => ({ ok: false, pendingApproval: REQUEST_ID })

  test('AC-3: the composer shows the returned request id', async () => {
    const app = mountComposer({ canSend: true, reason: null }, jest.fn(pending), false, jest.fn(), () => enI18n())

    typeText(app, 'hello')
    pressEnter(app)
    await settle()

    const note = app.one('[data-testid="thread-composer-pending"]')
    expect(note).toBeDefined()
    expect(note ? app.textOf(note) : '').toContain(REQUEST_ID)
    // Nothing was written, so no refusal or error is shown for it.
    expect(app.one('[data-testid="thread-composer-error"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-8: the draft stays editable and Send is available again', async () => {
    const send = jest.fn(pending)
    const app = mountComposer({ canSend: true, reason: null }, send)

    typeText(app, 'hello')
    pressEnter(app)
    await settle()

    expect(send).toHaveBeenCalledTimes(1)
    expect(textarea(app)?.props['model-value']).toBe('hello')
    expect(textarea(app)?.props.disabled).toBe(false)
    expect(app.one('[data-testid="thread-send"]')?.props.disabled).toBe(false)
    app.unmount()
  })

  test('the pending note is not left behind by the next executed send', async () => {
    let answer: ThreadActionResult = { ok: false, pendingApproval: REQUEST_ID }
    const send = jest.fn(async () => answer)
    const app = mountComposer({ canSend: true, reason: null }, send)

    typeText(app, 'first')
    pressEnter(app)
    await settle()
    expect(app.one('[data-testid="thread-composer-pending"]')).toBeDefined()

    answer = { ok: true }
    typeText(app, 'second')
    pressEnter(app)
    await settle()

    expect(send).toHaveBeenCalledTimes(2)
    expect(app.one('[data-testid="thread-composer-pending"]')).toBeUndefined()
    app.unmount()
  })
})

/**
 * thread-steer US-007 AC-3 to AC-5: a running turn keeps the composer open and the hint says what a send does then —
 * "Steers the running turn" for a native, text-only draft with nothing waiting, otherwise "Runs after this turn".
 *
 * The copy is asserted through the real English bundle (`enI18n`), so the key's value is what a person reads.
 */
describe('US-007 thread-steer: the composer hint during a running turn', () => {
  const HINT = '[data-testid="thread-composer-hint"]'
  const hintText = (app: Mounted): string => {
    const hint = app.one(HINT)
    return hint === undefined ? '<no hint>' : app.textOf(hint)
  }

  test('US-007 AC-3: a native thread with a text-only draft steers the running turn', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, true, jest.fn(), () => enI18n(),
      { turnRunning: true, backendKind: 'native', hasWaitingMessage: false })

    typeText(app, 'also fix the tests')
    await settle()

    expect(hintText(app)).toBe('Steers the running turn')
    // The send is still offered: steering is what it does.
    expect(app.one('[data-testid="thread-send"]')?.props.disabled).toBe(false)
    app.unmount()
  })

  test('US-007 AC-4: an ACP thread runs the message after this turn', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, true, jest.fn(), () => enI18n(),
      { turnRunning: true, backendKind: 'acp', hasWaitingMessage: false })

    typeText(app, 'also fix the tests')
    await settle()

    expect(hintText(app)).toBe('Runs after this turn')
    app.unmount()
  })

  test('US-007 AC-5: a native thread whose draft carries an image runs the message after this turn', async () => {
    // The real attach control (the composer imports it explicitly, so a stub would never be used): a pasted file
    // uploads and reports its id, which is the image the message would carry.
    //
    // F1 (fix round 1): the chip is in the draft the moment the file is pasted, so the hint has to answer for an image
    // whose upload is still on the wire — that interval is asserted below by holding the upload open.
    let resolveUpload: ((image: ThreadImageDto) => void) | undefined
    const postRaw = jest.fn(() => new Promise<ThreadImageDto>((resolve) => { resolveUpload = resolve }))
    const app = mountSfc(composerFile, {
      props: {
        composerState: { canSend: true, reason: null },
        showStop: true,
        send: async (): Promise<ThreadActionResult> => ({ ok: true }),
        uploadPath: '/projects/web/thread-images',
        canUploadImages: true,
        turnRunning: true,
        backendKind: 'native',
        hasWaitingMessage: false,
      },
      components: uiStubs,
      alias: { '~/composables/useApi': apiModule },
      globals: { useI18n: () => enI18n(), useApi: () => ({ $api: { postRaw } }), useAppToast: () => toastRecorder() },
    })

    // Before the image, the hint promises a steer.
    typeText(app, 'and this screenshot')
    await settle()
    expect(hintText(app)).toBe('Steers the running turn')

    const onPaste = textarea(app)?.props.onPaste
    if (typeof onPaste !== 'function') throw new Error('the composer textarea has no paste handler')
    ;(onPaste as (event: unknown) => void)({
      clipboardData: { files: [new File([new Uint8Array(1_000)], 'shot.png', { type: 'image/png' })] },
      preventDefault: () => undefined,
    })
    await settle()

    expect(postRaw).toHaveBeenCalledTimes(1)
    // F1: the upload has not answered yet, and the message will still carry this image — no steer.
    expect(app.find('[data-testid="thread-image-chip"]')).toHaveLength(1)
    expect(hintText(app)).toBe('Runs after this turn')

    // The upload answers and the id reaches the draft: the hint does not change back.
    if (resolveUpload === undefined) throw new Error('the attach control never uploaded the pasted file')
    resolveUpload({ id: 'i1', mime: 'image/png', sizeBytes: 1_000, width: 4, height: 3 })
    await settle()
    expect(hintText(app)).toBe('Runs after this turn')
    app.unmount()
  })

  test('US-007 AC-2: a full queued input renders its refusal copy and no send', async () => {
    const app = mountComposer({ canSend: false, reason: 'inputQueueFull' }, undefined, true, jest.fn(), () => enI18n())

    expect(app.text()).toContain('Too many messages are queued for this thread. Wait for one to run.')
    expect(textarea(app)?.props.disabled).toBe(true)
    expect(app.one('[data-testid="thread-send"]')?.props.disabled).toBe(true)
    app.unmount()
  })

  test('US-007: nothing waiting and no turn running shows no hint', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, false, jest.fn(), () => enI18n(),
      { turnRunning: false, backendKind: 'native', hasWaitingMessage: false })

    typeText(app, 'hello')
    await settle()

    expect(app.one(HINT)).toBeUndefined()
    app.unmount()
  })

  test('US-007: a message already waiting turns the hint into "Runs after this turn"', async () => {
    const app = mountComposer({ canSend: true, reason: null }, undefined, true, jest.fn(), () => enI18n(),
      { turnRunning: true, backendKind: 'native', hasWaitingMessage: true })

    typeText(app, 'one more')
    await settle()

    expect(hintText(app)).toBe('Runs after this turn')
    app.unmount()
  })
})

/** The held-request store's specifier inside the SFC; mount-sfc would re-instantiate it per mount. */
const HELD = '~/composables/useHeldRequests'

interface HeldFacade {
  held: (key: string) => { requestId: string; fingerprint: string } | null
  hold: (key: string, request: { requestId: string; fingerprint: string }) => void
  release: (key: string) => void
  isHeld: (key: string, fingerprint: string) => boolean
}

/** One real useHeldRequests module, shared between the mounts of one test as one browser tab would share it. */
function newHeldModule() {
  const module = loadSourceModule(webFile('composables', 'useHeldRequests.ts'))
  const exports = module as unknown as { useHeldRequests: () => HeldFacade; requestFingerprint: (value: unknown) => string }
  return { export: module, store: exports.useHeldRequests(), requestFingerprint: exports.requestFingerprint }
}

/**
 * web-ux-p1-fixes US-003: the thread composer's optional `holdKey` holds a pending send under the
 * thread's key so an unchanged repeat is not offered (and not sent), while editing the draft
 * restores it. AC-4 (unkeyed Send stays available) is covered by the US-001 AC-8 test above.
 */
describe('web-ux-p1-fixes US-003: a pending thread send held under a holdKey', () => {
  const HOLD_KEY = 'thread.message.send:t1'

  test('AC-1: after a pending send with holdKey the draft stays editable and Send is disabled', async () => {
    const send = jest.fn(async (): Promise<ThreadActionResult> => ({ ok: false, pendingApproval: 'r1' }))
    const app = mountComposer({ canSend: true, reason: null }, send, false, jest.fn(), () => enI18n(), { holdKey: HOLD_KEY })

    typeText(app, 'hello')
    pressEnter(app)
    await settle()

    expect(send).toHaveBeenCalledTimes(1)
    expect(textarea(app)?.props['model-value']).toBe('hello')
    expect(textarea(app)?.props.disabled).toBe(false)
    // The persistent notice keeps naming the returned request.
    expect(app.one('[data-testid="thread-composer-pending"]')).toBeDefined()
    expect(app.text()).toContain('r1')
    expect(app.one('[data-testid="thread-send"]')?.props.disabled).toBe(true)
    app.unmount()
  })

  test('AC-2: pressing Enter with that unchanged draft makes no second send call', async () => {
    const send = jest.fn(async (): Promise<ThreadActionResult> => ({ ok: false, pendingApproval: 'r1' }))
    const app = mountComposer({ canSend: true, reason: null }, send, false, jest.fn(), () => enI18n(), { holdKey: HOLD_KEY })

    typeText(app, 'hello')
    pressEnter(app)
    await settle()
    expect(send).toHaveBeenCalledTimes(1)

    pressEnter(app)
    await settle()
    expect(send).toHaveBeenCalledTimes(1)
    app.unmount()
  })

  test('AC-3: editing the draft after the pending answer enables Send and Enter sends once more', async () => {
    let answer: ThreadActionResult = { ok: false, pendingApproval: 'r1' }
    const send = jest.fn(async (): Promise<ThreadActionResult> => answer)
    const app = mountComposer({ canSend: true, reason: null }, send, false, jest.fn(), () => enI18n(), { holdKey: HOLD_KEY })

    typeText(app, 'hello')
    pressEnter(app)
    await settle()
    expect(app.one('[data-testid="thread-send"]')?.props.disabled).toBe(true)

    answer = { ok: true }
    typeText(app, 'hello again')
    await settle()
    expect(app.one('[data-testid="thread-send"]')?.props.disabled).toBe(false)

    pressEnter(app)
    await settle()
    expect(send).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenLastCalledWith('hello again', [])
    app.unmount()
  })

  test('branch fix B4: the pending notice links to the inbox beside the request id', async () => {
    const send = jest.fn(async (): Promise<ThreadActionResult> => ({ ok: false, pendingApproval: 'r1' }))
    const app = mountComposer({ canSend: true, reason: null }, send, false, jest.fn(), () => enI18n(), { holdKey: HOLD_KEY, inboxSlug: 'web' })

    typeText(app, 'hello')
    pressEnter(app)
    await settle()

    const note = app.one('[data-testid="thread-composer-pending"]')
    expect(note).toBeDefined()
    const link = note ? app.one('[data-testid="thread-composer-pending-link"]', note) : undefined
    expect(link?.props.to).toBe('/web/approvals?id=r1')
    expect(link ? app.textOf(link) : '').toBe('Approvals')
    app.unmount()
  })

  test('AC-4: without holdKey Send stays enabled after a pending answer', async () => {
    const send = jest.fn(async (): Promise<ThreadActionResult> => ({ ok: false, pendingApproval: 'r1' }))
    const app = mountComposer({ canSend: true, reason: null }, send, false, jest.fn(), () => enI18n())

    typeText(app, 'hello')
    pressEnter(app)
    await settle()

    expect(app.one('[data-testid="thread-send"]')?.props.disabled).toBe(false)
    app.unmount()
  })

  test('AC-11: a pending send holds the submitted fingerprint, and a rejecting or refusing send with no prior hold holds nothing', async () => {
    const shared = newHeldModule()

    // The pending send holds the exact content it submitted under the thread's key.
    const pending = jest.fn(async (): Promise<ThreadActionResult> => ({ ok: false, pendingApproval: 'r1' }))
    const held = mountComposer({ canSend: true, reason: null }, pending, false, jest.fn(), () => i18nStub(), { holdKey: HOLD_KEY }, { [HELD]: shared.export })
    typeText(held, 'hello')
    pressEnter(held)
    await settle()
    expect(shared.store.held(HOLD_KEY)).toEqual({
      requestId: 'r1',
      fingerprint: shared.requestFingerprint({ text: 'hello', imageIds: [] }),
    })
    held.unmount()

    // A send with no prior hold that throws holds nothing.
    const rejectingKey = 'thread.message.send:t2'
    const rejecting = jest.fn(async (): Promise<ThreadActionResult> => { throw new Error('refused') })
    const thrown = mountComposer({ canSend: true, reason: null }, rejecting, false, jest.fn(), () => i18nStub(), { holdKey: rejectingKey }, { [HELD]: shared.export })
    typeText(thrown, 'boom')
    pressEnter(thrown)
    await settle()
    expect(rejecting).toHaveBeenCalledTimes(1)
    expect(shared.store.held(rejectingKey)).toBeNull()
    thrown.unmount()

    // A send with no prior hold that answers `{ ok: false, error }` without pendingApproval holds nothing either.
    const refusedKey = 'thread.message.send:t3'
    const refused = jest.fn(async (): Promise<ThreadActionResult> => ({ ok: false, error: new Error('refused') }))
    const errored = mountComposer({ canSend: true, reason: null }, refused, false, jest.fn(), () => i18nStub(), { holdKey: refusedKey }, { [HELD]: shared.export })
    typeText(errored, 'nope')
    pressEnter(errored)
    await settle()
    expect(refused).toHaveBeenCalledTimes(1)
    expect(shared.store.held(refusedKey)).toBeNull()
    errored.unmount()
  })
})
