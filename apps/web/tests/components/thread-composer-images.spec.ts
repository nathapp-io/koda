import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { i18nStub, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import { buildThreadMessageSchema } from '~/lib/thread-create'
import type { ThreadActionResult } from '~/lib/thread-controller'
import type { ThreadImageDto } from '~/lib/thread-image-upload'

/**
 * thread-images US-014: the composer and the shared message schema carry images.
 *
 * The schema half is here because the composer is its only image-aware caller: `hasImages` relaxes the
 * non-empty rule (an image-only message is sendable) and changes nothing else — the translator argument stays
 * first, so a missing key is still named, and the 32768-byte UTF-8 cap still applies.
 */

/** The key-returning translator every fleet spec uses, so an issue's message names its own i18n key. */
const t = (key: string): string => key

/** The message of the first zod issue, or '' when the draft passed. */
function firstIssue(schema: { safeParse: (value: string) => { success: boolean; error?: { issues: { message: string }[] } } }, draft: string): string {
  const parsed = schema.safeParse(draft)
  return parsed.success ? '' : parsed.error?.issues[0]?.message ?? ''
}

describe('US-014 AC-3, AC-13: buildThreadMessageSchema takes optional image options', () => {
  test('AC-3: hasImages false refuses an empty draft and hasImages true accepts it', () => {
    expect(firstIssue(buildThreadMessageSchema(t, { hasImages: false }), '')).toBe('fleet.threads.message.required')
    expect(buildThreadMessageSchema(t, { hasImages: true }).safeParse('').success).toBe(true)
  })

  test('AC-3: the translator argument stays first, so the refusal still names its i18n key', () => {
    const named = (key: string): string => `translated:${key}`
    expect(firstIssue(buildThreadMessageSchema(named, { hasImages: false }), '')).toBe('translated:fleet.threads.message.required')
  })

  test('AC-3: hasImages true keeps the 32768-byte UTF-8 maximum', () => {
    expect(firstIssue(buildThreadMessageSchema(t, { hasImages: true }), 'é'.repeat(16_385))).toBe('fleet.threads.message.tooLong')
    expect(buildThreadMessageSchema(t, { hasImages: true }).safeParse('é'.repeat(16_384)).success).toBe(true)
  })

  test('AC-13: called with no options the schema still refuses an empty draft', () => {
    // ThreadQuestionCard answers a pending question through this exact call: its text stays required.
    expect(firstIssue(buildThreadMessageSchema(t), '')).toBe('fleet.threads.message.required')
    expect(firstIssue(buildThreadMessageSchema(t), '   ')).toBe('fleet.threads.message.required')
    expect(buildThreadMessageSchema(t).safeParse('answer').success).toBe(true)
  })
})

// ── The composer ─────────────────────────────────────────────────────────────────────────────────

const composerFile = webFile('components', 'fleet', 'threads', 'ThreadComposer.vue')
const UPLOAD_PATH = '/projects/web/thread-images'

/** One `postRaw` the attach control made on the composer's behalf. */
interface UploadCall {
  path: string
  body: Blob
  contentType: string
}

/** The upload route's answer for one image; the id is what a send names. */
const uploaded = (id: string, mime = 'image/png'): ThreadImageDto => ({ id, mime, sizeBytes: 1_000, width: 4, height: 3 })

/** A real `File`: the attach control previews it and posts it as the request body. */
const imageFile = (name: string, type = 'image/png', bytes = 1_000): File => new File([new Uint8Array(bytes)], name, { type })

interface ComposerMount {
  app: Mounted
  send: jest.Mock
  calls: UploadCall[]
  postRaw: jest.Mock
}

/**
 * Mounts the real composer with the REAL attach control registered under the name Nuxt auto-imports it by, so a
 * paste on the composer's textarea travels through the seam US-013 exposed rather than through a stub's promise.
 * `$api.postRaw` is the only stubbed dependency: it is the upload itself.
 */
function mountComposer(over: {
  send?: jest.Mock
  canUploadImages?: boolean
  /** web-ux-p1-fixes US-003: the thread hold key the page passes to hold a pending send under. */
  holdKey?: string
  /** An upload answer that never resolves, or a deferred one, for the busy assertions. */
  answer?: (call: UploadCall) => Promise<ThreadImageDto>
} = {}): ComposerMount {
  const calls: UploadCall[] = []
  const postRaw = jest.fn((path: string, body: Blob, contentType: string) => {
    const call = { path, body, contentType }
    calls.push(call)
    return over.answer === undefined ? Promise.resolve(uploaded('i1')) : over.answer(call)
  })
  const send = over.send ?? jest.fn(async (): Promise<ThreadActionResult> => ({ ok: true }))
  const globals = {
    useI18n: () => i18nStub(),
    useApi: () => ({ $api: { postRaw } }),
    useAppToast: () => toastRecorder(),
  }
  const app = mountSfc(composerFile, {
    props: {
      composerState: { canSend: true, reason: null },
      showStop: false,
      send,
      uploadPath: UPLOAD_PATH,
      canUploadImages: over.canUploadImages ?? true,
      ...(over.holdKey === undefined ? {} : { holdKey: over.holdKey }),
    },
    components: { ...uiStubs },
    alias: { '~/composables/useApi': apiModule },
    globals,
  })
  return { app, send, calls, postRaw }
}

/** Lets the upload promises, Vue's scheduler and the component's own awaits settle. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
}

/** The composer's textarea stub (or a native textarea). */
const textarea = (app: Mounted): FakeNode | undefined => app.one('[data-stub="textarea"]') ?? app.one('textarea')

/** Types `value` through whichever input binding the composer exposes on the textarea. */
function typeText(app: Mounted, value: string): void {
  const el = textarea(app)
  if (el === undefined) return
  const onUpdate = el.props['onUpdate:modelValue']
  const onInput = el.props.onInput
  if (typeof onUpdate === 'function') (onUpdate as (value: string) => void)(value)
  else if (typeof onInput === 'function') (onInput as (event: { target: { value: string } }) => void)({ target: { value } })
}

/** Fires Enter at the textarea's keydown handler, the way a browser would. */
function pressEnter(app: Mounted): void {
  const onKeydown = textarea(app)?.props.onKeydown
  if (typeof onKeydown !== 'function') throw new Error('the composer textarea has no keydown handler')
  ;(onKeydown as (event: { key: string; shiftKey?: boolean; preventDefault: () => void }) => void)({
    key: 'Enter',
    shiftKey: false,
    preventDefault: () => undefined,
  })
}

/** Pastes image files at the composer's textarea, the way a browser does (`clipboardData.files`). */
function paste(app: Mounted, files: File[]): void {
  const onPaste = textarea(app)?.props.onPaste
  if (typeof onPaste !== 'function') throw new Error('the composer textarea has no paste handler')
  ;(onPaste as (event: unknown) => void)({ clipboardData: { files }, preventDefault: () => undefined })
}

/** A drop event as a browser delivers it: `preventDefault()` flips `defaultPrevented`, which modifiers read. */
interface DropEvent {
  dataTransfer: { files: File[] }
  defaultPrevented: boolean
  preventDefault: () => void
}

/**
 * Drops image files on the composer's own container (`dataTransfer.files`), through the handler the template
 * actually bound — modifier wrappers included, so a `@drop.prevent` would show up as `defaultPrevented` being set
 * before the handler body runs (which is exactly what the browser does).
 */
function drop(app: Mounted, files: File[], alreadyHandled = false): DropEvent {
  const onDrop = app.one('[data-testid="thread-composer"]')?.props.onDrop
  if (typeof onDrop !== 'function') throw new Error('the composer has no drop handler')
  const event: DropEvent = {
    dataTransfer: { files },
    defaultPrevented: alreadyHandled,
    preventDefault() { event.defaultPrevented = true },
  }
  ;(onDrop as (event: unknown) => void)(event)
  return event
}

/** The draft chips the attach control renders under the textarea. */
const chips = (app: Mounted): FakeNode[] => app.find('[data-testid="thread-image-chip"]')

/** The Send button, whose `disabled` is the answer to every gating AC here. */
const sendButton = (app: Mounted): FakeNode | undefined => app.one('[data-testid="thread-send"]')

describe('US-014 AC-1, AC-2, AC-4, AC-5: the composer sends the images it carries', () => {
  test('AC-1: an attached image i1 with the text hi sends ("hi", ["i1"]) on Enter', async () => {
    const m = mountComposer()
    paste(m.app, [imageFile('shot.png')])
    await settle()
    expect(m.calls).toHaveLength(1)

    typeText(m.app, 'hi')
    pressEnter(m.app)
    await settle()

    expect(m.send).toHaveBeenCalledTimes(1)
    expect(m.send).toHaveBeenCalledWith('hi', ['i1'])
    m.app.unmount()
  })

  test('AC-2: an attached image with an empty draft still sends, as ("", ["i1"])', async () => {
    const m = mountComposer()
    paste(m.app, [imageFile('shot.png')])
    await settle()

    // The schema accepts the empty draft because the message carries an image; Send is enabled for it too.
    expect(sendButton(m.app)?.props.disabled).toBe(false)
    pressEnter(m.app)
    await settle()

    expect(m.send).toHaveBeenCalledTimes(1)
    expect(m.send).toHaveBeenCalledWith('', ['i1'])
    m.app.unmount()
  })

  test('AC-4: Send is disabled while the attach control reports busy', async () => {
    let resolveUpload: ((image: ThreadImageDto) => void) | undefined
    const m = mountComposer({ answer: () => new Promise<ThreadImageDto>((resolve) => { resolveUpload = resolve }) })

    typeText(m.app, 'hi')
    await settle()
    // Nothing is uploading yet: the typed text alone enables Send.
    expect(sendButton(m.app)?.props.disabled).toBe(false)

    paste(m.app, [imageFile('shot.png')])
    await settle()
    expect(sendButton(m.app)?.props.disabled).toBe(true)
    // Enter is the other way to send, so the busy guard has to hold there too.
    pressEnter(m.app)
    await settle()
    expect(m.send).not.toHaveBeenCalled()

    resolveUpload?.(uploaded('i1'))
    await settle()
    expect(sendButton(m.app)?.props.disabled).toBe(false)
    m.app.unmount()
  })

  test('AC-5: a successful send clears the text and the attached images', async () => {
    const m = mountComposer()
    paste(m.app, [imageFile('shot.png')])
    await settle()
    typeText(m.app, 'hi')
    await settle()
    expect(chips(m.app)).toHaveLength(1)

    pressEnter(m.app)
    await settle()

    expect(m.send).toHaveBeenCalledWith('hi', ['i1'])
    expect(textarea(m.app)?.props['model-value']).toBe('')
    expect(chips(m.app)).toHaveLength(0)
    m.app.unmount()
  })

  test('a refused send keeps the text and the images, so they can be sent again', async () => {
    const m = mountComposer({ send: jest.fn(async (): Promise<ThreadActionResult> => ({ ok: false, error: new Error('refused') })) })
    paste(m.app, [imageFile('shot.png')])
    await settle()
    typeText(m.app, 'hi')
    pressEnter(m.app)
    await settle()

    expect(textarea(m.app)?.props['model-value']).toBe('hi')
    expect(chips(m.app)).toHaveLength(1)
    m.app.unmount()
  })

  test('a send that waits for approval keeps the text and the images too', async () => {
    const m = mountComposer({ send: jest.fn(async (): Promise<ThreadActionResult> => ({ ok: false, pendingApproval: 'approval-thread.message.send' })) })
    paste(m.app, [imageFile('shot.png')])
    await settle()
    typeText(m.app, 'hi')
    pressEnter(m.app)
    await settle()

    expect(textarea(m.app)?.props['model-value']).toBe('hi')
    expect(chips(m.app)).toHaveLength(1)
    m.app.unmount()
  })

  test('web-ux-p1-fixes US-003 AC-1: with a holdKey a pending send keeps Send disabled while the image ids are unchanged', async () => {
    const send = jest.fn(async (): Promise<ThreadActionResult> => ({ ok: false, pendingApproval: 'r1' }))
    const m = mountComposer({
      send,
      holdKey: 'thread.message.send:t1',
      answer: call => Promise.resolve(uploaded((call.body as File).name === 'second.png' ? 'i2' : 'i1')),
    })
    paste(m.app, [imageFile('first.png')])
    await settle()
    typeText(m.app, 'hi')
    pressEnter(m.app)
    await settle()

    expect(m.send).toHaveBeenCalledWith('hi', ['i1'])
    expect(sendButton(m.app)?.props.disabled).toBe(true)

    // The fingerprint covers the attachment ids: a changed attachment list is new content to send.
    paste(m.app, [imageFile('second.png')])
    await settle()
    expect(sendButton(m.app)?.props.disabled).toBe(false)
    m.app.unmount()
  })
})

/** A `postRaw` double whose answers the test settles itself, so one upload can outlive the send it was added during. */
function deferredUploads(): { answer: (call: UploadCall) => Promise<ThreadImageDto>, settle: (name: string, id: string) => void } {
  const pending = new Map<string, (image: ThreadImageDto) => void>()
  return {
    answer: (call) => new Promise<ThreadImageDto>((resolve) => { pending.set((call.body as File).name, resolve) }),
    settle: (name, id) => pending.get(name)?.(uploaded(id)),
  }
}

/** A send the test settles itself, so an attachment can be added while the POST is on the wire. */
function deferredSend(): { send: jest.Mock, settle: () => void } {
  let release: ((result: ThreadActionResult) => void) | undefined
  const answer = new Promise<ThreadActionResult>((resolve) => { release = resolve })
  return { send: jest.fn(() => answer), settle: () => release?.({ ok: true }) }
}

describe('US-014 AC-5 (B2): a send clears the images it carried and nothing else', () => {
  test('B2: an upload still running when the send succeeded keeps its chip and its id', async () => {
    const uploads = deferredUploads()
    const gate = deferredSend()
    const m = mountComposer({ send: gate.send, answer: uploads.answer })

    paste(m.app, [imageFile('first.png')])
    await settle()
    uploads.settle('first.png', 'i1')
    await settle()
    typeText(m.app, 'hi')
    pressEnter(m.app)
    await settle()
    expect(gate.send).toHaveBeenCalledWith('hi', ['i1'])

    // A second image is added while the POST runs; its upload has not answered, so it has no id yet.
    paste(m.app, [imageFile('second.png')])
    await settle()
    expect(chips(m.app)).toHaveLength(2)

    gate.settle()
    await settle()
    // Only the chip the message carried goes: the unfinished one stays, so its answer still lands.
    expect(chips(m.app)).toHaveLength(1)
    uploads.settle('second.png', 'i2')
    await settle()
    expect(chips(m.app)).toHaveLength(1)

    pressEnter(m.app)
    await settle()
    expect(gate.send).toHaveBeenLastCalledWith('', ['i2'])
    m.app.unmount()
  })

  test('B2: an upload that finished before the send succeeded leaves only its own chip in the draft', async () => {
    const uploads = deferredUploads()
    const gate = deferredSend()
    const m = mountComposer({ send: gate.send, answer: uploads.answer })

    paste(m.app, [imageFile('first.png')])
    await settle()
    uploads.settle('first.png', 'i1')
    await settle()
    typeText(m.app, 'hi')
    pressEnter(m.app)
    await settle()
    expect(gate.send).toHaveBeenCalledWith('hi', ['i1'])

    paste(m.app, [imageFile('second.png')])
    await settle()
    uploads.settle('second.png', 'i2')
    await settle()
    expect(chips(m.app)).toHaveLength(2)

    gate.settle()
    await settle()
    // The submitted image is gone even though the newer one answered first, so the next send cannot name it again.
    expect(chips(m.app)).toHaveLength(1)
    pressEnter(m.app)
    await settle()
    expect(gate.send).toHaveBeenLastCalledWith('', ['i2'])
    m.app.unmount()
  })

  test('B2: a text-only send leaves an image added while it was on the wire alone', async () => {
    const uploads = deferredUploads()
    const gate = deferredSend()
    const m = mountComposer({ send: gate.send, answer: uploads.answer })

    typeText(m.app, 'hi')
    pressEnter(m.app)
    await settle()
    expect(gate.send).toHaveBeenCalledWith('hi', [])

    paste(m.app, [imageFile('late.png')])
    await settle()
    gate.settle()
    await settle()
    // The message carried no image, so nothing on the control was part of it.
    expect(chips(m.app)).toHaveLength(1)
    uploads.settle('late.png', 'i2')
    await settle()

    pressEnter(m.app)
    await settle()
    expect(gate.send).toHaveBeenLastCalledWith('', ['i2'])
    m.app.unmount()
  })
})

describe('US-014 AC-6, AC-11: paste and drop reach the attach control behind the permission', () => {
  test('AC-6: a paste carrying an image file uploads it to the composer uploadPath prop', async () => {
    const m = mountComposer()
    const file = imageFile('shot.png')

    paste(m.app, [file])
    await settle()

    expect(m.calls).toHaveLength(1)
    expect(m.calls[0]).toEqual({ path: UPLOAD_PATH, body: file, contentType: 'image/png' })
    expect(chips(m.app)).toHaveLength(1)
    m.app.unmount()
  })

  test('a drop on the composer uploads the dropped file the same way', async () => {
    const m = mountComposer()
    const file = imageFile('dropped.png')

    const event = drop(m.app, [file])
    await settle()

    expect(m.calls).toHaveLength(1)
    expect(m.calls[0]).toEqual({ path: UPLOAD_PATH, body: file, contentType: 'image/png' })
    // Taking the drop means the browser must not navigate to the file instead.
    expect(event.defaultPrevented).toBe(true)
    m.app.unmount()
  })

  test('a drop the attach control already handled is not uploaded a second time', async () => {
    const m = mountComposer()

    // A drop on the attach control bubbles to the composer's container, already marked handled by the control's own
    // `.prevent`; the composer must not feed the same files in again.
    drop(m.app, [imageFile('dropped.png')], true)
    await settle()

    expect(m.postRaw).not.toHaveBeenCalled()
    m.app.unmount()
  })

  test('AC-11: without the upload permission there is no attach control and a pasted or dropped image uploads nothing', async () => {
    const m = mountComposer({ canUploadImages: false })

    expect(m.app.one('[data-testid="thread-image-attach-button"]')).toBeUndefined()
    paste(m.app, [imageFile('shot.png')])
    const event = drop(m.app, [imageFile('dropped.png')])
    await settle()

    expect(m.postRaw).not.toHaveBeenCalled()
    expect(chips(m.app)).toHaveLength(0)
    // An ignored drop is still not a browser navigation.
    expect(event.defaultPrevented).toBe(true)
    m.app.unmount()
  })
})
