import { inject, provide, ref, shallowRef, watch, watchEffect } from 'vue'
import type { InjectionKey, Ref } from 'vue'
import type { FailedOpening } from './useThreadOpening'
import type { ThreadCreateFormValues } from '~/lib/thread-create'

interface UploadedImage { id: string, name: string, sizeBytes: number }
type Fields = Partial<Omit<ThreadCreateFormValues, 'mode'>> & { homeProject?: string }
export interface ThreadStartDraft {
  fields: Fields
  images: UploadedImage[]
  picked: boolean
  failed?: FailedOpening
}

export const threadDraftsKey: InjectionKey<Ref<Map<string, ThreadStartDraft>>> = Symbol('threadDrafts')
export const draftUploadsKey: InjectionKey<Ref<UploadedImage[]>> = Symbol('draftUploads')

export function useLoginDrafts(accountId: () => string | undefined) {
  const drafts = shallowRef(new Map<string, ThreadStartDraft>())
  watch(accountId, () => {
    drafts.value.clear()
    drafts.value = new Map()
  }, { flush: 'sync' })
  return drafts
}

export function useThreadStartDraft(project?: string, ticket?: unknown) {
  // Capture this login's map. A late request from a previous account cannot write to a new one.
  const drafts = inject(threadDraftsKey, null)?.value
  const key = JSON.stringify([project, typeof ticket === 'string' ? ticket : null])
  const saved = drafts?.get(key)
  const images = ref(saved?.images ?? [])
  provide(draftUploadsKey, images)
  const picked = ref(saved?.picked ?? false)
  const completed = ref(false)
  function clear() {
    completed.value = true
    drafts?.delete(key)
  }
  function track(values: Fields, failure: Ref<FailedOpening | undefined>, uploading: Ref<boolean>) {
    if (!drafts) return
    watchEffect(() => {
      if (completed.value) return
      // Keep an explicit allowlist. In particular, never restore elevated repository access.
      const { firstMessage, title, feature, baseRef, kind, repoId, homeProject, maxCostUsd, agent, model, effort } = values
      const fields = { firstMessage, title, feature, baseRef, kind, repoId, homeProject, maxCostUsd, agent, model, effort }
      if (fields.firstMessage || fields.title || fields.feature || fields.baseRef || failure.value || images.value.length || uploading.value) {
        drafts.set(key, { fields, images: images.value, picked: picked.value, failed: failure.value })
      } else drafts.delete(key)
    })
  }
  return { initial: saved?.fields, failed: saved?.failed, picked, track, clear, images, completed }
}
