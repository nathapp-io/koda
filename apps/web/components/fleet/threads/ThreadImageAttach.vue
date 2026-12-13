<script setup lang="ts">
/**
 * thread-images US-013: the images one message is about to carry.
 *
 * Each image uploads as soon as it is added, so a send only names ids. A chip previews the local
 * file — an unattached upload has no read route, so the API cannot serve it yet — and holds the
 * file's own name and size while the upload runs. The parent owns the draft message: this control
 * emits `update:images` with the ids that finished (a chip removed while uploading never comes back)
 * and `busy` while any upload runs, which is what disables Send in US-014.
 *
 * Files arrive from a paste (`handlePaste`), a drop (`handleDrop`) or the hidden picker, all of which
 * the composer and the new-thread pages also drive through the exposed seam rather than their own
 * file handling.
 */
import { Paperclip } from 'lucide-vue-next'
import { draftUploadsKey } from '~/composables/useThreadStartDraft'
import { computed, inject, onBeforeUnmount, ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { IMAGE_ACCEPT, THREAD_IMAGE_LIMITS, checkImageFile, discardThreadImage, filesFrom, uploadThreadImage } from '~/lib/thread-image-upload'
import type { FileListLike, ThreadImageRefusal } from '~/lib/thread-image-upload'

/** Why the control refuses to add a file: the per-file reasons, plus the message's own two caps. */
type AttachRefusal = ThreadImageRefusal | 'full' | 'total'

/** One image of the message being written. */
interface DraftImage {
  /** Local identity: the upload's own id is only known once it answers. */
  key: string
  name: string
  /** The local object URL previewed in the chip; '' when there is none (SSR). */
  previewUrl: string
  sizeBytes: number
  state: 'uploading' | 'uploaded' | 'failed'
  /** 0 until the upload answers: fetch reports no byte progress. */
  progress: number
  id: string | null
  /** The API's own message for a failed upload; never rendered as markup. */
  error: string | null
}

const props = defineProps<{
  compact?: boolean
  /** The upload path `postRaw` POSTs to: `/projects/<slug>/thread-images` or `/thread-images`. */
  uploadPath: string
  /**
   * True while the parent's submission is on the wire: chips cannot be removed, because removing one deletes
   * its upload and the submission names it (review round 2).
   */
  locked?: boolean
}>()

const emit = defineEmits<{
  /** The ids of the images currently attached, in the order they were added. */
  (event: 'update:images', ids: string[]): void
  /** True while at least one upload runs. */
  (event: 'busy', busy: boolean): void
}>()

const { t } = useI18n()
const { $api } = useApi()

const uploads = inject(draftUploadsKey, null)
const images = ref<DraftImage[]>((uploads?.value ?? []).map(image => ({
  ...image, key: 'saved-' + image.id, previewUrl: '', state: 'uploaded', progress: 100, error: null,
})))
const refusal = ref<AttachRefusal | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
/** Chip identity: never the upload's id, which a failed upload never gets. */
let keySeed = 0
/**
 * The uploads whose request is still on the wire. Tracked apart from `images` on purpose: a chip can be
 * removed while its request runs, and the control is not idle until that request settles.
 */
const inFlight = new Set<string>()
/** The last `busy` value the parent was told, so only changes are emitted. */
let lastBusy = false

const refusalText = computed(() => refusal.value === null ? '' : t(`fleet.threads.images.refused.${refusal.value}`))

/** Tells the parent that an upload started or settled, once per change. */
function syncBusy(): void {
  const next = inFlight.size > 0
  if (next === lastBusy) return
  lastBusy = next
  emit('busy', next)
}

/** The ids of the images that finished uploading. */
function uploadedIds(): string[] {
  return images.value.flatMap((image) => (image.state === 'uploaded' && image.id !== null ? [image.id] : []))
}

function emitImages(): void {
  if (uploads) {
    uploads.value = images.value.flatMap(({ state, id, name, sizeBytes }) =>
      state === 'uploaded' && id ? [{ id, name, sizeBytes }] : [])
  }
  emit('update:images', uploadedIds())
}

/** The bytes the message already reserves, uploads still running included. */
function totalBytes(): number {
  return images.value.reduce((sum, image) => sum + image.sizeBytes, 0)
}

/** Object URLs exist only in the browser: on the server a chip renders without a preview. */
function previewUrlFor(file: File): string {
  if (import.meta.client !== true || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return ''
  return URL.createObjectURL(file)
}

function releasePreview(url: string): void {
  if (url === '' || typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return
  URL.revokeObjectURL(url)
}

/**
 * Adds files the way a paste, a drop or the file picker hands them over: each one is checked against
 * the API's limits first, added as a chip (which reserves its count and bytes while it uploads) and
 * uploaded at once. A refused file uploads nothing and leaves the refusal key on screen.
 */
function addFiles(files: readonly File[] | null | undefined): void {
  if (files === null || files === undefined) return
  refusal.value = null
  for (const file of Array.from(files)) attach(file)
}

function attach(file: File): void {
  const refused = checkImageFile(file)
  if (refused !== null) {
    refusal.value = refused
    return
  }
  if (images.value.length >= THREAD_IMAGE_LIMITS.maxImages) {
    refusal.value = 'full'
    return
  }
  if (totalBytes() + file.size > THREAD_IMAGE_LIMITS.maxMessageBytes) {
    refusal.value = 'total'
    return
  }
  keySeed += 1
  const draft: DraftImage = {
    key: `image-${keySeed}`,
    name: file.name,
    previewUrl: previewUrlFor(file),
    sizeBytes: file.size,
    state: 'uploading',
    progress: 0,
    id: null,
    error: null,
  }
  images.value = [...images.value, draft]
  inFlight.add(draft.key)
  syncBusy()
  void upload(draft.key, file)
}

/**
 * Uploads one chip's file and records the answer on that chip.
 *
 * A chip the person removed while its upload ran is gone from `images`: its answer is dropped, so a
 * late result can neither bring the chip back nor add an id the parent would send.
 */
async function upload(key: string, file: File): Promise<void> {
  try {
    const image = await uploadThreadImage($api, props.uploadPath, file)
    if (patch(key, { state: 'uploaded', progress: 100, id: image.id })) emitImages()
    // Removed while uploading: nothing will ever send it, so release its quota slot now (R5).
    else discard(image.id)
  }
  catch (err: unknown) {
    if (patch(key, { state: 'failed', error: extractApiError(err) })) emitImages()
  }
  finally {
    // The request is off the wire, whether or not its chip is still on screen: only now is this
    // upload no longer in flight.
    inFlight.delete(key)
    syncBusy()
  }
}

/** Applies a change to a chip that is still there; false when it was removed meanwhile. */
function patch(key: string, next: Partial<DraftImage>): boolean {
  const live = images.value.find((image) => image.key === key)
  if (live === undefined) return false
  Object.assign(live, next)
  return true
}

/**
 * Ids a submission named that is still undecided (a send held for approval): removing their chip drops them from
 * the draft but never deletes the upload, which the approved message will attach (review round 2). The nightly
 * sweep removes one the approval never uses.
 */
const heldOnServer = new Set<string>()

function holdOnServer(ids: readonly string[]): void {
  for (const id of ids) heldOnServer.add(id)
}

/** Releases an upload's quota slot unless a pending submission still names it. */
function discard(id: string): void {
  if (!heldOnServer.has(id)) void discardThreadImage($api, props.uploadPath, id)
}

function remove(key: string): void {
  if (props.locked === true) return
  const target = images.value.find((image) => image.key === key)
  if (target === undefined) return
  releasePreview(target.previewUrl)
  images.value = images.value.filter((image) => image.key !== key)
  // An uploaded image would hold a slot of the unattached quota until the nightly sweep (R5).
  if (target.id !== null) discard(target.id)
  emitImages()
  syncBusy()
}

/**
 * Forgets the chips the message that just sent carried, and only those: the send named their ids, so they must not
 * travel again. Every other chip stays — one added while the send was on the wire, and one whose upload had not
 * answered when the send left (it has no id yet, so no send can have named it). Identity is the chip's own key, never
 * its id, so an unfinished upload can never be mistaken for a sent one.
 *
 * Nothing is emitted when no chip matched, so a text-only send leaves the control exactly as it was.
 */
function clearSent(sentIds: readonly string[]): void {
  const sent = new Set(sentIds)
  const kept: DraftImage[] = []
  for (const image of images.value) {
    if (image.id !== null && sent.has(image.id)) releasePreview(image.previewUrl)
    else kept.push(image)
  }
  // Unchanged: no emit, no busy re-read. A removed chip had an id, so its upload had already settled.
  if (kept.length === images.value.length) return
  images.value = kept
  emitImages()
}

/**
 * Forgets every image: the whole draft message's attachments, sent or not.
 *
 * Uploads still on the wire keep running (nothing here cancels a request), so the control stays busy
 * until each one settles — a cleared chip is not an idle control.
 */
function reset(): void {
  for (const image of images.value) releasePreview(image.previewUrl)
  images.value = []
  refusal.value = null
  emitImages()
  syncBusy()
}

/** Feeds the clipboard's files in; a paste with no image is left to the composer's own handling. */
function handlePaste(event: { clipboardData?: FileListLike | null, preventDefault?: () => void } | null | undefined): void {
  const files = filesFrom(event?.clipboardData)
  if (files.length === 0) return
  event?.preventDefault?.()
  addFiles(files)
}

function handleDrop(event: { dataTransfer?: FileListLike | null, preventDefault?: () => void } | null | undefined): void {
  event?.preventDefault?.()
  addFiles(filesFrom(event?.dataTransfer))
}

function onFileInputChange(event: Event): void {
  const input = event.target as HTMLInputElement | null
  const files = input?.files
  if (files !== null && files !== undefined) addFiles(Array.from(files))
  // Picking the same file again must still fire change, so the picker starts empty every time.
  if (input !== null) input.value = ''
}

function openFilePicker(): void {
  fileInput.value?.click()
}

onBeforeUnmount(() => {
  for (const image of images.value) releasePreview(image.previewUrl)
})

// The seam US-014 (composer) and US-016 (new-thread pages) drive: paste and drop they receive, the chips one sent
// message takes with it (`clearSent`), and a whole reset.
defineExpose({ addFiles, handlePaste, handleDrop, clearSent, reset, holdOnServer })
</script>

<template>
  <div :class="props.compact ? 'contents' : 'space-y-2'" data-testid="thread-image-attach" @dragover.prevent @drop.prevent="handleDrop">
    <ul v-if="images.length > 0" class="flex w-full flex-wrap gap-2" data-testid="thread-image-list">
      <li
        v-for="image in images"
        :key="image.key"
        class="flex items-center gap-2 rounded-md border border-border p-1"
        data-testid="thread-image-chip"
      >
        <img
          v-if="image.previewUrl !== ''"
          :src="image.previewUrl"
          :alt="image.name"
          class="h-12 w-12 rounded object-cover"
        >
        <span v-else class="h-12 w-12 rounded bg-muted" aria-hidden="true" />
        <div class="min-w-0 flex-1 space-y-1">
          <p class="truncate text-xs" data-testid="thread-image-name">{{ image.name }}</p>
          <div
            v-if="image.state === 'uploading'"
            class="h-1 w-full overflow-hidden rounded bg-muted"
            role="progressbar"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-valuenow="image.progress"
            :aria-label="t('fleet.threads.images.progress', { percent: image.progress })"
            data-testid="thread-image-progress"
          >
            <div class="h-full bg-primary transition-all" :style="{ width: `${image.progress}%` }" />
          </div>
          <p v-if="image.state === 'uploading'" class="text-xs text-muted-foreground">
            {{ t('fleet.threads.images.uploading') }}
          </p>
          <p
            v-else-if="image.state === 'failed'"
            class="text-xs text-status-rejected"
            role="alert"
            data-testid="thread-image-error"
          >{{ image.error }}</p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          :aria-label="t('fleet.threads.images.remove', { name: image.name })"
          data-testid="thread-image-remove"
          :disabled="props.locked === true"
          @click="remove(image.key)"
        >
          <span aria-hidden="true">×</span>
        </Button>
      </li>
    </ul>
    <p v-if="refusalText !== ''" class="text-xs text-status-rejected" role="alert" data-testid="thread-image-refusal">
      {{ refusalText }}
    </p>
    <input
      ref="fileInput"
      type="file"
      class="hidden"
      :accept="IMAGE_ACCEPT"
      multiple
      data-testid="thread-image-input"
      @change="onFileInputChange"
    >
    <div class="flex items-center gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        :aria-label="t('fleet.threads.images.attach')"
        :title="t('fleet.threads.images.attachHint')"
        :disabled="props.locked"
        data-testid="thread-image-attach-button"
        @click="openFilePicker"
      >
        <Paperclip v-if="props.compact" class="h-4 w-4" aria-hidden="true" />
        <template v-else>{{ t('fleet.threads.images.attach') }}</template>
      </Button>
      <span :class="props.compact ? 'sr-only' : 'text-xs text-muted-foreground'">{{ t('fleet.threads.images.attachHint') }}</span>
    </div>
  </div>
</template>
