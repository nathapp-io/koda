import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { uiStubs } from '../helpers/fleet-harness'
import { createThreadController } from '~/lib/thread-controller'
import type { ThreadApprovalDelivery, ThreadDetailDto, ThreadPendingApprovalDto } from '~/lib/thread-types'

/**
 * thread-agents-modes US-012 AC-6..AC-9, AC-12: components/fleet/threads/ThreadApprovalCard.vue — one answerable
 * session approval.
 *
 * The card is handed the shared thread controller's `decideApproval`, so the transport under assertion is the real one:
 * `POST /projects/<slug>/threads/<id>/approvals/<requestId>` with `{ decision }`, where Approve maps to `allow` and Deny
 * to `deny` (US-008). Every textual field is runner/agent text and renders through `{{ }}` interpolation only.
 */

const cardFile = webFile('components', 'fleet', 'threads', 'ThreadApprovalCard.vue')

const enLocale = require('../../i18n/locales/en.json') as Record<string, unknown>
const zhLocale = require('../../i18n/locales/zh.json') as Record<string, unknown>

/** An i18n stub resolving against a real locale tree, interpolating `{name}` placeholders. */
function localeI18n(tree: Record<string, unknown>) {
  const lookup = (key: string): unknown =>
    key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], tree)
  return {
    t: (key: string, named: Record<string, unknown> = {}): string => {
      const value = lookup(key)
      if (typeof value !== 'string') return key
      return value.replace(/\{(\w+)\}/g, (match, name: string) => (name in named ? String(named[name]) : match))
    },
    te: (key: string): boolean => lookup(key) !== undefined,
  }
}

const approval = (over: Partial<ThreadPendingApprovalDto> = {}): ThreadPendingApprovalDto => ({
  requestId: 'req1',
  tool: 'bash',
  summary: 'Run the migration against the dev database',
  command: 'bun run db:migrate',
  reason: 'The schema changed in this turn',
  expiresAt: '2099-10-14T10:10:00.000Z',
  ...over,
})

