/**
 * C10 US-012: the provider-credential form rules, mirrored for the browser.
 *
 * The web has no generated API client, so it cannot import `apps/api/src/fleet/provider-credentials/
 * provider-credential.domain.ts`. These constants are that file's numbers and patterns, and the
 * schemas are the ones a management form validates with — the API validates again, so a mismatch can
 * only ever refuse a write twice, never accept a bad one.
 */
import * as z from 'zod'

/** `PROVIDER_ID_PATTERN`: lowercase, 1-48 chars, dots/dashes/underscores after the first. */
export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,47}$/

export const PROVIDER_CREDENTIAL_NAME_MAX_LENGTH = 64

/** 16 keeps `last4` to at most a quarter of the key; 8192 is the nax helper contract's ceiling. */
export const PROVIDER_CREDENTIAL_KEY_MIN_LENGTH = 16
export const PROVIDER_CREDENTIAL_KEY_MAX_LENGTH = 8192
export const NO_WHITESPACE_PATTERN = /^\S+$/

export const TOOL_SEARCH_PROVIDERS = ['tavily', 'brave', 'exa', 'searxng'] as const

const toolSearchProviders: ReadonlySet<string> = new Set(TOOL_SEARCH_PROVIDERS)

export function isToolProvider(providerId: string): boolean {
  return providerId.startsWith('mcp-') || toolSearchProviders.has(providerId)
}

/** What the schemas need from `useI18n()`: a translated message for a key. */
export type Translate = (key: string) => string

/** The key field's rules: 16-8192 characters, no whitespace. Reused by rotate (US-012) and the card (US-013). */
export function providerKeySchema(t: Translate) {
  return z.string()
    .min(PROVIDER_CREDENTIAL_KEY_MIN_LENGTH, t('fleet.providerKeys.validation.keyLength'))
    .max(PROVIDER_CREDENTIAL_KEY_MAX_LENGTH, t('fleet.providerKeys.validation.keyLength'))
    .regex(NO_WHITESPACE_PATTERN, t('fleet.providerKeys.validation.keyWhitespace'))
}

/** The display name's rules: 1-64 characters. */
export function providerCredentialNameSchema(t: Translate) {
  return z.string()
    .min(1, t('fleet.providerKeys.validation.nameLength'))
    .max(PROVIDER_CREDENTIAL_NAME_MAX_LENGTH, t('fleet.providerKeys.validation.nameLength'))
}

/** The add form: provider id, display name and the key (write-only). */
export function providerCredentialFormSchema(t: Translate) {
  return z.object({
    providerId: z.string().regex(PROVIDER_ID_PATTERN, t('fleet.providerKeys.validation.providerId')),
    name: providerCredentialNameSchema(t),
    key: providerKeySchema(t),
  })
}

/**
 * The project Model keys form's "type the provider id yourself" item. A sentinel rather than an empty
 * value, so a provider the API did not report is always an explicit choice.
 */
export const OTHER_PROVIDER = '__other__'

/**
 * The inactive value of a field that only exists while another choice holds, such as the repository
 * of a REPO-scoped key. A conditional `FormField` unmounts when its condition stops holding and
 * vee-validate drops an unmounted field's value, so the field can arrive at validation as `absent`
 * — with a plain `z.string()` that reads as a missing required value on a field nobody can see, and
 * an otherwise complete form stops submitting (B1). An inactive field therefore defaults to the
 * empty string, and the form's `superRefine` is what requires it, only while the field is shown.
 */
export const inactiveFieldText = () => z.string().default('')

/**
 * The project Model keys add form (US-008): a scope, a provider picked from the project's provider
 * list or typed, the display name and the key.
 *
 * `provider` holds a listed provider id or `OTHER_PROVIDER`; a typed id is validated as a provider id
 * and refused when it names a tool provider, because an `mcp-*` server or a search backend is a tool
 * token (US-009's section), never a model key.
 */
export function modelKeyFormSchema(t: Translate) {
  return z.object({
    scope: z.enum(['PROJECT', 'REPO']),
    repoId: inactiveFieldText(),
    provider: z.string().min(1, t('fleet.providerKeys.validation.invalid')),
    providerOtherId: inactiveFieldText(),
    name: providerCredentialNameSchema(t),
    key: providerKeySchema(t),
  }).superRefine((values, ctx) => {
    if (values.scope === 'REPO' && values.repoId === '') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['repoId'], message: t('fleet.providerKeys.validation.repoRequired') })
    }
    if (values.provider !== OTHER_PROVIDER) return
    if (!PROVIDER_ID_PATTERN.test(values.providerOtherId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['providerOtherId'], message: t('fleet.providerKeys.validation.providerId') })
      return
    }
    if (isToolProvider(values.providerOtherId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['providerOtherId'], message: t('fleet.providerKeys.validation.toolProvider') })
    }
  })
}
