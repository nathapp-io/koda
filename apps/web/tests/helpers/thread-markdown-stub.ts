/**
 * Stands in for `~/lib/thread-markdown`, whose sanitizer jest cannot load. It mimics the two real answers the viewer
 * depends on: a list becomes a list, and a body that is only raw HTML images leaves nothing (checked against the real
 * renderer by the real-sanitizer harness).
 */
export const markdownStub = {
  renderThreadMarkdown: (body: string): string => {
    if (/^<img\b[^>]*>$/.test(body)) return ''
    if (body.startsWith('- ')) return `<ul>${body.split('\n').map(line => `<li>${line.slice(2)}</li>`).join('')}</ul>`
    return `<p>${body.replace(/</g, '&lt;')}</p>`
  },
}
