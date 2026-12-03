import { describe, expect, test, jest } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { Mounted } from '../helpers/mount-sfc'
import { i18nStub, uiStubs } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'
import type { ThreadImageDto } from '~/lib/thread-image-upload'

/**
 * thread-images US-013 AC-6..AC-11: `components/fleet/threads/ThreadImageAttach.vue` — the attach
 * control one message's images are chosen in.
 *
 * Contract: props `uploadPath: string`; emits `update:images` with the ids that finished uploading
 * and `busy` while any upload runs; a chip per file with its local preview, name, progress and a
 * remove button; files arrive through a paste, a drop or the hidden file picker, which are also
 * exposed (`addFiles` / `handlePaste` / `handleDrop` / `clearSent` / `reset`) for US-014 and US-016 to reuse.
 *
 * `$api` is stubbed per test (the control uploads as soon as a file is added), and the i18n stub
 * returns the key, so a refusal assertion names the exact key the control renders.
 */

const attachFile = webFile('components', 'fleet', 'threads', 'ThreadImageAttach.vue')
const UPLOAD_PATH = '/projects/p/thread-images'

/** One upload request the control made. */
interface UploadCall {
  path: string
  body: Blob
  contentType: string
}

/** A `$api` double that records every postRaw call and answers through `answer`. */
function stubbedApi(
  answer: (call: UploadCall) => Promise<ThreadImageDto> = async (call) => ({
    id: `img_${call.body.size}`,
    mime: call.contentType,
    sizeBytes: call.body.size,
    width: null,
    height: null,
  }),
) {
  const calls: UploadCall[] = []
  const postRaw = jest.fn((path: string, body: Blob, contentType: string) => {
    const call = { path, body, contentType }
    calls.push(call)
    return answer(call)
  })
  return { calls, postRaw }
}

/** An upload answer for a given id. */
const uploaded = (id: string, mime = 'image/png'): ThreadImageDto => ({ id, mime, sizeBytes: 1_000, width: 4, height: 3 })

/** A real `File`, because the control previews it through an object URL and posts it as the body. */
const imageFile = (name: string, type = 'image/png', bytes = 1_000): File =>
  new File([new Uint8Array(bytes)], name, { type })

const mountAttach = (postRaw: unknown, del: unknown = jest.fn(async () => undefined), props: Record<string, unknown> = {}): Mounted =>
  mountSfc(attachFile, {
    props: { uploadPath: UPLOAD_PATH, ...props },
    components: uiStubs,
    // The real extractApiError, so a failed upload shows the API's own message (AC-11).
    alias: { '~/composables/useApi': apiModule },
    globals: {
      useI18n: () => i18nStub(),
      useApi: () => ({ $api: { postRaw, delete: del } }),
    },
  })

/** Lets the upload promises, Vue's scheduler and the component's own awaits settle. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
}

/** The image-id list of every `update:images` emit, in order. */
const emittedIds = (app: Mounted): string[][] =>
  app.emitted('update:images').map((args) => args[0] as string[])

/** The ids of the last `update:images` emit. */
const lastIds = (app: Mounted): string[] => emittedIds(app).at(-1) ?? []

const chips = (app: Mounted): ReturnType<Mounted['find']> => app.find('[data-testid="thread-image-chip"]')

/** The seam the composer and the new-thread pages call (US-014 / US-016). */
function exposed(app: Mounted): Record<string, unknown> {
  return app.instance()?.expose ?? {}
}

/** Pastes files the way a browser does: the files ride on `clipboardData`. */
function paste(app: Mounted, files: File[]): void {
  (exposed(app).handlePaste as (event: unknown) => void)({ clipboardData: { files }, preventDefault: () => undefined })
}

/** Drops files the way a browser does: they ride on `dataTransfer`. */
function drop(app: Mounted, files: File[]): void {
  (exposed(app).handleDrop as (event: unknown) => void)({ dataTransfer: { files }, preventDefault: () => undefined })
}

/** Picks files through the hidden input's change handler. */
function pick(app: Mounted, files: File[]): void {
  const input = app.one('[data-testid="thread-image-input"]')
  const onChange = input?.props.onChange
  if (typeof onChange !== 'function') throw new Error('the file input has no change handler')
  ;(onChange as (event: unknown) => void)({ target: { files, value: 'C:\\fakepath\\shot.png' } })
}

