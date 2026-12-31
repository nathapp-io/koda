import { describe, test, expect, jest } from '@jest/globals'
// The real layout setup + template renderer, shared with the other sidebar specs.
const { primaryNav, renderLayout } = jest.requireActual<typeof import('./default-permission-nav.spec')>('./default-permission-nav.spec')

const hasLink = (html: string, href: string): boolean => html.includes(`href="${href}"`)

// ─────────────────────────────────────────────────────────────────────────────
// operator-heartbeats-reminders US-011 AC-10 — the reminders link needs no permission
// ─────────────────────────────────────────────────────────────────────────────

describe('US-011 AC-10: /reminders is linked in the sidebar for a user without any global permission', () => {
  test('AC-10: a caller holding no global key still sees the reminders link in the primary nav', async () => {
    const nav = primaryNav(await renderLayout({ keys: [] }))

    expect(hasLink(nav, '/reminders')).toBe(true)
  })

  test('AC-10: it sits below the inbox link, and the inbox stays first', async () => {
    const nav = primaryNav(await renderLayout({ keys: [] }))

    expect(nav.indexOf('href="/notifications"')).toBeGreaterThan(-1)
    expect(nav.indexOf('href="/notifications"')).toBeLessThan(nav.indexOf('href="/reminders"'))
  })

  test('the link is labelled with the nav.reminders key, and stays inline in the sidebar', async () => {
    const nav = primaryNav(await renderLayout({ keys: [] }))

    const link = /<a href="\/reminders"[^>]*>([\s\S]*?)<\/a>/.exec(nav)?.[0]
    expect(link).toBeDefined()
    expect(link).toContain('nav.reminders')
  })

  test('a caller holding every admin key sees it too — the link is not part of the admin group', async () => {
    const nav = primaryNav(await renderLayout({ keys: ['user.read', 'fleet.operator.read'] }))

    expect(hasLink(nav, '/reminders')).toBe(true)
    // Inline in the nav, not inside the collapsible admin group.
    expect(nav.indexOf('href="/reminders"')).toBeLessThan(nav.indexOf('nav.sectionAdmin'))
  })
})
