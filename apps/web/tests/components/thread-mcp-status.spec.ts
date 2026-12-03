import { describe, expect, test } from '@jest/globals'
import { defineComponent, h } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { i18nStub } from '../helpers/fleet-harness'
import type { ThreadDetailDto, ThreadMcpStatus } from '~/lib/thread-types'

const status: ThreadMcpStatus = {
  servers: [
    { id: 'docs', source: 'project', transport: 'http', state: 'attached' },
    { id: 'repo-tools', source: 'repo', transport: 'stdio', state: 'dropped', reason: 'connection-refused' },
  ],
  withheld: [
    { serverId: 'docs', source: 'project', name: 'search_docs', reason: 'absent-from-lock', schemaHash: 'a'.repeat(64), description: 'Search the docs' },
    { serverId: 'repo-tools', source: 'repo', name: 'run_query', reason: 'schema-changed', schemaHash: 'b'.repeat(64), description: 'Run a query' },
  ],
  withheldOmitted: 3,
}

const componentFile = webFile('components', 'fleet', 'threads', 'ThreadMcpStatus.vue')
const mountStatus = (mcp: ThreadMcpStatus) => mountSfc(componentFile, {
  props: { mcp },
  globals: { useI18n: () => ({ t: (key: string, named?: Record<string, unknown>) => key === 'fleet.threads.mcp.withheldOmitted' ? `${key} ${String(named?.count)}` : key }) },
})

const timelineChildStubs = Object.fromEntries([
  'FleetThreadsThreadQuestionCard', 'FleetThreadsThreadActionCard', 'FleetThreadsThreadMessage',
  'FleetThreadsThreadWriteMarker', 'FleetThreadsThreadJobCard',
].map(name => [name, defineComponent({ setup: () => () => h('div') })]))

describe('US-019 ThreadMcpStatus', () => {
  test('AC-3: shows one server row per server with id, source, transport, and state', () => {
    const app = mountStatus(status)

    expect(app.find('[data-testid="thread-mcp-server"]')).toHaveLength(2)
    for (const value of ['docs', 'project', 'http', 'attached', 'repo-tools', 'repo', 'stdio', 'dropped']) {
      expect(app.text()).toContain(value)
    }
  })

  test('AC-4: a dropped server shows its reason', () => {
    expect(mountStatus(status).text()).toContain('connection-refused')
  })

  test('AC-5: project withheld tools show their name, reason, and project-settings approval hint', () => {
    const app = mountStatus(status)

    expect(app.text()).toContain('search_docs')
    expect(app.text()).toContain('absent-from-lock')
    expect(app.text()).toContain('fleet.threads.mcp.approveInSettings')
  })

  test('AC-6: repo withheld tools show the repository-lock approval hint', () => {
    expect(mountStatus(status).text()).toContain('fleet.threads.mcp.pinInRepoLock')
  })

  test('AC-7: withheld omitted count is interpolated into the notice', () => {
    expect(mountStatus(status).text()).toContain('fleet.threads.mcp.withheldOmitted 3')
  })

  test('runner-controlled reason and description are rendered as text, not HTML', () => {
    const app = mountStatus({
      servers: [{ id: 'hostile', source: 'repo', transport: 'http', state: 'dropped', reason: '<img src=x onerror=alert(1)>' }],
      withheld: [{ ...status.withheld[0], description: '<b>unsafe</b>' }],
    })

    expect(app.text()).toContain('<img src=x onerror=alert(1)>')
    expect(app.text()).toContain('<b>unsafe</b>')
    expect(app.find('img')).toHaveLength(0)
    expect(app.find('b')).toHaveLength(0)
  })

  test('AC-1: ThreadTimeline renders status for a session that has MCP data', () => {
    const timelineFile = webFile('components', 'fleet', 'threads', 'ThreadTimeline.vue')
    const thread: ThreadDetailDto = {
      id: 't1', kind: 'REPO', repoId: 'r1', baseRef: 'main', feature: 'feature', title: 'Thread',
      createdById: 'u1', runnerId: 'r1', backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null,
      skills: [], maxCostUsd: '5', costUsd: '0', tokens: null, specPath: null, pendingQuestion: null,
      session: { jobId: 'j1', state: 'live', resumed: false, contextReset: false, reason: null, at: 'now', mcp: status },
      lastActivityAt: 'now', createdAt: 'now', activeJob: null, sendRefusal: null, writtenPaths: [],
      publishedSha: null, specPublished: false, lastWrite: null, handoff: { plan: null, run: null }, preApproval: null,
    }
    const app = mountSfc(timelineFile, {
      props: { thread, messages: [], isCreator: true, canAnswer: true },
      globals: { useI18n: () => i18nStub(), useApprovalCountdown: () => ({ now: { value: new Date() } }) },
      components: timelineChildStubs,
      alias: { '~/composables/useApprovalCountdown': { useApprovalCountdown: () => ({ now: { value: new Date() } }) } },
    })

    expect(app.find('[data-testid="thread-mcp-status"]')).toHaveLength(1)
  })

  test('AC-2: ThreadTimeline omits status for a legacy session without MCP data', () => {
    const timelineFile = webFile('components', 'fleet', 'threads', 'ThreadTimeline.vue')
    const thread = {
      id: 't1', kind: 'REPO', repoId: 'r1', baseRef: 'main', feature: 'feature', title: 'Thread',
      createdById: 'u1', runnerId: 'r1', backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null,
      skills: [], maxCostUsd: '5', costUsd: '0', tokens: null, specPath: null, pendingQuestion: null,
      session: { jobId: 'j1', state: 'live', resumed: false, contextReset: false, reason: null, at: 'now' },
      lastActivityAt: 'now', createdAt: 'now', activeJob: null, sendRefusal: null, writtenPaths: [],
      publishedSha: null, specPublished: false, lastWrite: null, handoff: { plan: null, run: null }, preApproval: null,
    } as ThreadDetailDto
    const marker = defineComponent({ setup: () => () => h('div', { 'data-testid': 'thread-mcp-status' }) })
    const app = mountSfc(timelineFile, {
      props: { thread, messages: [], isCreator: true, canAnswer: true },
      globals: { useI18n: () => i18nStub(), useApprovalCountdown: () => ({ now: { value: new Date() } }) },
      components: { ...timelineChildStubs, FleetThreadsThreadMcpStatus: marker },
    })

    expect(app.find('[data-testid="thread-mcp-status"]')).toHaveLength(0)
  })
})