describe('US-013 AC-6..AC-11: ThreadImageAttach', () => {
  test('AC-6: a pasted PNG uploads to its path and update:images names the returned id', async () => {
    const { calls, postRaw } = stubbedApi(async () => uploaded('img_1'))
    const app = mountAttach(postRaw)
    const file = imageFile('shot.png')

    paste(app, [file])
    await settle()

    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({ path: UPLOAD_PATH, body: file, contentType: 'image/png' })
    expect(emittedIds(app)).toEqual([['img_1']])
    expect(chips(app)).toHaveLength(1)
    app.unmount()
  })

  test('AC-7: busy is true while an upload is in flight and false after it settles', async () => {
    let resolveUpload: ((image: ThreadImageDto) => void) | undefined
    const { postRaw } = stubbedApi(() => new Promise<ThreadImageDto>((resolve) => { resolveUpload = resolve }))
    const app = mountAttach(postRaw)

    paste(app, [imageFile('shot.png')])
    await settle()
    expect(app.emitted('busy')).toEqual([[true]])

    resolveUpload?.(uploaded('img_1'))
    await settle()
    expect(app.emitted('busy')).toEqual([[true], [false]])
    app.unmount()
  })

  test('AC-8: an SVG shows the refused.type text and is never uploaded', async () => {
    const { calls, postRaw } = stubbedApi(async () => uploaded('img_1'))
    const app = mountAttach(postRaw)

    paste(app, [imageFile('logo.svg', 'image/svg+xml')])
    await settle()

    expect(calls).toHaveLength(0)
    expect(app.text()).toContain('fleet.threads.images.refused.type')
    expect(chips(app)).toHaveLength(0)
    expect(app.emitted('update:images')).toEqual([])
    app.unmount()
  })

  test('AC-9: holding 10 images refuses an 11th without an upload call', async () => {
    let next = 0
    const { calls, postRaw } = stubbedApi(async () => uploaded(`img_${++next}`))
    const app = mountAttach(postRaw)

    for (let i = 1; i <= 10; i += 1) paste(app, [imageFile(`shot-${i}.png`)])
    await settle()
    expect(calls).toHaveLength(10)
    expect(chips(app)).toHaveLength(10)

    paste(app, [imageFile('eleventh.png')])
    await settle()

    expect(calls).toHaveLength(10)
    expect(chips(app)).toHaveLength(10)
    expect(app.text()).toContain('fleet.threads.images.refused.full')
    expect(lastIds(app)).toHaveLength(10)
    app.unmount()
  })

  test('AC-10: removing a chip emits update:images without that id', async () => {
    let next = 0
    const { postRaw } = stubbedApi(async () => uploaded(`img_${++next}`))
    const app = mountAttach(postRaw)

    paste(app, [imageFile('first.png')])
    await settle()
    paste(app, [imageFile('second.png')])
    await settle()
    expect(lastIds(app)).toEqual(['img_1', 'img_2'])

    const remove = app.find('[data-testid="thread-image-remove"]')[0]
    expect(remove).toBeDefined()
    ;(remove?.props.onClick as () => void)()

    await settle()
    expect(lastIds(app)).toEqual(['img_2'])
    expect(chips(app)).toHaveLength(1)
    app.unmount()
  })

  test('AC-11: a failed upload shows the API error on its chip and emits no id for it', async () => {
    const refusal = new ApiError(40004, 'Only PNG, JPEG, GIF and WebP images can be uploaded', undefined, 415)
    const { postRaw } = stubbedApi(async () => { throw refusal })
    const app = mountAttach(postRaw)

    paste(app, [imageFile('shot.png')])
    await settle()

    const error = app.one('[data-testid="thread-image-error"]')
    expect(error).toBeDefined()
    expect(error ? app.textOf(error) : '').toContain('Only PNG, JPEG, GIF and WebP images can be uploaded')
    expect(emittedIds(app).flat()).not.toContain('img_1')
    expect(chips(app)).toHaveLength(1)
    app.unmount()
  })
})

