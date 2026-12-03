/**
 * thread-images US-013: the client side of an image attachment.
 *
 * An image uploads as raw bytes as soon as it is attached (the upload route takes the file itself as
 * the request body), so the browser needs no base64, no client-side hash and no `crypto.subtle` —
 * which needs a secure context the web app does not assume. The API sniffs the stored type from the
 * bytes; the browser only checks what a person can be told before a byte travels.
 *
 * The limits mirror `THREAD_IMAGE_LIMITS` in `packages/fleet-protocol/src/threads.ts` (the constant
 * the API and the runner read). The web has no generated client, so this is a hand-written mirror,
 * like `lib/thread-types.ts`; `tests/lib/thread-image-upload.spec.ts` pins the two together.
 */
export const THREAD_IMAGE_LIMITS = {
  maxImages: 10,
  maxImageBytes: 3_932_160,
  maxMessageBytes: 15_728_640,
  mimeTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
} as const

/** The `accept` value of the file picker: exactly the four types the API keeps. */
export const IMAGE_ACCEPT: string = THREAD_IMAGE_LIMITS.mimeTypes.join(',')

/** Why a file is refused before it is uploaded: not one of the four types, or over the per-image cap. */
export type ThreadImageRefusal = 'type' | 'tooLarge'

/** One accepted upload, as the upload route answers it (`ThreadImageDto` in the API). */
export interface ThreadImageDto {
  /** The id a send names in `imageIds`. */
  id: string
  /** The type the API sniffed from the bytes, never the declared Content-Type. */
  mime: string
  sizeBytes: number
  /** Null for JPEG, whose dimensions the API does not read. */
  width: number | null
  height: number | null
}

/**
 * The slice of `useApi().$api` an upload needs. Declared structurally so this module — and the tests
 * that cover it — need no Nuxt auto-import.
 */
export interface ThreadImageApi {
  postRaw: <T = unknown>(path: string, body: Blob, contentType: string) => Promise<T>
  delete: <T = unknown>(path: string) => Promise<T>
}

/** A clipboard or drag payload, as much of it as reading files needs. */
export interface FileListLike {
  files?: ArrayLike<File> | null
  items?: ArrayLike<ClipboardItemLike> | null
}

/** One entry of a `DataTransferItemList` / `DataTransferItemList`-alike. */
export interface ClipboardItemLike {
  kind?: string
  getAsFile?: () => File | null
}

/**
 * Why `file` cannot be attached, or null when it can.
 *
 * The type is checked before the size, so a huge SVG is refused for the reason a person can act on
 * (`type`), and only the two fields a `File` already carries are read.
 */
export function checkImageFile(file: Pick<File, 'type' | 'size'>): ThreadImageRefusal | null {
  if (!(THREAD_IMAGE_LIMITS.mimeTypes as readonly string[]).includes(file.type)) return 'type'
  if (file.size > THREAD_IMAGE_LIMITS.maxImageBytes) return 'tooLarge'
  return null
}

/**
 * Uploads one file and answers the image the API stored.
 *
 * The body is the file itself with its own type as `Content-Type`: the route streams raw bytes into
 * the artifact store, and the declared type only selects a parser (the API trusts the bytes, not it).
 * A failure propagates unchanged so the caller can show the API's own error.
 */
export async function uploadThreadImage(
  api: ThreadImageApi,
  uploadPath: string,
  file: File,
): Promise<ThreadImageDto> {
  return api.postRaw<ThreadImageDto>(uploadPath, file, file.type)
}

/**
 * Pre-release review R5: removes an unsent upload (`DELETE <uploadPath>/<id>`), which frees its slot in the
 * per-user unattached quota. Best-effort: a failure is ignored, and the nightly sweep is the backstop.
 */
export async function discardThreadImage(api: ThreadImageApi, uploadPath: string, id: string): Promise<void> {
  try {
    await api.delete(`${uploadPath}/${id}`)
  }
  catch {
    // The chip is already gone; the stale-upload sweep removes the row later.
  }
}

/**
 * The files a paste or drop event carries.
 *
 * A paste exposes them on `clipboardData`, a drop on `dataTransfer`, and both are a `DataTransfer`:
 * `files` is the ordinary answer, and `items` is the fallback some browsers use for clipboard images
 * (an item that is not a file, or answers no file, is skipped).
 */
export function filesFrom(payload: FileListLike | null | undefined): File[] {
  if (payload === null || payload === undefined) return []
  const files = toArray(payload.files)
  if (files.length > 0) return files
  return toArray(payload.items)
    .filter((item) => item.kind === undefined || item.kind === 'file')
    .map((item) => item.getAsFile?.() ?? null)
    .filter((file): file is File => file !== null)
}

/** An `ArrayLike` (a `FileList`, a plain array) as a real array; nothing means no files. */
function toArray<T>(list: ArrayLike<T> | null | undefined): T[] {
  return list === null || list === undefined ? [] : Array.from(list)
}
