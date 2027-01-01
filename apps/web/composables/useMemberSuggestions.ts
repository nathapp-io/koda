/**
 * UX round 4 US-004: suggestions for the project member e-mail field.
 *
 * A suggestion is an enabled account whose e-mail address contains what was typed and that is not
 * already a member of the project. `GET /admin/users` matches a part of the address, not the name,
 * and lists accounts, so only a caller holding the global `user.read` gets suggestions at all.
 *
 * The field still takes any typed address: the suggestions are a convenience, so a failed read
 * leaves none and says nothing, and a short query sends no request. A read still waiting when the
 * panel goes away (or when the person types on) is dropped.
 */
import { getCurrentScope, onScopeDispose, ref } from 'vue'
import type { Ref } from 'vue'
import type { AdminUserPage } from '~/composables/useAdminUsers'
import { createDebouncer } from '~/lib/debounce'

export interface MemberSuggestion {
  email: string
  name: string | null
}

/** A search waits this long after the last call before it reads the accounts. */
const DEBOUNCE_MS = 300
/** Shorter texts match too many accounts to be worth a request. */
const MIN_LENGTH = 2
const PAGE_SIZE = '20'
const MAX_SUGGESTIONS = 8

export function useMemberSuggestions(listedEmails: () => readonly string[]): {
  suggestions: Ref<MemberSuggestion[]>
  search(text: string): void
} {
  const { $api } = useApi()
  const { permissions } = useGlobalPermissions()
  const suggestions = ref<MemberSuggestion[]>([])
  /** The latest search: only its answer may write `suggestions`. */
  let latest = 0
  /** Set once the scope ends, so an answer arriving afterwards writes nothing. */
  let disposed = false
  let pending = ''

  async function read(email: string, token: number): Promise<void> {
    try {
      const answer = await $api.get<AdminUserPage>('/admin/users', { query: { email, size: PAGE_SIZE } })
      if (disposed || token !== latest) return
      const listed = new Set(listedEmails().map((address) => address.toLowerCase()))
      const records = Array.isArray(answer?.records) ? answer.records : []
      suggestions.value = records
        .filter((record) => record.disabled !== true
          && typeof record.email === 'string'
          && !listed.has(record.email.toLowerCase()))
        .slice(0, MAX_SUGGESTIONS)
        .map((record) => ({ email: record.email, name: record.name ?? null }))
    }
    catch {
      // The field works without suggestions: a failed read leaves none and no error is shown.
      if (disposed || token !== latest) return
      suggestions.value = []
    }
  }

  const debouncer = createDebouncer(() => {
    void read(pending, latest)
  }, DEBOUNCE_MS)

  function search(text: string): void {
    const query = text.trim()
    // Every call supersedes the answers still in flight, whichever way it ends.
    latest += 1
    if (query.length < MIN_LENGTH || !permissions.value.has('user.read')) {
      debouncer.cancel()
      suggestions.value = []
      return
    }
    pending = query
    debouncer.trigger()
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true
      debouncer.cancel()
    })
  }

  return { suggestions, search }
}