describe('US-013: the paste/drop/add/reset seam and the chip', () => {
  test('a dropped PNG uploads the same way a pasted one does', async () => {
    const { calls, postRaw } = stubbedApi(async () => uploaded('img_1'))
    const app = mountAttach(postRaw)

    drop(app, [imageFile('dropped.png')])
    await settle()

    expect(calls).toHaveLength(1)
    expect(lastIds(app)).toEqual(['img_1'])
    app.unmount()
  })

  test('the hidden file input takes several images at once', async () => {
    let next = 0
    const { calls, postRaw } = stubbedApi(async () => uploaded(`img_${++next}`))
    const app = mountAttach(postRaw)

    pick(app, [imageFile('a.png'), imageFile('b.png', 'image/jpeg')])
    await settle()

    expect(calls.map((call) => call.contentType)).toEqual(['image/png', 'image/jpeg'])
    expect(lastIds(app)).toEqual(['img_1', 'img_2'])
    app.unmount()
  })

  test('the file input only offers the four accepted types', () => {
    const app = mountAttach(stubbedApi().postRaw)
    const input = app.one('[data-testid="thread-image-input"]')

    expect(input?.props.accept).toBe('image/png,image/jpeg,image/gif,image/webp')
    // A bare `multiple` attribute renders as the empty string, which is what makes it true in HTML.
    expect(input?.props).toHaveProperty('multiple')
    app.unmount()
  })

  test('images that would total more than the message cap are refused as refused.total', async () => {
    const { calls, postRaw } = stubbedApi(async () => uploaded('img_1'))
    const app = mountAttach(postRaw)

    // Four of the largest images fill the 15,728,640-byte message cap with nothing left for a fifth.
    for (let i = 1; i <= 4; i += 1) paste(app, [imageFile(`big-${i}.png`, 'image/png', 3_932_160)])
    await settle()
    expect(calls).toHaveLength(4)

    paste(app, [imageFile('one-more.png')])
    await settle()

    expect(calls).toHaveLength(4)
    expect(app.text()).toContain('fleet.threads.images.refused.total')
    app.unmount()
  })

  test('reset clears the chips, revokes their previews and emits an empty id list', async () => {
    const createObjectURL = jest.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview-1')
    const revokeObjectURL = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const { postRaw } = stubbedApi(async () => uploaded('img_1'))
    const app = mountAttach(postRaw)

    paste(app, [imageFile('shot.png')])
    await settle()
    expect(lastIds(app)).toEqual(['img_1'])

    ;(exposed(app).reset as () => void)()
    await settle()

    expect(chips(app)).toHaveLength(0)
    expect(lastIds(app)).toEqual([])
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview-1')

    createObjectURL.mockRestore()
    revokeObjectURL.mockRestore()
    app.unmount()
  })

  test('clearSent removes only the named chips and keeps an upload that has no id yet', async () => {
    const answers: Array<(image: ThreadImageDto) => void> = []
    const { postRaw } = stubbedApi(() => new Promise<ThreadImageDto>((resolve) => { answers.push(resolve) }))
    const app = mountAttach(postRaw)

    paste(app, [imageFile('sent.png')])
    await settle()
    answers[0]?.(uploaded('img_1'))
    await settle()
    // A second chip is added while its own upload is still on the wire: it has no id yet.
    paste(app, [imageFile('late.png')])
    await settle()
    expect(chips(app)).toHaveLength(2)

    ;(exposed(app).clearSent as (ids: string[]) => void)(['img_1'])
    await settle()

    // The sent chip is gone; the unfinished one stays, and its answer still reaches the parent.
    expect(chips(app)).toHaveLength(1)
    expect(lastIds(app)).toEqual([])
    answers[1]?.(uploaded('img_2'))
    await settle()
    expect(chips(app)).toHaveLength(1)
    expect(lastIds(app)).toEqual(['img_2'])
    app.unmount()
  })

  test('clearSent with no ids emits nothing, so a text-only send leaves the control untouched', async () => {
    const { postRaw } = stubbedApi(async () => uploaded('img_1'))
    const app = mountAttach(postRaw)

    paste(app, [imageFile('shot.png')])
    await settle()
    const before = emittedIds(app).length

    ;(exposed(app).clearSent as (ids: string[]) => void)([])
    await settle()

    expect(chips(app)).toHaveLength(1)
    expect(emittedIds(app)).toHaveLength(before)
    app.unmount()
  })

  test('removing a chip and leaving the page revoke its object URL', async () => {
    const createObjectURL = jest.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview-2')
    const revokeObjectURL = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const { postRaw } = stubbedApi(async () => uploaded('img_1'))
    const app = mountAttach(postRaw)

    paste(app, [imageFile('shot.png')])
    await settle()
    ;(app.find('[data-testid="thread-image-remove"]')[0]?.props.onClick as () => void)()
    await settle()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview-2')

    // A chip still on screen when the page goes away is revoked by the unmount hook.
    createObjectURL.mockReturnValue('blob:preview-3')
    paste(app, [imageFile('other.png')])
    await settle()
    app.unmount()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview-3')

    createObjectURL.mockRestore()
    revokeObjectURL.mockRestore()
  })

  test('a late upload result never resurrects a removed chip, and removing it does not make the control idle', async () => {
    let resolveUpload: ((image: ThreadImageDto) => void) | undefined
    const { postRaw } = stubbedApi(() => new Promise<ThreadImageDto>((resolve) => { resolveUpload = resolve }))
    const app = mountAttach(postRaw)

    paste(app, [imageFile('shot.png')])
    await settle()
    // Removed while its upload is still running: the answer must not bring the chip or its id back.
    ;(app.find('[data-testid="thread-image-remove"]')[0]?.props.onClick as () => void)()
    await settle()

    // F1: the request is still on the wire, so the control is still busy after its chip is gone.
    expect(chips(app)).toHaveLength(0)
    expect(app.emitted('busy')).toEqual([[true]])

    resolveUpload?.(uploaded('img_1'))
    await settle()

    expect(chips(app)).toHaveLength(0)
    expect(emittedIds(app).flat()).not.toContain('img_1')
    expect(app.emitted('busy')).toEqual([[true], [false]])
    app.unmount()
  })
})

