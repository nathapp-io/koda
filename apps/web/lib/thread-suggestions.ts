import type { TypedSchema } from 'vee-validate'

// Consider only plain prose for display. Git refs never use the first message.
export function isPlainSummary(text: string): boolean {
  return /^[\p{L}\p{M}\p{Extended_Pictographic} !?，。、-]+$/u.test(text)
    && !/authorization|bearer|cookie|credential|password|passwd|secret|token|api[- ]?key|private[- ]?key|passphrase|\b(?:pin|otp|curl|ssh)\b|密码|密钥|验证码|[a-z]{24}/i.test(text)
}

/** Keep generated names single-line, including when the first line is pasted Markdown. */
export function suggestedTitle(message: string, fallback = ''): string {
  const line = message.trim().split(/[\r\n]/, 1)[0] ?? ''
  const clean = Array.from(line, char => {
    const code = char.charCodeAt(0)
    return code < 32 || code === 127 ? ' ' : char
  }).join('').trim()
  return clean && !isPlainSummary(clean) ? fallback : Array.from(clean).slice(0, 90).join('')
}

/** Publish only a short branch-safe summary. Never use pasted URLs, code or credentials as a ref. */
export function suggestedFeature(title: string, suffix: string): string {
  const fallback = `thread-${suffix}`
  if (!isPlainSummary(title)) return fallback
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').split('-').filter(Boolean).slice(0, 7)
    .join('-').slice(0, 64).replace(/-$/, '') || fallback
}

// Default only the validation snapshot so rejected submissions never turn suggestions into edits.
export function withThreadSuggestions<I extends { firstMessage?: string, title?: string, feature?: string, kind?: string }, O>(
  schema: TypedSchema<I, O>, title: (message: string) => string, feature?: (title: string) => string,
): TypedSchema<I, O> {
  return {
    ...schema,
    parse(input, context) {
      const snapshot = { ...input }
      if (snapshot.kind === 'REPO' && !snapshot.feature && feature) snapshot.feature = feature(input.title?.trim() ?? '')
      if (!snapshot.title?.trim()) snapshot.title = title(input.firstMessage ?? '')
      return schema.parse(snapshot, context)
    },
  }
}
