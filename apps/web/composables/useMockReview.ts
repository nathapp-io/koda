/**
 * The viewer's review state: comment mode, the composer, the reply and edit drafts, the pins, and the send.
 *
 * Drafts live here, not in the components, so a reload of the comments or a move of a comment between groups never
 * loses what someone is typing.
 */
import { computed, nextTick, ref, watch, type Ref } from 'vue'
import type { MockComments, WriteResult } from '~/composables/useMockComments'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'
import { unsentOf } from '~/lib/mock-comment-view'
import type { MockAnchor } from '~/lib/mock-comment-types'
import { pinsFor } from '~/lib/mock-frame-protocol'

export interface MockComposerDraft {
  /** The version the comment is on: the one shown when the composer opened. */
  version: number
  anchor: MockAnchor | null
  body: string
}

export type CommentTab = 'open' | 'resolved'
type Drafts = Readonly<Record<string, string>>

const withDraft = (drafts: Drafts, id: string, value: string | null): Drafts => {
  const { [id]: _previous, ...rest } = drafts
  return value === null ? rest : { ...rest, [id]: value }
}

export function useMockReview(
  slug: string,
  mockId: string,
  store: MockComments,
  version: Ref<number | null>,
) {
  const { t } = useI18n()
  const { confirm } = useConfirm()
  const held = useHeldRequests()
  const holdKey = `mock.comments.send:${mockId}`

  const commenting = ref(false)
  const composer = ref<MockComposerDraft | null>(null)
  const replyDrafts = ref<Drafts>({})
  const editDrafts = ref<Drafts>({})
  const tab = ref<CommentTab>('open')
  const sheetOpen = ref(false)
  const hotId = ref<string | null>(null)
  const missingIds = ref<ReadonlySet<string>>(new Set())
  const busy = ref(false)
  const error = ref<string | null>(null)
  const notice = ref<string | null>(null)

  const pinned = computed(() => pinsFor(store.comments.value, hotId.value))
  const openCount = computed(() => store.comments.value.filter(entry => entry.resolvedAt === null).length)
  const unsent = computed(() => unsentOf(store.comments.value))
  const fingerprint = computed(() => requestFingerprint(
    unsent.value.map(({ id, body, editedAt }) => ({ id, body, editedAt }))))
  /** The approval request holding a send of exactly these comments, or null. */
  const heldRequestId = computed(() =>
    held.isHeld(holdKey, fingerprint.value) ? held.held(holdKey)?.requestId ?? null : null)

  // The frame reports on the document it shows: another version starts with nothing reported.
  watch(version, () => {
    missingIds.value = new Set()
    hotId.value = null
    commenting.value = false
  })

  const openComposer = (anchor: MockAnchor | null): void => {
    if (version.value === null) return
    composer.value = { version: version.value, anchor, body: composer.value?.body ?? '' }
    commenting.value = false
    sheetOpen.value = true
  }

  const toggleCommenting = (): void => {
    commenting.value = !commenting.value
    if (commenting.value) sheetOpen.value = false
  }

  const cancel = (): void => {
    composer.value = null
    commenting.value = false
  }

  /** A pick opens the composer only; the person still has to press Comment. */
  const onPick = (anchor: MockAnchor): void => {
    if (commenting.value) openComposer(anchor)
  }

  const onPlaced = (missing: number[]): void => {
    missingIds.value = new Set([...pinned.value.numberOf].filter(([, n]) => missing.includes(n)).map(([id]) => id))
  }

  const onPin = async (n: number): Promise<void> => {
    const id = [...pinned.value.numberOf].find(([, number]) => number === n)?.[0]
    if (!id) return
    hotId.value = id
    tab.value = 'open'
    sheetOpen.value = true
    await nextTick()
    if (typeof document !== 'undefined') {
      document.getElementById(`mock-comment-${id}`)?.scrollIntoView?.({ block: 'nearest' })
    }
  }

  /** One write at a time; a refusal is shown and the draft stays. */
  const run = async (call: () => Promise<WriteResult>, done: () => void = () => undefined): Promise<void> => {
    if (busy.value) return
    busy.value = true
    error.value = null
    try {
      const result = await call()
      if (result.ok) done()
      else error.value = result.error
    } finally {
      busy.value = false
    }
  }

  const save = (): Promise<void> => {
    const draft = composer.value
    const body = draft?.body.trim()
    if (!draft || !body) return Promise.resolve()
    return run(() => store.create({ version: draft.version, anchor: draft.anchor, body }), () => {
      composer.value = null
    })
  }

  const setComposerBody = (body: string): void => {
    if (composer.value) composer.value = { ...composer.value, body }
  }
  const setReplyDraft = (id: string, value: string | null): void => {
    replyDrafts.value = withDraft(replyDrafts.value, id, value)
  }
  const setEditDraft = (id: string, value: string | null): void => {
    editDrafts.value = withDraft(editDrafts.value, id, value)
  }

  const submitReply = (id: string): Promise<void> => {
    const body = replyDrafts.value[id]?.trim()
    return body ? run(() => store.reply(id, body), () => setReplyDraft(id, null)) : Promise.resolve()
  }
  const submitEdit = (id: string): Promise<void> => {
    const body = editDrafts.value[id]?.trim()
    return body ? run(() => store.edit(id, body), () => setEditDraft(id, null)) : Promise.resolve()
  }
  const resolve = (id: string, resolved: boolean): Promise<void> => run(() => store.setResolved(id, resolved))
  const remove = async (id: string): Promise<void> => {
    const confirmed = await confirm({
      title: t('fleet.mocks.comments.deleteTitle'),
      body: t('fleet.mocks.comments.deleteBody'),
      confirmLabel: t('fleet.mocks.comments.delete'),
      destructive: true,
    })
    if (confirmed) await run(() => store.remove(id))
  }

  const send = async (): Promise<void> => {
    if (busy.value) return
    busy.value = true
    error.value = null
    notice.value = null
    const submitted = fingerprint.value
    try {
      const outcome = await store.send()
      if (outcome.kind === 'held') held.hold(holdKey, { requestId: outcome.requestId, fingerprint: submitted })
      else if (outcome.kind === 'refused') error.value = outcome.error
      else if (outcome.kind === 'sent') notice.value = t('fleet.mocks.send.sent', { n: outcome.n })
      else notice.value = t(`fleet.mocks.send.${outcome.kind}`)
      if (outcome.kind !== 'held') held.release(holdKey)
    } finally {
      busy.value = false
    }
  }

  return {
    commenting, composer, replyDrafts, editDrafts, tab, sheetOpen, hotId, missingIds, busy, error, notice,
    pinned, openCount, unsent, heldRequestId,
    openComposer, toggleCommenting, cancel, onPick, onPlaced, onPin, save, setComposerBody,
    setReplyDraft, setEditDraft, submitReply, submitEdit, resolve, remove, send,
  }
}

export type MockReview = ReturnType<typeof useMockReview>
