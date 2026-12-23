/**
 * mock-publish: why a publish left the approved mocks out. A leaf module (no imports), so the action rules and the
 * approval bar can both read it without an import cycle.
 */

/**
 * The reasons another publish can clear, once their cause is fixed (`unsupported`: the runner is updated). The API
 * keeps the same list.
 */
export const RETRYABLE_MOCK_SKIPS: readonly string[] = ['unsupported', 'fetch_failed', 'checksum_mismatch', 'unsafe_path', 'not_committed', 'too_many_paths', 'write_failed']

/** Whether the skip is worth another publish; a reason from a newer API is not. The API reports `mocksAhead` false for a skipped set. */
export function mockSkipOffersRetry(reason: string | null): boolean {
  return reason !== null && RETRYABLE_MOCK_SKIPS.includes(reason)
}

/** The i18n key of a skip line; a reason from a newer API gets the generic one. */
export function mockSkipMessageKey(reason: string): string {
  return `fleet.threads.bar.mockSkip.${RETRYABLE_MOCK_SKIPS.includes(reason) ? reason : 'other'}`
}
