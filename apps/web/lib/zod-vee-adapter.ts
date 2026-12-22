/**
 * `toTypedSchema` for vee-validate on Zod 4.
 *
 * `@vee-validate/zod` 4.15.1 reads `ZodFirstPartyTypeKind` and `_def.typeName` (both removed in Zod 4)
 * and declares a `zod ^3.24.0` peer. This keeps the same vee-validate `TypedSchema` contract against
 * the Zod 4 API: `parse` turns issues into vee-validate paths, `cast` merges the schema's defaults and
 * `describe` reports whether a path is optional.
 *
 * Adapted from `@vee-validate/zod` 4.15.1 (https://github.com/logaretm/vee-validate), under this license:
 *
 * The MIT License (MIT)
 *
 * Copyright (c) Abdelrahman Awad <logaretm1@gmail.com>
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */
import * as z from 'zod'
import type { TypedSchema, TypedSchemaError } from 'vee-validate'

type DeepPartial<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly unknown[]
    ? T
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> }
      : T

/**
 * The form-values type. Zod 4 types a `z.coerce.*` (or `z.custom`) input as `unknown`, which would make
 * every coerced field `unknown`; a field whose input is `unknown` takes its output type instead, because
 * koda's forms hold the coerced value (`maxCostUsd: number`) and convert at the input.
 */
type FormInputOf<T> = T extends z.ZodObject<infer Shape, z.core.$ZodObjectConfig>
  ? { [K in keyof Shape]: FormInputOf<Shape[K]> }
  : T extends z.ZodType
    ? unknown extends z.input<T>
      ? unknown extends z.output<T> ? unknown : FormInputOf<z.output<T>>
      : FormInputOf<z.input<T>>
    : T extends (infer U)[]
      ? FormInputOf<U>[]
      : T extends readonly (infer U)[]
        ? readonly FormInputOf<U>[]
        : T extends object
          ? { [K in keyof T]: FormInputOf<T[K]> }
          : T

type ParseOptions = Parameters<z.ZodType['safeParseAsync']>[1]

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function isIndex(value: string): boolean {
  return Number(value) >= 0
}

function isObjectLike(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}

function getTag(value: unknown): string {
  if (value == null) return value === undefined ? '[object Undefined]' : '[object Null]'
  return Object.prototype.toString.call(value)
}

// Reference: https://github.com/lodash/lodash/blob/master/isPlainObject.js
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isObjectLike(value) || getTag(value) !== '[object Object]') return false
  if (Object.getPrototypeOf(value) === null) return true
  let proto: object = value
  while (Object.getPrototypeOf(proto) !== null) proto = Object.getPrototypeOf(proto) as object
  return Object.getPrototypeOf(value) === proto
}

function merge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  Object.keys(source).forEach((key) => {
    if (isPlainObject(source[key]) && isPlainObject(target[key])) {
      if (!target[key]) target[key] = {}
      merge(target[key] as Record<string, unknown>, source[key] as Record<string, unknown>)
      return
    }
    target[key] = source[key]
  })
  return target
}

/** Array indexes become brackets, which is vee-validate's path syntax (`features[0].specPath`). */
function normalizeFormPath(path: string): string {
  const parts = path.split('.')
  if (!parts.length) return ''
  let fullPath = String(parts[0])
  for (let i = 1; i < parts.length; i++) {
    if (isIndex(parts[i] as string)) {
      fullPath += `[${parts[i]}]`
      continue
    }
    fullPath += `.${parts[i]}`
  }
  return fullPath
}

function processIssues(issues: readonly z.core.$ZodIssue[], errors: Record<string, TypedSchemaError>): void {
  issues.forEach((issue) => {
    const path = normalizeFormPath(issue.path.map(String).join('.'))
    if (issue.code === 'invalid_union') {
      // Zod 4 reports a union's own issues relative to the union, so they need its path in front.
      processIssues(issue.errors.flat().map(inner => ({ ...inner, path: [...issue.path, ...inner.path] })), errors)
      if (!path) return
    }
    const bucket = errors[path] ?? (errors[path] = { errors: [], path })
    bucket.errors.push(issue.message)
  })
}

/** Zod has no "extract defaults" call, so read them from the object's shape. */
function getDefaults(schema: z.ZodType): Record<string, unknown> | undefined {
  if (!(schema instanceof z.ZodObject)) return undefined
  return Object.fromEntries(
    Object.entries(schema.shape as Record<string, z.ZodType>).map(([key, value]) => {
      if (value instanceof z.ZodDefault) {
        return [key, (value._zod.def as unknown as { defaultValue: unknown }).defaultValue]
      }
      if (value instanceof z.ZodObject) return [key, getDefaults(value)]
      return [key, undefined]
    }),
  )
}

function getSchemaForPath(path: string, schema: z.ZodType): z.ZodType | null {
  if (!(schema instanceof z.ZodObject)) return null
  const parts = path.split(/\.|\[(\d+)\]/).filter(Boolean)
  let current: z.ZodType | null = schema
  for (const part of parts) {
    if (!current) return null
    if (current instanceof z.ZodObject) {
      current = (current.shape as Record<string, z.ZodType>)[part] ?? null
      continue
    }
    if (isIndex(part) && current instanceof z.ZodArray) {
      current = (current._zod.def as unknown as { element: z.ZodType }).element
      continue
    }
    return null
  }
  return current
}

export function toTypedSchema<
  TSchema extends z.ZodType,
  TOutput = z.output<TSchema>,
  TInput = DeepPartial<FormInputOf<TSchema>>,
>(zodSchema: TSchema, opts?: ParseOptions): TypedSchema<TInput, TOutput> {
  return {
    __type: 'VVTypedSchema',
    async parse(value) {
      const result = await zodSchema.safeParseAsync(value, opts)
      if (result.success) {
        return { value: result.data as TOutput, errors: [] }
      }
      const errors: Record<string, TypedSchemaError> = {}
      processIssues(result.error.issues, errors)
      return { errors: Object.values(errors) }
    },
    cast(values) {
      try {
        return zodSchema.parse(values) as TInput
      } catch {
        const defaults = getDefaults(zodSchema)
        if (isObject(defaults) && isObject(values)) {
          return merge(defaults, values) as TInput
        }
        return values as TInput
      }
    },
    describe(path) {
      try {
        if (!path) {
          return { required: !zodSchema.isOptional(), exists: true }
        }
        const description = getSchemaForPath(path, zodSchema)
        if (!description) {
          return { required: false, exists: false }
        }
        return { required: !description.isOptional(), exists: true }
      } catch {
        return { required: false, exists: false }
      }
    },
  }
}
