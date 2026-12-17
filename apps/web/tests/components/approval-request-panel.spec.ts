import { describe, expect, test } from '@jest/globals'
import { nextTick, ref } from 'vue'
import type { Ref } from 'vue'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode } from '../helpers/mount-sfc'
import type { ApprovalRequestDetail } from '../../lib/approval-requests'

const required = (node: FakeNode | undefined): FakeNode => {
  if (!node) throw new Error('expected panel control to be rendered')
  return node
}

const T = enI18n()

/**
 * US-004: the panel's generic branch renders the real `ApprovalInputPreview`, so a test of the decide
 * surface sees the preview's own markup. Its Markdown renderer is stubbed: jest cannot load `marked`
 * (ESM-only) and this spec is about what the panel renders, not how Markdown is rendered (see
 * `tests/components/approval-input-preview.spec.ts`).
 */
const markdownStub = {
  renderMarkdownWithoutImages: (markdown: string) => `<p>${markdown}</p>`,
  sanitizeHtmlFragment: (html: string) => html,
}

const Preview = loadSfc(webFile('components', 'approvals', 'ApprovalInputPreview.vue'), { useI18n: () => T }, {
  '~/lib/markdown': markdownStub,
})

const request = (over: Partial<ApprovalRequestDetail> = {}): ApprovalRequestDetail => ({
  id: 'r1', permissionKey: 'label.create', projectId: 'p1', actorType: 'AGENT', actorId: 'agent-1',
  onBehalfOfType: null, onBehalfOfId: null, origin: 'rest', redeem: false, requiredMode: 'human', status: 'pending',
  satisfiedBy: null, approverType: null, approverId: null, expiresAt: null, decidedAt: null, settledAt: null,
  createdAt: '2026-01-01T00:00:00Z', input: { label: 'safe' }, result: null, details: null, decisions: [], ...over,
})

const focusById = jest.fn<(...args: unknown[]) => boolean>(() => true)

function mount(
  detail: ApprovalRequestDetail,
  userId: string | null = 'viewer',
  props: Record<string, unknown> = {},
  /** The countdown the panel reads: a fixed clock by default, a moving one for the expiry cases. */
  now: Ref<Date> = ref(new Date('2026-11-01T00:00:00.000Z')),
) {
  return mountSfc(webFile('components', 'approvals', 'ApprovalRequestPanel.vue'), {
    props: { request: detail, userId, busy: false, ...props },
    components: { ...uiStubs, ApprovalsApprovalInputPreview: Preview },
    alias: {
      '~/lib/markdown': markdownStub,
      '~/lib/focus-target': { focusById },
      // The real countdown ticks with setInterval; the panel owns no timer of its own beyond it.
      '~/composables/useApprovalCountdown': { useApprovalCountdown: () => ({ now }) },
    },
    globals: { ref, useI18n: () => T },
  })
}

