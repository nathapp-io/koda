/**
 * The viewer's review state: comment mode, the composer, the reply and edit drafts, the pins, and the send.
 *
 * Drafts live here, not in the components, so a reload of the comments or a move of a comment between groups never
 * loses what someone is typing.
 */
import { computed, nextTick, ref, watch, type Ref } from 'vue'
import type { MockComments, WriteResult } from '~/composables/useMockComments'
import { isOpen, unsentOf } from '~/lib/mock-comment-view'
import type { MockAnchor } from '~/lib/mock-comment-types'
import { pinsFor } from '~/lib/mock-frame-protocol'

export interface MockComposerDraft {
  /**
   * The version an anchored comment is on: the one its element was picked on. A comment on the whole mock is saved
   * on the version shown when it is posted.
   */
  version: number
  anchor: MockAnchor | null
  body: string
}

export type CommentTab = 'open' | 'resolved'
type Drafts = Readonly<Record<string, string>>
type DraftKind = 'reply' | 'edit'

/** The write key of the new comment; every other write is keyed by its comment's id. */
const COMPOSER = 'composer'
/** A `pin` message can be forged by the mock, so only this often is one acted on. */
const PIN_GAP_MS = 500

const withDraft = (drafts: Drafts, id: string, value: string | null): Drafts => {
  const { [id]: _previous, ...rest } = drafts
  return value === null ? rest : { ...rest, [id]: value }
}

