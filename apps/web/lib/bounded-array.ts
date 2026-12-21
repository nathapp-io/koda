import * as z from 'zod'

// A `.max()` check runs after the array's items parse, so an oversized list still parses every entry.
// Reject it before parsing items.
export function boundedArray<T extends z.ZodTypeAny>(item: T, limit: number, message: string) {
  return z.custom<z.input<T>[]>(value => Array.isArray(value) && value.length <= limit, message)
    .pipe(z.array(item))
}
