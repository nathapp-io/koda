/** Returns a validation code when both ISO date bounds are present and reversed. */
export function dateRangeError(from: string, to: string): 'reversed' | null {
  return from !== '' && to !== '' && from > to ? 'reversed' : null
}
