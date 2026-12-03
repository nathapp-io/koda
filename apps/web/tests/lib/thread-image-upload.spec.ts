import { describe, expect, test, jest } from '@jest/globals'
import * as protocol from '@nathapp/fleet-protocol'
import {
  IMAGE_ACCEPT,
  THREAD_IMAGE_LIMITS,
  checkImageFile,
  filesFrom,
  uploadThreadImage,
} from '~/lib/thread-image-upload'
import type { ThreadImageApi, ThreadImageDto } from '~/lib/thread-image-upload'

/**
 * thread-images US-013 AC-1..AC-4: `lib/thread-image-upload.ts` — the client-side half of an image
 * attachment.
 *
 * The checks mirror the API's limits (`THREAD_IMAGE_LIMITS`), so a file the API would refuse is
 * refused before a byte travels. `checkImageFile` reads only the two fields a `File` already has
 * (`type`, `size`), which is why the too-large case needs no 3.75 MiB allocation, and
 * `uploadThreadImage` posts the raw file through `$api.postRaw` and answers the upload's DTO
 * (`ThreadImageDto`, apps/api/src/fleet/threads/images/thread-images.controller.ts).
 */

const PNG = 'image/png'
const SVG = 'image/svg+xml'

/** A file-like value with the only two fields the check reads. */
const fileOf = (type: string, size: number): { type: string, size: number } => ({ type, size })

const imageAnswer = (id: string, mime = PNG, sizeBytes = 1_000): ThreadImageDto =>
  ({ id, mime, sizeBytes, width: 4, height: 3 })

describe('US-013 AC-1..AC-3: checkImageFile mirrors the API limits', () => {
  test('AC-1: a 1,000-byte image/png is accepted', () => {
    expect(checkImageFile(fileOf(PNG, 1_000))).toBeNull()
  })

  test('AC-2: an image/svg+xml file is refused as type', () => {
    expect(checkImageFile(fileOf(SVG, 1_000))).toBe('type')
  })

  test('AC-3: an image/png of 3,932,161 bytes is refused as tooLarge', () => {
    expect(checkImageFile(fileOf(PNG, 3_932_161))).toBe('tooLarge')
  })

  test('every accepted mime type passes, and the boundary size is still accepted', () => {
    for (const mime of THREAD_IMAGE_LIMITS.mimeTypes) {
      expect(checkImageFile(fileOf(mime, THREAD_IMAGE_LIMITS.maxImageBytes))).toBeNull()
    }
  })

  test('a type outside the four is refused whatever its size, and a bigger file is tooLarge', () => {
    expect(checkImageFile(fileOf('application/pdf', 10))).toBe('type')
    expect(checkImageFile(fileOf('', 10))).toBe('type')
    expect(checkImageFile(fileOf(PNG, THREAD_IMAGE_LIMITS.maxImageBytes + 1))).toBe('tooLarge')
  })

  // The web has no generated client, so its limits are a hand-written mirror (like lib/thread-types.ts).
  // This pins them to the protocol package the API and the runner read, so the two cannot drift.
  test('the limits mirror packages/fleet-protocol THREAD_IMAGE_LIMITS', () => {
    expect(THREAD_IMAGE_LIMITS).toEqual({
      maxImages: protocol.THREAD_IMAGE_LIMITS.maxImages,
      maxImageBytes: protocol.THREAD_IMAGE_LIMITS.maxImageBytes,
      maxMessageBytes: protocol.THREAD_IMAGE_LIMITS.maxMessageBytes,
      mimeTypes: protocol.THREAD_IMAGE_LIMITS.mimeTypes,
    })
    expect(IMAGE_ACCEPT).toBe(THREAD_IMAGE_LIMITS.mimeTypes.join(','))
  })
})

describe('US-013 AC-4: uploadThreadImage posts the raw file', () => {
  test('AC-4: it calls postRaw(uploadPath, file, file.type) and answers its DTO', async () => {
    const answer = imageAnswer('img_1')
    const postRaw = jest.fn(async () => answer)
    const api: ThreadImageApi = { postRaw }
    const file = new File([new Uint8Array(1_000)], 'shot.png', { type: PNG })

    await expect(uploadThreadImage(api, '/projects/p/thread-images', file)).resolves.toBe(answer)

    expect(postRaw).toHaveBeenCalledTimes(1)
    expect(postRaw).toHaveBeenCalledWith('/projects/p/thread-images', file, PNG)
    // The body is the file itself, not a copy: the API streams the raw bytes.
    expect(postRaw.mock.calls[0]?.[1]).toBe(file)
  })

  test('an API failure propagates, so the caller can show its error on the chip', async () => {
    const failure = { status: 413, data: { ret: 40004, message: 'threads.imageTooLarge' } }
    const api: ThreadImageApi = { postRaw: jest.fn(async () => { throw failure }) }

    await expect(uploadThreadImage(api, '/thread-images', new File(['x'], 'a.png', { type: PNG }))).rejects.toBe(failure)
  })
})

describe('filesFrom: the files a paste or drop event carries', () => {
  const first = new File(['a'], 'a.png', { type: PNG })
  const second = new File(['b'], 'b.gif', { type: 'image/gif' })

  test('reads files', () => {
    expect(filesFrom({ files: [first, second] })).toEqual([first, second])
  })

  test('falls back to the file items, skipping non-file items and empty answers', () => {
    const items = [
      { kind: 'string', getAsFile: () => null },
      { kind: 'file', getAsFile: () => first },
      { kind: 'file', getAsFile: () => null },
    ]
    expect(filesFrom({ files: [], items })).toEqual([first])
  })

  test('answers an empty list when there is nothing to read', () => {
    expect(filesFrom(null)).toEqual([])
    expect(filesFrom(undefined)).toEqual([])
    expect(filesFrom({})).toEqual([])
    expect(filesFrom({ files: null, items: null })).toEqual([])
  })
})
