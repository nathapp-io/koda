import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ref } from 'vue'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { ApprovalRequestDetail } from '../../lib/approval-requests'

const web = join(__dirname, '../..')
const read = (path: string): string => readFileSync(join(web, path), 'utf8')

const approval = read('components/approvals/ApprovalRequestPanel.vue')
const board = read('components/TicketBoard.vue')
const project = read('pages/[project]/index.vue')
const timeline = read('components/fleet/FleetJobTimeline.vue')
const logs = read('pages/[project]/fleet/jobs/[id]/logs.vue')
const longDecisionComment = 'z'.repeat(500)

function mountDecision(comment: string) {
  const request: ApprovalRequestDetail = {
    id: 'request-1', permissionKey: 'label.create', projectId: 'project-1', actorType: 'AGENT', actorId: 'agent-1',
    onBehalfOfType: null, onBehalfOfId: null, origin: 'rest', redeem: false, requiredMode: 'human', status: 'approved',
    satisfiedBy: null, approverType: null, approverId: null, expiresAt: null, decidedAt: '2026-01-01T00:00:00Z',
    settledAt: '2026-01-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z', input: {}, result: null, details: null,
    decisions: [{ id: 'decision-1', deciderType: 'USER', deciderId: 'user-1', decision: 'approve', comment, params: null, decidedAt: '2026-01-01T00:00:00Z' }],
  }
  return mountSfc(webFile('components', 'approvals', 'ApprovalRequestPanel.vue'), {
    props: { request, userId: 'viewer', busy: false },
    components: {
      ...uiStubs,
      ApprovalsApprovalInputPreview: { template: '<div />' },
      ApprovalsApprovalRequestOutcome: { template: '<div />' },
      ApprovalsApprovalRequestBashPanel: { template: '<div />' },
      ApprovalsApprovalRequestBudgetPanel: { template: '<div />' },
    },
    globals: {
      ref,
      useI18n: () => enI18n(),
      useApprovalCountdown: () => ({ now: ref(new Date('2026-01-01T00:00:00Z')) }),
      useLocalDates: () => ({ dateTime: () => 'date' }),
    },
    alias: { '~/lib/focus-target': { focusById: () => true } },
  })
}

describe('US-008 narrow-screen layouts', () => {
  test('AC-1: decision comments render unchanged inside a wrapping element', () => {
    expect(approval).toMatch(/<span[^>]*class="[^"]*(?:break-all|\[overflow-wrap:anywhere\])[^"]*"[^>]*>\s*·\s*{{\s*decision\.comment\s*}}\s*<\/span>/)
  })

  test('AC-2: assignee select constrains width and titles the selected full name', () => {
    expect(project).toContain('id="board-filter-assignee"')
    expect(project).toContain('min-w-0 max-w-full')
    expect(project).toContain(':title="filterOptions.assignees.find(person => person.id === assigneeFilter)?.name"')
  })

  test('AC-3: board arrows occupy a sticky zero-height overlay above the scroller', () => {
    expect(board).toContain('data-testid="board-scroll-overlay"')
    expect(board).toContain('class="sticky top-0 z-10 h-0 flex justify-between"')
    expect(board).toContain('class="pointer-events-none flex items-center bg-gradient-to-r')
    expect(board).toContain('class="pointer-events-none flex items-center bg-gradient-to-l')
    expect(board).not.toContain('absolute inset-y-0')
    expect(board).toContain('data-testid="board-scroll-container"')
    expect(board).not.toContain('class="relative sticky top-0"')
  })

  test('AC-4: timeline metadata stacks above the full-width event on narrow screens', () => {
    expect(timeline).toContain('flex flex-col gap-1 text-sm sm:flex-row')
    expect(timeline).toContain('data-testid="fleet-job-event-step"')
    expect(timeline).toContain('data-testid="fleet-job-event-time"')
    expect(timeline).toContain('class="w-full break-all sm:w-auto"')
  })

  test('AC-5: log pane uses a remaining viewport-height bound, not a fixed vh cap', () => {
    expect(logs).toContain('max-h-[calc(100dvh-16rem)]')
    expect(logs).toContain('data-testid="fleet-log-scroller"')
    expect(logs).not.toContain('max-h-[70vh]')
  })

  test('AC-6: a 500-character unbroken comment is preserved in the wrapping rendered element', () => {
    expect(longDecisionComment).toHaveLength(500)
    const app = mountDecision(longDecisionComment)
    const row = app.one('[data-testid="approval-request-decisions"] li')
    const element = app.find('span', row).find(candidate => String(candidate.props.class).includes('[overflow-wrap:anywhere]'))
    if (!element) throw new Error('Expected wrapping decision-comment element')
    expect(app.textOf(element)).toBe(`· ${longDecisionComment}`)
    expect(app.textOf(element)).toHaveLength(longDecisionComment.length + 2)
    expect(String(element.props.class)).toContain('[overflow-wrap:anywhere]')
    app.unmount()
  })
})
