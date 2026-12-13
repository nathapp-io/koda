/** Keep generated names single-line, including when the first line is pasted Markdown. */
export function suggestedTitle(message: string): string {
  const line = message.trim().split(/[\r\n]/, 1)[0] ?? ''
  return Array.from(line, char => {
    const code = char.charCodeAt(0)
    return code < 32 || code === 127 ? ' ' : char
  }).slice(0, 90).join('').trim()
}

/** Publish only a short branch-safe summary. Never use pasted URLs, code or credentials as a ref. */
export function suggestedFeature(title: string, suffix: string): string {
  const fallback = `thread-${suffix}`
  if (/:\/\/|[=@`]|\b(?:token|password|secret|api[-_ ]?key)\b|[a-z0-9]{24}/i.test(title)) return fallback
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').split('-').filter(Boolean).slice(0, 7)
    .join('-').slice(0, 64).replace(/-$/, '') || fallback
}
