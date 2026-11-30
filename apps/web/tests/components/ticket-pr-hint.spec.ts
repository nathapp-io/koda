import { describe, expect, test, jest } from '@jest/globals'
import { ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'

/** R3-15: Next step reads the linked PR state as a hint; the status never changes by itself. */
const file = webFile('components', 'TicketProperties.vue')
const link = (prState: string, prNumber: number) => ({
  id: `l${prNumber}`, ticketId: 't1', url: `https://github.com/o/r/pull/${prNumber}`, provider: 'github', externalRef: null,
  createdAt: '2026-01-01T00:00:00Z', prState, prNumber, prUpdatedAt: '2026-01-02T00:00:00Z', linkType: 'pr',
})
function mount(status: string, ticketLinks: unknown[]) {
  return mountSfc(file, {
    props: {
      ticket: { id: 't1', ref: 'WEB-1', title: 'Ticket', type: 'BUG', priority: 'LOW', status, createdAt: '2026-01-01T00:00:00Z', assignee: null, labels: [] },
      projectSlug: 'web', ticketRef: 'WEB-1', ticketLinks, allLabels: [], canAssign: false, canLabel: false, canUnlabel: false, canLink: false, canDelete: false,
    },
    components: { ...uiStubs, Select: uiStubs.Button, SelectTrigger: uiStubs.Button, SelectValue: uiStubs.Button, SelectContent: uiStubs.Button, SelectItem: uiStubs.Button },
    alias: { '~/components/TicketActionPanel.vue': { render: () => null } },
    globals: {
      useApi: () => ({ $api: { post: jest.fn(), delete: jest.fn() } }), useI18n: () => ({ ...enI18n(), locale: ref('en') }),
      useAppToast: () => ({ success: jest.fn(), error: jest.fn() }), useConfirm: () => ({ confirm: jest.fn() }), navigateTo: jest.fn(),
    },
  })
}
const hint = (app: ReturnType<typeof mountSfc>) => {
  const node = app.one('[data-testid="ticket-pr-hint"]')
  return node === undefined ? null : app.textOf(node)
}

describe('TicketProperties PR hint (R3-15)', () => {
  test('a merged PR in Verify fix says the ticket is ready to close', () => {
    const app = mount('VERIFY_FIX', [link('merged', 4)])
    expect(hint(app)).toContain('#4')
    expect(hint(app)).toContain('merged')
    expect(hint(app)).toContain('close')
    app.unmount()
  })

  test('a PR closed without merging says so while the ticket is in progress', () => {
    const app = mount('IN_PROGRESS', [link('closed', 9)])
    expect(hint(app)).toContain('#9')
    expect(hint(app)).toContain('closed without merging')
    app.unmount()
  })

  test('an open PR gives no hint', () => {
    const app = mount('IN_PROGRESS', [link('open', 2)])
    expect(hint(app)).toBeNull()
    app.unmount()
  })
})
