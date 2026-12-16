import * as z from 'zod'
import { boundedArray } from '~/lib/bounded-array'

it('rejects oversized lists before visiting items and parses accepted items normally', async () => {
  const visit = jest.fn((value: string) => value.trim())
  const schema = boundedArray(z.string().transform(visit), 1, 'too many')
  const result = await schema.safeParseAsync(['one', 'two'])
  expect(result.success).toBe(false)
  if (!result.success) expect(result.error.issues[0]?.message).toBe('too many')
  expect(visit).not.toHaveBeenCalled()
  expect(schema.parse([' one '])).toEqual(['one'])
  expect(schema.safeParse([1]).success).toBe(false)
})