describe('pre-release review R5: removing a chip releases its upload', () => {
  const removeFirstChip = (app: Mounted): void => {
    (app.find('[data-testid="thread-image-remove"]')[0]?.props.onClick as () => void)()
  }

  test('removing an uploaded chip deletes its upload, freeing the quota slot', async () => {
    const { postRaw } = stubbedApi(async () => uploaded('img_1'))
    const del = jest.fn(async () => undefined)
    const app = mountAttach(postRaw, del)

    paste(app, [imageFile('shot.png')])
    await settle()
    removeFirstChip(app)
    await settle()

    expect(del).toHaveBeenCalledWith(`${UPLOAD_PATH}/img_1`)
    app.unmount()
  })

  test('a chip removed while uploading deletes the upload once it answers', async () => {
    let resolveUpload: ((image: ThreadImageDto) => void) | undefined
    const { postRaw } = stubbedApi(() => new Promise<ThreadImageDto>((resolve) => { resolveUpload = resolve }))
    const del = jest.fn(async () => undefined)
    const app = mountAttach(postRaw, del)

    paste(app, [imageFile('shot.png')])
    await settle()
    removeFirstChip(app)
    await settle()
    expect(del).not.toHaveBeenCalled()

    resolveUpload?.(uploaded('img_9'))
    await settle()

    expect(del).toHaveBeenCalledWith(`${UPLOAD_PATH}/img_9`)
    app.unmount()
  })

  test('a failed delete is ignored: the chip is still gone and nothing throws', async () => {
    const { postRaw } = stubbedApi(async () => uploaded('img_1'))
    const del = jest.fn(async () => { throw new Error('offline') })
    const app = mountAttach(postRaw, del)

    paste(app, [imageFile('shot.png')])
    await settle()
    removeFirstChip(app)
    await settle()

    expect(del).toHaveBeenCalledTimes(1)
    expect(chips(app)).toHaveLength(0)
    expect(lastIds(app)).toEqual([])
    app.unmount()
  })

  test('removing a chip whose upload failed deletes nothing', async () => {
    const { postRaw } = stubbedApi(async () => { throw new Error('refused') })
    const del = jest.fn(async () => undefined)
    const app = mountAttach(postRaw, del)

    paste(app, [imageFile('shot.png')])
    await settle()
    removeFirstChip(app)
    await settle()

    expect(del).not.toHaveBeenCalled()
    app.unmount()
  })
})

describe('review round 2: uploads a submission names are never discarded', () => {
  const removeButton = (app: Mounted) => app.find('[data-testid="thread-image-remove"]')[0]

  test('while locked the remove button is disabled and a remove does nothing', async () => {
    const { postRaw } = stubbedApi(async () => uploaded('img_1'))
    const del = jest.fn(async () => undefined)
    const app = mountAttach(postRaw, del, { locked: true })

    paste(app, [imageFile('shot.png')])
    await settle()

    expect(removeButton(app)?.props.disabled).toBe(true)
    ;(removeButton(app)?.props.onClick as () => void)()
    await settle()
    expect(chips(app)).toHaveLength(1)
    expect(del).not.toHaveBeenCalled()
    app.unmount()
  })

  test('an id held for a pending approval is removed from the draft but not from the server', async () => {
    const { postRaw } = stubbedApi(async () => uploaded('img_1'))
    const del = jest.fn(async () => undefined)
    const app = mountAttach(postRaw, del)

    paste(app, [imageFile('shot.png')])
    await settle()
    ;(exposed(app).holdOnServer as (ids: string[]) => void)(['img_1'])
    ;(removeButton(app)?.props.onClick as () => void)()
    await settle()

    expect(chips(app)).toHaveLength(0)
    expect(del).not.toHaveBeenCalled()
    app.unmount()
  })
})

