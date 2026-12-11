import * as z from 'zod'

export const KEY_INITIALS_MAX = 6
export const KEY_WORD_PREFIX = 4
export const KEY_MIN = 2

export const WIZARD_STEPS = ['basics', 'repos', 'people', 'ready'] as const
export type WizardStep = (typeof WIZARD_STEPS)[number]

export function wizardStep(query: unknown, hasProject: boolean): WizardStep {
  if (!hasProject) return 'basics'
  const value = Array.isArray(query) ? query[0] : query
  return value === 'repos' || value === 'people' || value === 'ready' ? value : 'repos'
}

export function deriveProjectSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

export function deriveProjectKey(name: string): string {
  const words = name.match(/[A-Za-z]+/g) ?? []
  const derived = words.length > 1
    ? words.slice(0, KEY_INITIALS_MAX).map(word => word[0]).join('')
    : (words[0] ?? '').slice(0, KEY_WORD_PREFIX)
  const key = derived.toUpperCase()
  return key.length < KEY_MIN ? '' : key
}

export function createProjectSchema(t: (key: string) => string) {
  return z.object({
    name: z.string().trim().min(2, t('projects.validation.nameMin')),
    slug: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, t('projects.validation.slugFormat')),
    key: z.string()
      .min(KEY_MIN, t('projects.validation.keyMin'))
      .max(6, t('projects.validation.keyMax'))
      .regex(/^[A-Z]+$/, t('projects.validation.keyFormat')),
    description: z.string().optional(),
  })
}