describe('ApprovalRequestPanel', () => {
  test('AC-2, AC-3: renders escaped indented input and decision history as text', () => {
    const app = mount(request({
      input: { html: '<script>bad</script>' },
      decisions: [{ id: 'd1', deciderType: 'USER', deciderId: 'u1', decision: 'reject', comment: '<b>no</b>', params: null, decidedAt: '2026-01-01T00:00:00Z' }],
    }))
    const pre = app.one('[data-testid="approval-request-input"]')
    expect(required(pre).children[0]?.text).toContain('\n  "html"')
    expect(app.text()).toContain('u1')
    // R3-40: the decision is worded, not the raw enum.
    expect(app.text()).toContain('Rejected')
    expect(app.text()).toContain('<b>no</b>')
    expect(app.find('script')).toHaveLength(0)
    app.unmount()
  })

  test('R3-40: the frozen input reads as a labelled tree, with the raw JSON kept behind a disclosure', () => {
    const app = mount(request({ input: { labelId: 'l1', force: true, meta: { a: 1 } } }))
    const tree = required(app.one('[data-testid="approval-preview-tree"]'))
    const lines = app.find('li', tree).map((line) => app.textOf(line))
    // Scalar labels keep their values…
    expect(lines).toContain(`labelId l1`)
    expect(lines).toContain(`force true`)
    // …and a nested value is a labelled child node under its parent, not one compact JSON blob.
    expect(lines).toContain(`meta ${T.t('approvals.preview.tree.field', { count: 1 })}`)
    expect(lines).toContain(`a 1`)
    expect(lines.indexOf(`a 1`)).toBeGreaterThan(lines.indexOf(`meta ${T.t('approvals.preview.tree.field', { count: 1 })}`))
    expect(app.find('[data-testid="approval-request-raw"]')).toHaveLength(1)
    app.unmount()
  })

  test('US-004 AC-13: the raw disclosure is the only one, and it is closed and escaped', () => {
    const frozen = { html: '<script>bad</script>', nested: { a: [1, 2] } }
    const app = mount(request({ input: frozen }))
    const disclosures = app.find('[data-testid="approval-request-raw"]')
    expect(disclosures).toHaveLength(1)
    // Closed until asked: a reviewer sees the preview, not a wall of JSON.
    expect(disclosures[0]?.props.open).toBeUndefined()
    // The server's own frozen input, pretty-printed and displayed as text (never re-parsed as HTML).
    expect(required(app.one('[data-testid="approval-request-input"]')).children[0]?.text).toBe(JSON.stringify(frozen, null, 2))
    expect(app.find('script')).toHaveLength(0)
    app.unmount()
  })

  test('US-004 AC-4: a ticket batch names the one approval its decide controls submit', () => {
    const app = mount(request({
      permissionKey: 'ticket.create',
      input: { projectId: 'p1', threadId: null, jobId: null, args: { tickets: [{ type: 'TASK', title: 'One' }, { type: 'TASK', title: 'Two' }] } },
    }))
    const scope = required(app.one('[data-testid="approval-request-approved-scope"]'))
    expect(app.textOf(scope)).toBe(T.t('approvals.preview.creation.approveMany', { count: 2 }))
    // It sits with the controls it words, not with the item list.
    const form = required(app.one('form'))
    expect(app.find('[data-testid="approval-request-approved-scope"]', form)).toHaveLength(1)
    app.unmount()
  })

  test('US-004 AC-5: the panel names the project, the requester and the time left when it knows them', () => {
    const app = mount(request({
      actorName: 'Mei', expiresAt: '2026-11-01T00:10:00.000Z', projectSlug: 'sandbox',
    }), 'viewer', { projectSlug: 'sandbox' })
    const context = required(app.one('[data-testid="approval-request-context"]'))
    const text = app.textOf(context)
    expect(text).toContain('sandbox')
    expect(text).toContain(T.t('approvals.preview.context.requestedBy', { name: 'Mei' }))
    expect(text).toContain(T.t('approvals.preview.context.expiresIn', { time: '10:00' }))
    app.unmount()
  })

  test('R3-40: decision history names the decider and words the decision', () => {
    const app = mount(request({
      decisions: [{ id: 'd1', deciderType: 'USER', deciderId: 'cmuser1', deciderName: 'Ann', decision: 'reject', comment: null, params: null, decidedAt: '2026-01-01T00:00:00Z' }],
    }))
    const text = app.textOf(required(app.one('[data-testid="approval-request-decisions"]')))
    expect(text).toContain('Ann')
    expect(text).not.toContain('cmuser1')
    expect(text).toContain('Rejected')
    app.unmount()
  })

  test('AC-9, AC-10: requester in human mode sees Cancel, not decision controls', () => {
    const app = mount(request({ actorType: 'USER', actorId: 'viewer' }))
    expect(app.find('[data-testid="approval-request-approve"]')).toHaveLength(0)
    expect(app.find('[data-testid="approval-request-reject"]')).toHaveLength(0)
    const cancel = app.one('[data-testid="approval-request-cancel"]')
    ;(cancel?.props.onClick as () => void)()
    expect(app.emitted('cancel')).toHaveLength(1)
    app.unmount()
  })

  test('AC-11: settled rows show no mutation controls', () => {
    const app = mount(request({ status: 'approved' }))
    expect(app.find('[data-testid="approval-request-approve"]')).toHaveLength(0)
    expect(app.find('[data-testid="approval-request-reject"]')).toHaveLength(0)
    expect(app.find('[data-testid="approval-request-cancel"]')).toHaveLength(0)
    app.unmount()
  })

  test('AC-4, AC-5, AC-6, AC-8: invalid decisions name and focus the comment field', async () => {
    focusById.mockClear()
    const app = mount(request())
    const textarea = required(app.one('[data-testid="approval-request-comment"]'))
    const update = textarea.props['onUpdate:modelValue'] as (value: string) => void
    update('  ok  ')
    const form = required(app.one('form'))
    ;(form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault: () => undefined })
    expect(app.emitted('decide')).toEqual([[{ decision: 'approve', comment: 'ok' }]])
    update('   ')
    ;(required(app.one('[data-testid="approval-request-reject"]')).props.onClick as () => void)()
    expect(app.emitted('decide')).toEqual([[{ decision: 'approve', comment: 'ok' }], [{ decision: 'reject' }]])
    update('x'.repeat(2001))
    await nextTick()
    ;(required(app.one('[data-testid="approval-request-reject"]')).props.onClick as () => void)()
    await nextTick()
    expect(app.emitted('decide')).toHaveLength(2)
    expect(required(app.one('[data-testid="approval-request-comment"]')).props['aria-invalid']).toBe('true')
    expect(required(app.one('[data-testid="approval-request-comment"]')).props['aria-describedby']).toBe('approval-request-comment-error')
    expect(app.one('[data-testid="approval-request-comment-error"]')).toBeDefined()
    // US-003 AC-6: the id the textarea names exists on the alert and carries the validation message.
    const describedBy = required(app.one('[data-testid="approval-request-comment"]')).props['aria-describedby']
    const errorNode = required(app.one(`[id="${String(describedBy)}"]`))
    expect(errorNode.props.role).toBe('alert')
    expect(app.textOf(errorNode).length).toBeGreaterThan(0)
    expect(app.textOf(errorNode)).toBe(app.textOf(required(app.one('[data-testid="approval-request-comment-error"]'))))
    expect(focusById).toHaveBeenCalledWith('approval-request-comment')
    update('x'.repeat(10))
    await nextTick()
    expect(app.one('[data-testid="approval-request-comment-error"]')).toBeUndefined()
    expect(required(app.one('[data-testid="approval-request-comment"]')).props['aria-invalid']).toBeUndefined()
    update(` ${'x'.repeat(2000)} `)
    ;(required(app.one('[data-testid="approval-request-reject"]')).props.onClick as () => void)()
    expect(app.emitted('decide')).toHaveLength(3)
    expect(app.emitted('decide')?.[2]).toEqual([{ decision: 'reject', comment: 'x'.repeat(2000) }])
    app.unmount()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-009 (02-01) — a pending request the countdown has run out of time on
// ─────────────────────────────────────────────────────────────────────────────

describe('US-009 AC-3: an expired pending request withholds the decision', () => {
  const checking = (app: ReturnType<typeof mount>): string[] =>
    app.find('[data-testid="approval-request-expiry-checking"]').map((node) => app.textOf(node))

  test('AC-3: renders approvals.panel.expiryChecking, no Approve or Reject, and emits expired once', async () => {
    // The countdown already reads a moment at the request's own expiry: it has run out of time.
    const now = ref(new Date('2026-11-01T00:00:00.000Z'))
    const app = mount(request({ actorType: 'AGENT', expiresAt: '2026-11-01T00:00:00.000Z' }), 'viewer', {}, now)
    await nextTick()

    expect(checking(app)).toEqual([T.t('approvals.panel.expiryChecking')])
    expect(app.find('[data-testid="approval-request-approve"]')).toHaveLength(0)
    expect(app.find('[data-testid="approval-request-reject"]')).toHaveLength(0)
    expect(app.one('form')).toBeUndefined()
    expect(app.emitted('expired')).toEqual([['r1']])

    // Countdown ticks: the request is still expired, and the panel does not ask the inbox again.
    now.value = new Date('2026-11-01T00:00:01.000Z')
    await nextTick()
    now.value = new Date('2026-11-01T00:00:05.000Z')
    await nextTick()
    expect(checking(app)).toEqual([T.t('approvals.panel.expiryChecking')])
    expect(app.emitted('expired')).toHaveLength(1)
    app.unmount()
  })

  test('AC-3 (edge): a live request shows the decide form and emits nothing until the clock passes its expiry', async () => {
    const now = ref(new Date('2026-11-01T00:00:00.000Z'))
    const app = mount(request({ actorType: 'AGENT', expiresAt: '2026-11-01T00:00:03.000Z' }), 'viewer', {}, now)
    await nextTick()
    expect(app.find('[data-testid="approval-request-approve"]')).toHaveLength(1)
    expect(checking(app)).toEqual([])
    expect(app.emitted('expired')).toHaveLength(0)

    now.value = new Date('2026-11-01T00:00:03.000Z')
    await nextTick()
    expect(checking(app)).toEqual([T.t('approvals.panel.expiryChecking')])
    expect(app.find('[data-testid="approval-request-approve"]')).toHaveLength(0)
    expect(app.emitted('expired')).toEqual([['r1']])

    now.value = new Date('2026-11-01T00:00:09.000Z')
    await nextTick()
    expect(app.emitted('expired')).toHaveLength(1)
    app.unmount()
  })

  test('AC-3 (edge): the expiry guard also withholds Cancel on my own pending request', async () => {
    const now = ref(new Date('2026-11-01T00:00:10.000Z'))
    const app = mount(request({ actorType: 'USER', actorId: 'viewer', expiresAt: '2026-11-01T00:00:05.000Z' }), 'viewer', {}, now)
    await nextTick()

    expect(app.find('[data-testid="approval-request-cancel"]')).toHaveLength(0)
    expect(checking(app)).toEqual([T.t('approvals.panel.expiryChecking')])
    expect(app.emitted('expired')).toEqual([['r1']])
    app.unmount()
  })

  test('AC-3 (edge): a null or unparsable expiry keeps the decide form', async () => {
    for (const expiresAt of [null, 'not-a-date']) {
      const app = mount(request({ actorType: 'AGENT', expiresAt }), 'viewer', {}, ref(new Date('2026-11-01T00:00:00.000Z')))
      await nextTick()
      expect(app.find('[data-testid="approval-request-approve"]')).toHaveLength(1)
      expect(app.emitted('expired')).toHaveLength(0)
      app.unmount()
    }
  })
})
