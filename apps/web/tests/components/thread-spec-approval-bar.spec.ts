import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import type { ThreadDetailDto, ThreadWorktreeDto } from '~/lib/thread-types'

const file = webFile('components', 'fleet', 'threads', 'ThreadSpecApprovalBar.vue')
const wt = (repoId: string, over: Partial<ThreadWorktreeDto> = {}): ThreadWorktreeDto => ({
  id: repoId, threadId: 'th', repoId, repo: `owner/${repoId}`, feature: `f-${repoId}`, baseRef: 'main', specPath: 'spec.md',
  writtenPaths: [], publishedSha: 'sha', specPublished: true, lastWrite: null, stale: false, prUrl: null, prNumber: null,
  prError: null, prReviewJobId: null, prReviewError: null, handoff: { plan: null, run: null }, latestSpecSha256: 'hash',
  publishedSpecSha256: 'hash', ...over,
})
const thread = (rows: ThreadWorktreeDto[]): ThreadDetailDto => ({
  id: 'th', kind: 'PROJECT', repoId: null, baseRef: null, feature: null, title: 'Thread', createdById: 'u', runnerId: null,
  backend: { kind: 'native', model: 'model-x' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: '5', costUsd: '0',
  tokens: null, specPath: null, pendingQuestion: null, session: null, lastActivityAt: '', createdAt: '', activeJob: null,
  preApproval: null, sendRefusal: null, handoff: { plan: null, run: null }, worktrees: rows,
})
const settle = async () => { await Vue.nextTick(); await new Promise(resolve => setImmediate(resolve)); await Vue.nextTick() }
const click = async (node: FakeNode | undefined) => { (node?.props.onClick as () => void)(); await settle() }

async function mount(rows: ThreadWorktreeDto[], response: unknown = {}) {
  const post = jest.fn(async (_path: string, _body: Record<string, unknown>) => { if (response instanceof Error) throw response; return response })
  const publish = jest.fn(async (_repoId: string) => ({ ok: true }))
  const app = mountSfc(file, {
    props: { slug: 'proj', thread: thread(rows), publish }, components: { ...uiStubs },
    alias: { '~/composables/useApi': { useApi: () => ({ $api: { post } }), extractApiError: (error: unknown) => error instanceof Error ? error.message : 'API error' } },
    globals: { useI18n: () => enI18n() },
  })
  await settle()
  return { app, post, publish }
}

describe('US-011 ThreadSpecApprovalBar', () => {
  test('AC-5, AC-10: renders repository rows with default caps and total; editing a cap updates total', async () => {
    const { app } = await mount([wt('r1'), wt('r2')])
    expect(app.find('input').map(input => input.props.value)).toEqual([10, 10])
    expect(app.find('[data-testid="bundle-total"]')[0] && app.textOf(app.find('[data-testid="bundle-total"]')[0])).toContain('20.00')
    expect(app.textOf(app.root)).toContain('owner/r1')
    expect(app.textOf(app.root)).toContain('feat/f-r2')
    const input = app.find('input')[0]
    ;(input.props.onInput as (event: unknown) => void)({ target: { value: '4' } })
    await settle()
    expect(app.textOf(app.find('[data-testid="bundle-total"]')[0])).toContain('14.00')
    app.unmount()
  })
  test('AC-6, AC-11: publish step invokes each unpublished repo only; refreshed thread shows start step', async () => {
    const { app, publish } = await mount([wt('r1', { writtenPaths: ['spec.md'] }), wt('r2')])
    expect(app.textOf(app.one('[data-testid="bundle-action"]') as FakeNode)).toBe('Publish specs')
    await click(app.one('[data-testid="bundle-action"]'))
    expect(publish).toHaveBeenCalledTimes(1)
    expect(publish).toHaveBeenCalledWith('r1')
    app.unmount()
    const refreshed = await mount([wt('r1'), wt('r2')])
    expect(refreshed.app.textOf(refreshed.app.one('[data-testid="bundle-action"]') as FakeNode)).toBe('Approve & start flow')
    refreshed.app.unmount()
    app.unmount()
  })
  test('AC-7, AC-9: sends one bundle with default roles and shows the approval wait response', async () => {
    const { app, post } = await mount([wt('r1')], { id: 'request-1', permissionKey: 'fleet.flow.start', status: 'pending' })
    await click(app.one('[data-testid="bundle-action"]'))
    expect(post).toHaveBeenCalledWith('/projects/proj/threads/th/flow-bundles', {
      repos: [{ repoId: 'r1', specSha: 'sha', costCapUsd: 10 }], roles: { reviewer: 'model-x', supervisor: 'model-x' },
    })
    expect(app.one('[data-testid="bundle-waiting"]')).toBeDefined()
    app.unmount()
  })
  test('AC-8: a 409 API message is shown without resetting entered caps', async () => {
    const { app } = await mount([wt('r1')], new Error('Bundle is stale'))
    const input = app.find('input')[0]
    ;(input.props.onInput as (event: unknown) => void)({ target: { value: '4' } })
    await settle()
    await click(app.one('[data-testid="bundle-action"]'))
    expect(app.one('[data-testid="bundle-error"]')).toBeDefined()
    expect(app.find('input')[0].props.value).toBe(4)
    app.unmount()
  })
})