const thread = (over: Partial<ThreadDetailDto> = {}): ThreadDetailDto => ({
  id: 'th1',
  kind: 'REPO',
  repoId: 'r1',
  baseRef: 'main',
  feature: 'add-auth',
  title: 'Auth spec',
  createdById: 'u1',
  runnerId: 'rn1',
  backend: { kind: 'native', model: 'gpt-5' },
  status: 'ACTIVE',
  archivedAt: null,
  skills: [],
  maxCostUsd: '5',
  costUsd: '0',
  tokens: null,
  specPath: null,
  pendingQuestion: null,
  session: null,
  lastActivityAt: '2026-10-14T00:00:00.000Z',
  createdAt: '2026-10-14T00:00:00.000Z',
  activeJob: null,
  sendRefusal: null,
  handoff: { plan: null, run: null },
  mode: 'ask',
  pendingApprovals: [approval()],
  ...over,
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
}

/** Mounts the card over the REAL thread controller (fake `$api`), so a click reaches the path and body a browser sends. */
function mountCard(over: {
  approval?: ThreadPendingApprovalDto
  canDecide?: boolean
  locale?: 'en' | 'zh'
  postError?: unknown
  refreshError?: unknown
  policyStatus?: () => Promise<{ status: string }>
  postAnswer?: unknown
  workspace?: boolean
  pending?: boolean
} = {}) {
  let releasePost: () => void = () => undefined
  const get = jest.fn(async () => {
    if (over.refreshError) throw over.refreshError
    return thread()
  })
  const post = jest.fn(async () => {
    if (over.postError !== undefined) throw over.postError
    if (over.pending) { await new Promise<void>((resolve) => { releasePost = resolve }) }
    return over.postAnswer ?? {}
  })
  const patch = jest.fn(async () => ({}))
  const controller = createThreadController({
    api: { get, post, patch },
    ...(over.workspace ? { threadPath: '/threads/th1' } : { slug: 'acme' }),
    threadId: 'th1',
    openStream: () => ({ close: () => undefined }),
    setTimer: () => 0,
    clearTimer: () => undefined,
    now: () => 0,
  })
  const version = Vue.ref(0)
  const app = mountSfc(cardFile, {
    alias: {
      '~/composables/useApprovalInbox': { useApprovalInbox: () => ({
        get: over.policyStatus ?? (async () => ({ status: 'pending' })),
        approvalRequestsVersion: version,
      }) },
    },
    props: {
      approval: over.approval ?? approval(),
      canDecide: over.canDecide ?? true,
      decide: controller.decideApproval,
    },
    components: uiStubs,
    globals: { useI18n: () => localeI18n(over.locale === 'zh' ? zhLocale : enLocale) },
  })
  const byId = (id: string): ReturnType<typeof app.one> => app.one(`[data-testid="${id}"]`)
  return {
    app,
    version,
    post,
    release: () => releasePost(),
    byId,
    textOf: (id: string): string => {
      const found = byId(id)
      return found === undefined ? '' : app.textOf(found)
    },
    click: (id: string): unknown => {
      const found = byId(id)
      const onClick = found?.props.onClick
      if (typeof onClick === 'function') return (onClick as () => unknown)()
    },
    disabled: (id: string): unknown => byId(id)?.props.disabled,
  }
}

describe('US-012 AC-6..AC-9, AC-12: ThreadApprovalCard', () => {
  test('a successful POST stays queued if reloading the thread fails', async () => {
    const m = mountCard({ refreshError: new Error('offline') })
    await m.click('thread-approval-approve')
    await settle()
    expect(m.disabled('thread-approval-approve')).toBe(true)
    expect(m.disabled('thread-approval-retry')).toBe(true)
    await m.click('thread-approval-retry')
    expect(m.post).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test('an expired queued request cannot be resent', async () => {
    const m = mountCard()
    await m.click('thread-approval-approve')
    await settle()
    m.app.setProps({ approval: approval({ expiresAt: '2000-01-01T00:00:00Z' }) })
    await settle()
    expect(m.disabled('thread-approval-retry')).toBe(true)
    await m.click('thread-approval-retry')
    expect(m.post).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test('AC-6: renders the request tool, summary, command and reason', async () => {
    const m = mountCard()
    await settle()

    expect(m.textOf('thread-approval-tool')).toBe('bash')
    expect(m.textOf('thread-approval-summary')).toBe('Run the migration against the dev database')
    expect(m.textOf('thread-approval-command')).toContain('bun run db:migrate')
    expect(m.textOf('thread-approval-reason')).toContain('The schema changed in this turn')
    m.app.unmount()
  })

  test('AC-11/AC-12: reveals bidi override in the command and warns', async () => {
    const m = mountCard({ approval: approval({ command: 'rm -rf /tmp/\u202Ex' }) })
    await settle()
    expect(m.textOf('thread-approval-command')).toContain('<U+202E>')
    expect(m.textOf('thread-approval-invisible')).toBe(
      'Warning: 1 invisible or control characters are shown as markers.',
    )
    m.app.unmount()
  })

  test('AC-13: does not warn when approval fields contain no invisible characters', async () => {
    const m = mountCard()
    await settle()
    expect(m.byId('thread-approval-invisible')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-6 (text only): a summary carrying <img src=x> renders as literal text and creates no element', async () => {
    const m = mountCard({ approval: approval({ summary: 'Delete <img src=x onerror="boom()"> now' }) })
    await settle()

    expect(m.textOf('thread-approval-summary')).toBe('Delete <img src=x onerror="boom()"> now')
    expect(m.app.find('img')).toHaveLength(0)
    m.app.unmount()
  })

  test('AC-1: web exposure true renders the translated web exposure badge', async () => {
    const webApproval = approval({ webExposure: true })
    const m = mountCard({ approval: webApproval })
    await settle()

    expect(m.byId('thread-approval-web-exposure')).toBeDefined()
    expect(m.textOf('thread-approval-web-exposure')).toBe('web exposure')
    m.app.unmount()
  })

  test('AC-2: approval without web exposure renders no web exposure badge', async () => {
    const m = mountCard()
    await settle()

    expect(m.byId('thread-approval-web-exposure')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-3: unsandboxed and web exposure render both badges', async () => {
    const webApproval = approval({ unsandboxed: true, webExposure: true })
    const m = mountCard({ approval: webApproval })
    await settle()

    expect(m.textOf('thread-approval-unsandboxed')).toBe('Unsandboxed')
    expect(m.textOf('thread-approval-web-exposure')).toBe('web exposure')
    m.app.unmount()
  })

  test('AC-4: English locale defines the web exposure label', () => {
    expect((enLocale.fleet as { threads: { approval: { webExposure: string } } }).threads.approval.webExposure)
      .toBe('web exposure')
  })

  test('AC-5: Chinese locale defines the web exposure label', () => {
    expect((zhLocale.fleet as { threads: { approval: { webExposure: string } } }).threads.approval.webExposure)
      .toBe('网页暴露')
  })

  test('AC-7: unsandboxed true renders the Unsandboxed badge', async () => {
    const m = mountCard({ approval: approval({ unsandboxed: true }) })
    await settle()

    expect(m.textOf('thread-approval-unsandboxed')).toBe('Unsandboxed')
    m.app.unmount()
  })

  test('AC-7 (control): a request without unsandboxed renders no badge', async () => {
    const m = mountCard()
    await settle()

    expect(m.byId('thread-approval-unsandboxed')).toBeUndefined()
    m.app.unmount()
  })

  test("AC-8: Approve posts { decision: allow } to the approval endpoint of its own request id", async () => {
    const m = mountCard({ approval: approval({ requestId: 'req-42' }) })
    await settle()

    m.click('thread-approval-approve')
    await settle()

    expect(m.post).toHaveBeenCalledTimes(1)
    expect(m.post).toHaveBeenCalledWith('/projects/acme/threads/th1/approvals/req-42', { decision: 'allow' })
    m.app.unmount()
  })

  test("AC-9: Deny posts { decision: deny } to the approval endpoint of its own request id", async () => {
    const m = mountCard({ approval: approval({ requestId: 'req-42' }) })
    await settle()

    m.click('thread-approval-deny')
    await settle()

    expect(m.post).toHaveBeenCalledTimes(1)
    expect(m.post).toHaveBeenCalledWith('/projects/acme/threads/th1/approvals/req-42', { decision: 'deny' })
    m.app.unmount()
  })

  test('a non-creator sees the request but no decision controls', async () => {
    const m = mountCard({ canDecide: false })
    await settle()

    expect(m.textOf('thread-approval-tool')).toBe('bash')
    expect(m.byId('thread-approval-approve')).toBeUndefined()
    expect(m.byId('thread-approval-deny')).toBeUndefined()
    expect(m.textOf('thread-approval-awaiting')).toBe("Waiting for the thread's creator to decide.")
    m.app.unmount()
  })

  test('a refused decision renders the API message and keeps both controls usable', async () => {
    const m = mountCard({ postError: { data: { message: 'This request is no longer pending.' } } })
    await settle()

    m.click('thread-approval-approve')
    await settle()

    expect(m.textOf('thread-approval-error')).toBe('This request is no longer pending.')
    expect(m.disabled('thread-approval-approve')).toBe(false)
    expect(m.disabled('thread-approval-deny')).toBe(false)
    m.app.unmount()
  })

  // Branch fix B3: a 200 only means the decision was queued; the runner may reject it and the request stays pending.
  // The card must stay visible, say the decision is queued, and offer a resend — never hide an unresolved request.
  test('B3: an accepted decision keeps the card visible and marks it queued', async () => {
    const m = mountCard({ approval: approval({ requestId: 'req-7' }) })
    await settle()

    m.click('thread-approval-approve')
    await settle()

    expect(m.post).toHaveBeenCalledWith('/projects/acme/threads/th1/approvals/req-7', { decision: 'allow' })
    // The thread the fake reloads still lists the request, which is exactly the unresolved state the card must show.
    expect(m.byId('thread-approval')).toBeDefined()
    expect(m.textOf('thread-approval-queued')).toBe('Decision sent. Waiting for the session to apply it.')
    expect(m.disabled('thread-approval-approve')).toBe(true)
    expect(m.disabled('thread-approval-deny')).toBe(true)
    m.app.unmount()
  })

  test('B3: a queued decision can be sent again for a request the session has not resolved', async () => {
    const m = mountCard({ approval: approval({ requestId: 'req-7' }) })
    await settle()

    m.click('thread-approval-deny')
    await settle()
    expect(m.byId('thread-approval-retry')).toBeDefined()

    m.click('thread-approval-retry')
    await settle()

    expect(m.post).toHaveBeenCalledTimes(2)
    expect(m.post).toHaveBeenLastCalledWith('/projects/acme/threads/th1/approvals/req-7', { decision: 'deny' })
    m.app.unmount()
  })

  test('B3: a retry that the API refuses clears the queued mark and shows the message', async () => {
    const m = mountCard()
    await settle()

    m.click('thread-approval-approve')
    await settle()
    expect(m.byId('thread-approval-queued')).toBeDefined()

    m.post.mockRejectedValueOnce({ data: { message: 'The session already closed.' } })
    m.click('thread-approval-retry')
    await settle()

    expect(m.textOf('thread-approval-queued')).toBe('')
    expect(m.textOf('thread-approval-error')).toBe('The session already closed.')
    expect(m.disabled('thread-approval-approve')).toBe(false)
    m.app.unmount()
  })

  // Branch fix B3 (review round 2): a 200 only means the command was QUEUED. When the runner then rejects the
  // acknowledgement, the thread keeps the request pending and its `delivery` says so; the card must stop claiming the
  // decision is queued, word the rejection, and let the person decide again.
  const rejectedDelivery = (over: Partial<ThreadApprovalDelivery> = {}): ThreadApprovalDelivery => ({
    decision: 'allow', result: 'rejected', detail: 'expired', at: '2026-10-14T10:00:00.000Z', ...over,
  })

  test('B3: an enqueue followed by a rejected acknowledgement clears the queued mark and shows the runner detail', async () => {
    const m = mountCard({ approval: approval({ requestId: 'req-7' }) })
    await settle()

    m.click('thread-approval-approve')
    await settle()
    expect(m.textOf('thread-approval-queued')).toBe('Decision sent. Waiting for the session to apply it.')
    expect(m.disabled('thread-approval-approve')).toBe(true)

    // The runner's ack arrives on the thread (the page reloads it), and the request is still pending with a rejection.
    m.app.setProps({ approval: approval({ requestId: 'req-7', delivery: rejectedDelivery() }) })
    await settle()

    expect(m.byId('thread-approval-queued')).toBeUndefined()
    expect(m.textOf('thread-approval-rejected')).toBe('The runner did not apply the decision: expired')
    expect(m.disabled('thread-approval-approve')).toBe(false)
    expect(m.disabled('thread-approval-deny')).toBe(false)
    expect(m.byId('thread-approval')).toBeDefined()
    m.app.unmount()
  })

  test.each(['API refusal', 'thrown error'] as const)(
    'B3: enqueue then runner rejection then %s on resend preserves the rejection and enables decisions',
    async (failure) => {
      const m = mountCard({ approval: approval({ requestId: 'req-7' }) })
      try {
        await settle()
        await m.click('thread-approval-approve')
        await settle()
        expect(m.byId('thread-approval-queued')).toBeDefined()

        m.app.setProps({ approval: approval({ requestId: 'req-7', delivery: rejectedDelivery() }) })
        await settle()
        expect(m.textOf('thread-approval-rejected')).toBe('The runner did not apply the decision: expired')

        const error = { data: { message: 'The session already closed.' } }
        if (failure === 'API refusal') m.post.mockRejectedValueOnce(error)
        else m.app.setProps({ decide: async () => { throw error } })
        await settle()

        await expect(m.click('thread-approval-deny')).resolves.toBeUndefined()
        await settle()

        expect(m.textOf('thread-approval-queued')).toBe('')
        expect(m.textOf('thread-approval-rejected')).toBe('The runner did not apply the decision: expired')
        expect(m.textOf('thread-approval-error')).toBe('The session already closed.')
        expect(m.disabled('thread-approval-approve')).toBe(false)
        expect(m.disabled('thread-approval-deny')).toBe(false)
      } finally {
        m.app.unmount()
      }
    },
  )

  test('B3: a rejection the runner gives without a detail is worded without one', async () => {
    const m = mountCard({ approval: approval({ requestId: 'req-7', delivery: rejectedDelivery({ detail: null }) }) })
    await settle()

    expect(m.textOf('thread-approval-rejected')).toBe('The runner did not apply the decision.')
    expect(m.disabled('thread-approval-approve')).toBe(false)
    m.app.unmount()
  })

  test('B3: a rejection detail is runner text and renders as literal text only', async () => {
    const m = mountCard({ approval: approval({ delivery: rejectedDelivery({ detail: '<img src=x onerror="boom()">' }) }) })
    await settle()

    expect(m.textOf('thread-approval-rejected')).toBe('The runner did not apply the decision: <img src=x onerror="boom()">')
    expect(m.app.find('img')).toHaveLength(0)
    m.app.unmount()
  })

  test('B3: an ok acknowledgement keeps the card queued until the session resolves the request', async () => {
    const m = mountCard({ approval: approval({ requestId: 'req-7' }) })
    await settle()

    m.click('thread-approval-deny')
    await settle()
    m.app.setProps({ approval: approval({ requestId: 'req-7', delivery: rejectedDelivery({ decision: 'deny', result: 'ok', detail: null }) }) })
    await settle()

    expect(m.byId('thread-approval-rejected')).toBeUndefined()
    expect(m.textOf('thread-approval-queued')).toBe('Decision sent. Waiting for the session to apply it.')
    expect(m.disabled('thread-approval-deny')).toBe(true)
    m.app.unmount()
  })

  test('B3: a resend after a rejection is queued again instead of showing the previous attempt\'s outcome', async () => {
    const m = mountCard({ approval: approval({ requestId: 'req-7', delivery: rejectedDelivery() }) })
    await settle()
    expect(m.textOf('thread-approval-rejected')).toBe('The runner did not apply the decision: expired')

    m.click('thread-approval-deny')
    await settle()

    expect(m.post).toHaveBeenCalledWith('/projects/acme/threads/th1/approvals/req-7', { decision: 'deny' })
    expect(m.byId('thread-approval-rejected')).toBeUndefined()
    expect(m.textOf('thread-approval-queued')).toBe('Decision sent. Waiting for the session to apply it.')
    m.app.unmount()
  })

  test('B3: a different rejection after a resend is shown as the new attempt\'s outcome', async () => {
    const m = mountCard({ approval: approval({ requestId: 'req-7', delivery: rejectedDelivery() }) })
    await settle()

    m.click('thread-approval-approve')
    await settle()
    m.app.setProps({ approval: approval({ requestId: 'req-7', delivery: rejectedDelivery({ detail: 'session_closed', at: '2026-10-14T10:05:00.000Z' }) }) })
    await settle()

    expect(m.textOf('thread-approval-rejected')).toBe('The runner did not apply the decision: session_closed')
    expect(m.byId('thread-approval-queued')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-12: the Approve label is English with the English locale and Chinese with the Chinese locale', async () => {
    const en = mountCard()
    await settle()
    expect(en.textOf('thread-approval-approve')).toBe('Approve')
    en.app.unmount()

    const zh = mountCard({ locale: 'zh' })
    await settle()
    expect(zh.textOf('thread-approval-approve')).toBe('批准')
    expect(zh.textOf('thread-approval-deny')).toBe('拒绝')
    zh.app.unmount()
  })
})

const review = (over: Partial<NonNullable<ThreadPendingApprovalDto['webReview']>> = {}): NonNullable<ThreadPendingApprovalDto['webReview']> => ({
  readCount: 5,
  incomplete: false,
  reads: [{ seq: 5, title: 'First result', url: 'https://a.example/x' }, { seq: 5, title: 'Second result', url: 'https://b.example/y' }],
  ...over,
})
const reviewed = (r = review(), over: Partial<ThreadPendingApprovalDto> = {}) => approval({ webExposure: true, webReview: r, ...over })
const grant = { grant: 'until-next-read', throughReadCount: 5 }

describe('thread-web-trust US-007: review and trust', () => {
  test('AC-1: readCount is separate from the retained entries, in order', async () => {
    const m = mountCard({ approval: reviewed() })
    await settle()
    expect(m.textOf('thread-approval-review-count')).toContain('read 5')
    expect(m.textOf('thread-approval-review-shown')).toContain('2 retained')
    const titles = m.app.find('[data-testid="thread-approval-review-title"]').map(n => m.app.textOf(n))
    const urls = m.app.find('[data-testid="thread-approval-review-url"]').map(n => m.app.textOf(n))
    expect(titles).toEqual(['First result', 'Second result'])
    expect(urls).toEqual(['https://a.example/x', 'https://b.example/y'])
    m.app.unmount()
  })

  test('AC-2: HTML and invisible characters render inert and revealed', async () => {
    const m = mountCard({ approval: reviewed(review({ reads: [{ seq: 5, title: '<img src=x onerror=1>\u202E', url: 'https://a.example/\u200B' }] })) })
    await settle()
    expect(m.app.find('img')).toHaveLength(0)
    expect(m.textOf('thread-approval-review')).toContain('<img src=x onerror=1><U+202E>')
    expect(m.textOf('thread-approval-review')).toContain('<U+200B>')
    expect(m.textOf('thread-approval-review-invisible')).toContain('2')
    m.app.unmount()
  })

  test.each(['en', 'zh'] as const)('AC-3: a complete eligible card explains the trust (%s)', async (locale) => {
    const m = mountCard({ approval: reviewed(), locale })
    await settle()
    const tree = (locale === 'zh' ? zhLocale : enLocale) as { fleet: { threads: { approval: { trustExplain: string } } } }
    expect(m.textOf('thread-approval-trust-explain')).toBe(tree.fleet.threads.approval.trustExplain.replace('{count}', '5'))
    expect(m.textOf('thread-approval-trust-explain')).toContain('5')
    m.app.unmount()
  })

  test('AC-4: the trust action cannot invoke decide on ineligible cards', async () => {
    const cases: Array<[string, Parameters<typeof mountCard>[0]]> = [
      ['ordinary', { approval: approval() }],
      ['unauthorized', { approval: reviewed(), canDecide: false }],
      ['expired', { approval: reviewed(review(), { expiresAt: '2000-01-01T00:00:00Z' }) }],
      ['delivered', { approval: reviewed(review(), { delivery: { decision: 'allow', result: 'ok', detail: null, at: '2026-01-01T00:00:00Z' } }) }],
    ]
    for (const [, over] of cases) {
      const m = mountCard(over)
      await settle()
      await m.click('thread-approval-trust')
      await settle()
      expect(m.post).not.toHaveBeenCalled()
      m.app.unmount()
    }
    const preview = mountCard({ approval: reviewed() })
    preview.app.setProps({ previewOnly: true })
    await settle()
    await preview.click('thread-approval-trust')
    expect(preview.post).not.toHaveBeenCalled()
    preview.app.unmount()
    const queued = mountCard({ approval: reviewed() })
    await queued.click('thread-approval-trust')
    await settle()
    await queued.click('thread-approval-trust')
    expect(queued.post).toHaveBeenCalledTimes(1)
    queued.app.unmount()
  })

  test('AC-5/AC-6: incomplete review warns before submitting; cancel submits nothing', async () => {
    const m = mountCard({ approval: reviewed(review({ incomplete: true })) })
    await settle()
    await m.click('thread-approval-trust')
    await settle()
    expect(m.textOf('thread-approval-trust-warning')).toBe('Some results may be missing. Trust all reads through 5, including those not shown?')
    expect(m.post).not.toHaveBeenCalled()
    await m.click('thread-approval-trust-cancel')
    await settle()
    expect(m.byId('thread-approval-trust-confirmation')).toBeUndefined()
    expect(m.post).not.toHaveBeenCalled()
    m.app.unmount()
  })

  test('AC-7: project complete review posts the grant', async () => {
    const m = mountCard({ approval: reviewed(review(), { requestId: 'req/1' }) })
    await m.click('thread-approval-trust')
    await settle()
    expect(m.post).toHaveBeenCalledWith('/projects/acme/threads/th1/approvals/req%2F1', { decision: 'allow', webTrust: grant })
    m.app.unmount()
  })

  test('AC-8: workspace incomplete review posts confirmOmitted after Confirm', async () => {
    const m = mountCard({ approval: reviewed(review({ incomplete: true })), workspace: true })
    await m.click('thread-approval-trust')
    await m.click('thread-approval-trust-confirm')
    await settle()
    expect(m.post).toHaveBeenCalledWith('/threads/th1/approvals/req1', { decision: 'allow', webTrust: { ...grant, confirmOmitted: true } })
    m.app.unmount()
  })

  test('AC-9: repeating Confirm while pending posts once', async () => {
    const m = mountCard({ approval: reviewed(review({ incomplete: true })), pending: true })
    await m.click('thread-approval-trust')
    await m.click('thread-approval-trust-confirm')
    await m.click('thread-approval-trust-confirm')
    await settle()
    expect(m.post).toHaveBeenCalledTimes(1)
    m.release()
    await settle()
    m.app.unmount()
  })

  test.each([
    ['requestId', (a: ThreadPendingApprovalDto) => ({ ...a, requestId: 'other' })],
    ['readCount', (a: ThreadPendingApprovalDto) => ({ ...a, webReview: review({ incomplete: true, readCount: 6 }) })],
    ['reads', (a: ThreadPendingApprovalDto) => ({ ...a, webReview: review({ incomplete: true, reads: [] }) })],
  ])('AC-10: a changed %s while confirming prevents the submit', async (_name, change) => {
    const base = reviewed(review({ incomplete: true }))
    const m = mountCard({ approval: base })
    await m.click('thread-approval-trust')
    m.app.setProps({ approval: change(base) })
    await settle()
    await m.click('thread-approval-trust-confirm')
    await settle()
    expect(m.post).not.toHaveBeenCalled()
    m.app.unmount()
  })

  test('AC-11/AC-14: retry resends the original grant while unchanged, not after a change', async () => {
    const base = reviewed(review({ incomplete: true }))
    const m = mountCard({ approval: base })
    await m.click('thread-approval-trust')
    await m.click('thread-approval-trust-confirm')
    await settle()
    const rejected = { ...base, delivery: { decision: 'allow' as const, result: 'rejected' as const, detail: 'stale', at: '2026-01-02T00:00:00Z' } }
    m.app.setProps({ approval: rejected })
    await settle()
    await m.click('thread-approval-retry')
    await settle()
    expect(m.post).toHaveBeenLastCalledWith('/projects/acme/threads/th1/approvals/req1', { decision: 'allow', webTrust: { ...grant, confirmOmitted: true } })
    expect(m.post).toHaveBeenCalledTimes(2)
    // a different review: Retry must not send the stored grant
    m.app.setProps({ approval: { ...rejected, delivery: { ...rejected.delivery, at: '2026-01-03T00:00:00Z' }, webReview: review({ incomplete: true, readCount: 7 }) } })
    await settle()
    await m.click('thread-approval-retry')
    await settle()
    expect(m.post).toHaveBeenCalledTimes(2)
    m.app.unmount()
  })

  test('AC-12: a refused grant shows the API error', async () => {
    const m = mountCard({ approval: reviewed(), postError: new Error('grant refused') })
    await m.click('thread-approval-trust')
    await settle()
    expect(m.textOf('thread-approval-error')).toContain('grant refused')
    m.app.unmount()
  })

  test('AC-13: Allow once and Deny post only the decision', async () => {
    const m = mountCard({ approval: reviewed() })
    await m.click('thread-approval-approve')
    await settle()
    expect(m.post).toHaveBeenCalledWith('/projects/acme/threads/th1/approvals/req1', { decision: 'allow' })
    m.app.unmount()
    const d = mountCard({ approval: reviewed() })
    await d.click('thread-approval-deny')
    await settle()
    expect(d.post).toHaveBeenCalledWith('/projects/acme/threads/th1/approvals/req1', { decision: 'deny' })
    d.app.unmount()
  })

  test('B3: an executed policy does not supersede a rejection that arrived during submission', async () => {
    const m = mountCard({
      pending: true,
      policyStatus: async () => ({ status: 'executed' }),
      postAnswer: { id: 'apr-9', permissionKey: 'thread.answer', status: 'pending' },
    })
    try {
      const sending = m.click('thread-approval-approve')
      m.app.setProps({ approval: approval({ delivery: {
        decision: 'allow', result: 'rejected', detail: 'expired', at: '2026-10-14T10:00:00Z',
      } }) })
      await settle()
      m.release()
      await sending
      await settle()
      expect(m.byId('thread-approval-policy-pending')).toBeUndefined()
      expect(m.textOf('thread-approval-rejected')).toBe('The runner did not apply the decision: expired')
      expect(m.byId('thread-approval-queued')).toBeUndefined()
      expect(m.disabled('thread-approval-deny')).toBe(false)
    } finally { m.app.unmount() }
  })

  test('an executed policy moves the card to queued without sending another answer', async () => {
    const m = mountCard({
      policyStatus: async () => ({ status: 'executed' }),
      postAnswer: { id: 'apr-9', permissionKey: 'thread.answer', status: 'pending' },
    })
    await m.click('thread-approval-approve')
    await settle()
    expect(m.byId('thread-approval-policy-pending')).toBeUndefined()
    expect(m.byId('thread-approval-queued')).toBeDefined()
    expect(m.disabled('thread-approval-deny')).toBe(true)
    expect(m.post).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test('keeps a held answer on a failed lookup and detects remote cancellation on the next poll', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
    const policyStatus = jest.fn(async () => ({ status: 'cancelled' }))
      .mockRejectedValueOnce(new Error('offline'))
    const m = mountCard({ policyStatus, postAnswer: { id: 'apr-9', permissionKey: 'thread.answer', status: 'pending' } })
    try {
      await m.click('thread-approval-approve')
      await settle()
      expect(m.disabled('thread-approval-deny')).toBe(true)
      await jest.advanceTimersByTimeAsync(10_000)
      await settle()
      expect(m.disabled('thread-approval-deny')).toBe(false)
      await jest.advanceTimersByTimeAsync(20_000)
      expect(policyStatus).toHaveBeenCalledTimes(2)
      expect(m.post).toHaveBeenCalledTimes(1)
    } finally {
      m.app.unmount()
      jest.useRealTimers()
    }
  })

  test.each(['cancelled', 'rejected', 'expired', 'failed'])('releases the card when the policy is %s without a runner delivery', async (status) => {
    const policyStatus = jest.fn(async () => ({ status: 'pending' }))
    const m = mountCard({ policyStatus, postAnswer: { id: 'apr-9', permissionKey: 'thread.answer', status: 'pending' } })
    await m.click('thread-approval-approve')
    await settle()
    expect(m.disabled('thread-approval-deny')).toBe(true)
    policyStatus.mockResolvedValue({ status })
    m.version.value++
    await settle()
    expect(policyStatus).toHaveBeenCalledWith('apr-9')
    expect(m.byId('thread-approval-policy-pending')).toBeUndefined()
    expect(m.disabled('thread-approval-deny')).toBe(false)
    expect(m.post).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test.each([false, true])('AC-15: a 202 thread.answer summary shows the policy-pending state (workspace=%s)', async (workspace) => {
    const m = mountCard({ approval: reviewed(), workspace, postAnswer: { id: 'apr-9', permissionKey: 'thread.answer', status: 'pending' } })
    await m.click('thread-approval-trust')
    await settle()
    for (const action of ['approve', 'deny', 'trust']) {
      expect(m.disabled('thread-approval-' + action)).toBe(true)
      await m.click('thread-approval-' + action)
    }
    expect(m.post).toHaveBeenCalledTimes(1)
    expect(m.textOf('thread-approval-policy-pending')).toContain('apr-9')
    m.app.setProps({ approval: reviewed(review(), { delivery: { decision: 'allow', result: 'rejected', detail: 'expired', at: '2026-01-01T00:00:00Z' } }) })
    await settle()
    expect(m.byId('thread-approval-policy-pending')).toBeUndefined()
    expect(m.disabled('thread-approval-deny')).toBe(false)
    expect(m.byId('thread-approval-queued')).toBeUndefined()
    m.app.unmount()
  })
})
