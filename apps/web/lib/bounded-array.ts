import * as z from 'zod'

// Zod 3 checks .max() but still parses every entry. Reject oversized lists before parsing items.
export function boundedArray<T extends z.ZodTypeAny>(item: T, limit: number, message: string) {
  return z.custom<z.input<T>[]>(value => Array.isArray(value) && value.length <= limit, message)
    .pipe(z.array(item))
}
