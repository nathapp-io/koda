/**
 * mock-flow-checks: the gaps this web words — a spec that changes UI, or does not say, with no committed mock. The
 * notice is asked, never a gate: a gap changes a line of text, a button's label and the start's `ackNoMock`.
 */
export type UiMockGap = 'changes' | 'undeclared'

/** Null for no gap, for an older answer without the field and for a value from a newer API. */
export function knownUiMockGap(gap: string | null | undefined): UiMockGap | null {
  return gap === 'changes' || gap === 'undeclared' ? gap : null
}