export function useMockReview(
  store: MockComments,
  version: Ref<number | null>,
  /**
   * Called when a save of the viewer's left something to send: a new comment, a reply to an open comment, an edit of
   * an open top-level comment, or a reopen. A reply gives its parent's id.
   */
  onSaved: (id?: string) => void = () => undefined,
) {
  const { t } = useI18n()
  const { confirm } = useConfirm()

  const commenting = ref(false)
  const composer = ref<MockComposerDraft | null>(null)
  const replyDrafts = ref<Drafts>({})
  const editDrafts = ref<Drafts>({})
  /** The reply or edit box that has the focus. */
  const focusedBox = ref<string | null>(null)
  const tab = ref<CommentTab>('open')
  const sheetOpen = ref(false)
  const hotId = ref<string | null>(null)
  const missingIds = ref<ReadonlySet<string>>(new Set())
  const pendingIds = ref<ReadonlySet<string>>(new Set())
  const sending = ref(false)
  /** The request the last held send waits on, for the inbox link. Whether anything waits comes from the comments. */
  const heldRequestId = ref<string | null>(null)
  let pinHandledAt = -PIN_GAP_MS
  const error = ref<string | null>(null)
  const notice = ref<string | null>(null)

  const pinned = computed(() => pinsFor(store.comments.value, hotId.value))
  const openCount = computed(() => store.comments.value.filter(isOpen).length)
  const unsent = computed(() => unsentOf(store.comments.value))
  const pendingUnsent = computed(() => unsent.value.filter(entry => entry.pendingSend))
  const waiting = computed(() => pendingUnsent.value.length > 0)
  const allPending = computed(() => waiting.value && pendingUnsent.value.length === unsent.value.length)
  const saving = computed(() => pendingIds.value.has(COMPOSER))
  const busy = computed(() => sending.value || pendingIds.value.size > 0)
  const hasText = (drafts: Drafts, id: string, saved = ''): boolean => {
    const typed = drafts[id]?.trim() ?? ''
    return typed !== '' && typed !== saved.trim()
  }
  /**
   * A box holds text the person typed, or has the focus. `saved` is what it opened with: an edit box starts with the
   * comment's text. An empty box, or one left as it opened, does not count.
   */
  const inUse = (kind: DraftKind, drafts: Drafts, id: string, saved = ''): boolean =>
    drafts[id] !== undefined && (focusedBox.value === `${kind}:${id}` || hasText(drafts, id, saved))
  /** Whether a reply or edit box that is on screen passes the test. */
  const someBox = (test: typeof inUse): boolean => {
    const shown = store.comments.value.filter(entry => !entry.deleted)
    return shown.some(entry => test('reply', replyDrafts.value, entry.id))
      || store.comments.value.flatMap(entry => [entry, ...entry.replies])
        .some(entry => !entry.deleted && test('edit', editDrafts.value, entry.id, entry.body))
  }
  /**
   * The person is in the middle of a comment: picking its element, with the composer open, or in a reply or edit box.
   * A draft whose comment was deleted or is gone has no box on screen, so it does not count.
   */
  const unfinished = computed(() => commenting.value || composer.value !== null || someBox(inUse))
  /** Leaving the page would lose text the person typed. */
  const hasDraft = computed(() => Boolean(composer.value?.body.trim())
    || someBox((_kind, drafts, id, saved) => hasText(drafts, id, saved)))

  watch(waiting, (value) => {
    if (!value) heldRequestId.value = null
  })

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
    // A pick during a save would start a second draft holding the text being posted.
    if (saving.value) return
    commenting.value = !commenting.value
    if (commenting.value) sheetOpen.value = false
  }

  /** A draft being saved is kept until the server has answered. */
  const cancel = (): void => {
    if (!saving.value) composer.value = null
    commenting.value = false
  }

  const confirmDiscard = (): Promise<boolean> => confirm({
    title: t('fleet.mocks.comments.discardTitle'),
    body: t('fleet.mocks.comments.discardBody'),
    confirmLabel: t('fleet.mocks.comments.discard'),
    destructive: true,
  })

  /**
   * Escape during a re-pick only leaves comment mode: the composer and its text stay, in sight on a phone too.
   * Otherwise it closes the composer. It is easy to press by accident, so typed text is dropped only after a confirm.
   */
  const escape = async (): Promise<void> => {
    if (!commenting.value) {
      if (saving.value) return
      if (!composer.value?.body.trim() || await confirmDiscard()) cancel()
      return
    }
    commenting.value = false
    if (composer.value) sheetOpen.value = true
  }

  /** A pick opens the composer only; the person still has to press Comment. */
  const onPick = (anchor: MockAnchor): void => {
    if (commenting.value && !saving.value) openComposer(anchor)
  }

  const onPlaced = (missing: number[]): void => {
    missingIds.value = new Set([...pinned.value.numberOf].filter(([, n]) => missing.includes(n)).map(([id]) => id))
  }

  const onPin = async (n: number): Promise<void> => {
    const id = [...pinned.value.numberOf].find(([, number]) => number === n)?.[0]
    if (!id || Date.now() - pinHandledAt < PIN_GAP_MS) return
    pinHandledAt = Date.now()
    hotId.value = id
    tab.value = 'open'
    // A closed phone sheet stays closed: scrolling inside it then does nothing.
    await nextTick()
    if (typeof document !== 'undefined') {
      document.getElementById(`mock-comment-${id}`)?.scrollIntoView?.({ block: 'nearest' })
    }
  }

  /** One write at a time per comment, whose buttons are disabled meanwhile; a refusal keeps the draft. */
  const run = async (
    key: string,
    call: () => Promise<WriteResult>,
    done: (saved: { id?: string }) => void = () => undefined,
  ): Promise<void> => {
    if (pendingIds.value.has(key)) return
    pendingIds.value = new Set([...pendingIds.value, key])
    error.value = null
    try {
      const result = await call()
      if (result.ok) done(result)
      else error.value = result.error
    } finally {
      pendingIds.value = new Set([...pendingIds.value].filter(entry => entry !== key))
    }
  }

  const save = (): Promise<void> => {
    const draft = composer.value
    const body = draft?.body.trim()
    const shown = version.value
    if (!draft || !body || shown === null) return Promise.resolve()
    const on = draft.anchor ? draft.version : shown
    commenting.value = false
    return run(COMPOSER, () => store.create({ version: on, anchor: draft.anchor, body }), ({ id }) => {
      composer.value = null
      onSaved(id)
    })
  }

  const setComposerBody = (body: string): void => {
    if (composer.value) composer.value = { ...composer.value, body }
  }
  const setBoxFocus = (kind: DraftKind, id: string, focused: boolean): void => {
    const box = `${kind}:${id}`
    if (focused) focusedBox.value = box
    else if (focusedBox.value === box) focusedBox.value = null
  }
  // A box that is closed may never report that it lost the focus.
  const setReplyDraft = (id: string, value: string | null): void => {
    replyDrafts.value = withDraft(replyDrafts.value, id, value)
    if (value === null) setBoxFocus('reply', id, false)
  }
  const setEditDraft = (id: string, value: string | null): void => {
    editDrafts.value = withDraft(editDrafts.value, id, value)
    if (value === null) setBoxFocus('edit', id, false)
  }

  /** The mock is gone, and what was being typed on it with it. */
  const discardAll = (): void => {
    composer.value = null
    replyDrafts.value = {}
    editDrafts.value = {}
  }

  const escapeReply = async (id: string): Promise<void> => {
    if (!hasText(replyDrafts.value, id) || await confirmDiscard()) setReplyDraft(id, null)
  }
  const escapeEdit = async (id: string): Promise<void> => {
    const saved = store.comments.value.flatMap(entry => [entry, ...entry.replies]).find(entry => entry.id === id)?.body
    if (!hasText(editDrafts.value, id, saved) || await confirmDiscard()) setEditDraft(id, null)
  }

  /** The API sends nothing for a resolved comment, nor again for an edited reply: the message only counts replies. */
  const leftToSend = (id: string): boolean => !store.comments.value.some(entry =>
    (entry.id === id && entry.resolvedAt !== null) || entry.replies.some(reply => reply.id === id))
  const submitReply = (id: string): Promise<void> => {
    const body = replyDrafts.value[id]?.trim()
    const done = (): void => { setReplyDraft(id, null); if (leftToSend(id)) onSaved(id) }
    return body ? run(id, () => store.reply(id, body), done) : Promise.resolve()
  }
  const submitEdit = (id: string): Promise<void> => {
    const body = editDrafts.value[id]?.trim()
    const done = (): void => { setEditDraft(id, null); if (leftToSend(id)) onSaved(id) }
    return body ? run(id, () => store.edit(id, body), done) : Promise.resolve()
  }
  // Reopening leaves a comment to send; resolving does not.
  const resolve = (id: string, resolved: boolean): Promise<void> =>
    run(id, () => store.setResolved(id, resolved), resolved ? undefined : () => onSaved(id))
  const remove = async (id: string): Promise<void> => {
    const confirmed = await confirm({
      title: t('fleet.mocks.comments.deleteTitle'),
      body: t('fleet.mocks.comments.deleteBody'),
      confirmLabel: t('fleet.mocks.comments.delete'),
      destructive: true,
    })
    if (confirmed) await run(id, () => store.remove(id))
  }

  const sentNotice = ({ n, changed }: { n: number; changed: number }): string => {
    if (changed > 0) return t(n === 0 ? 'fleet.mocks.send.sentAllChanged' : 'fleet.mocks.send.sentSomeChanged', { n, changed })
    return t(n === 1 ? 'fleet.mocks.send.sentOne' : 'fleet.mocks.send.sentMany', { n })
  }

  const send = async (): Promise<void> => {
    if (busy.value) return
    sending.value = true
    error.value = null
    notice.value = null
    try {
      const outcome = await store.send()
      heldRequestId.value = outcome.kind === 'held' ? outcome.requestId : null
      if (outcome.kind === 'refused') {
        error.value = outcome.error
        // The message is shown with the comments, which a phone keeps closed.
        sheetOpen.value = true
      }
      else if (outcome.kind === 'sent') notice.value = sentNotice(outcome)
      else if (outcome.kind !== 'held') notice.value = t(`fleet.mocks.send.${outcome.kind}`)
    } finally {
      sending.value = false
    }
  }

  return {
    commenting, composer, replyDrafts, editDrafts, tab, sheetOpen, hotId, missingIds, error, notice,
    pendingIds, saving, busy, unfinished, hasDraft, pinned, openCount, unsent, waiting, allPending, heldRequestId,
    openComposer, toggleCommenting, cancel, escape, escapeReply, escapeEdit, discardAll, confirmDiscard, onPick, onPlaced, onPin, save, setComposerBody,
    setReplyDraft, setEditDraft, setBoxFocus, submitReply, submitEdit, resolve, remove, send,
  }
}

export type MockReview = ReturnType<typeof useMockReview>
