import * as z from 'zod'
import { toTypedSchema } from '~/lib/zod-vee-adapter'

describe('zod-vee-adapter toTypedSchema', () => {
  const schema = toTypedSchema(z.object({
    title: z.string().min(1, 'title required'),
    priority: z.enum(['LOW', 'HIGH']).default('LOW'),
    rows: z.array(z.object({ name: z.string().min(1, 'name required') })),
  }))

  it('parse returns the parsed value on success', async () => {
    const result = await schema.parse({ title: 'Hello', rows: [{ name: 'a' }] })
    expect(result.errors).toEqual([])
    expect(result.value).toEqual({ title: 'Hello', priority: 'LOW', rows: [{ name: 'a' }] })
  })

  it('parse maps nested issues to vee-validate paths with array brackets', async () => {
    const result = await schema.parse({ title: '', rows: [{ name: '' }] })
    expect(result.errors).toEqual(expect.arrayContaining([
      { path: 'title', errors: ['title required'] },
      { path: 'rows[0].name', errors: ['name required'] },
    ]))
  })

  it('parse flattens invalid_union issues', async () => {
    const union = toTypedSchema(z.union([
      z.object({ kind: z.literal('a'), value: z.string().min(1, 'a required') }),
      z.object({ kind: z.literal('b'), value: z.number() }),
    ]))
    const result = await union.parse({ kind: 'a', value: '' })
    expect(result.errors.some(entry => entry.path === 'value' && entry.errors.includes('a required'))).toBe(true)
  })

  it('parse keeps the parent path of issues inside a nested union', async () => {
    const nested = toTypedSchema(z.object({
      targets: z.array(z.union([
        z.object({ kind: z.literal('a'), value: z.string().min(1, 'a required') }),
        z.object({ kind: z.literal('b'), value: z.number() }),
      ])),
    }))
    const result = await nested.parse({ targets: [{ kind: 'c', value: '' }] })
    const paths = result.errors.map(entry => entry.path)
    expect(paths).toEqual(expect.arrayContaining(['targets[0]', 'targets[0].kind', 'targets[0].value']))
    expect(paths.every(path => path?.startsWith('targets[0]'))).toBe(true)
  })

  it('cast merges the schema defaults when parse fails', () => {
    expect(schema.cast({ title: '' })).toEqual({ title: '', priority: 'LOW', rows: undefined })
  })

  it('describe reports whether a path exists and is optional', () => {
    const withOptional = toTypedSchema(z.object({
      name: z.string(),
      note: z.string().optional(),
    }))
    expect(withOptional.describe?.()).toEqual({ required: true, exists: true })
    expect(withOptional.describe?.('name')).toEqual({ required: true, exists: true })
    expect(withOptional.describe?.('note')).toEqual({ required: false, exists: true })
    expect(withOptional.describe?.('missing')).toEqual({ required: false, exists: false })
  })
})
