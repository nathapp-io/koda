import { describe, expect, test } from '@jest/globals'
import { defineComponent, h, ref } from 'vue'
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

const signInStatus: ThreadMcpStatus = {
  servers: [{ id: 'docs', source: 'project', transport: 'http', state: 'dropped', signInRequired: true, reason: 'unauthorized' }],
  withheld: [],
}
const permissionSet = (keys: string[]) => ({ has: (key: string) => keys.includes(key), hasOwn: (key: string) => keys.includes(key) })
const mountWithPermissions = (slug: string, keys: string[]) => mountSfc(componentFile, {
  props: { mcp: signInStatus, slug },
  globals: {
    useI18n: () => ({ t: (key: string) => key }),
    useProjectPermissionsFor: () => ({ permissions: ref(permissionSet(keys)) }),
  },
})

describe('US-023 ThreadMcpStatus', () => {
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

  test('AC-1: dropped sign-in-required servers render the localized needs-sign-in state', () => {
    expect(mountWithPermissions('', []).text()).toContain('fleet.threads.mcp.needsSignIn')
  })

  test('AC-2: project.update readers get a project settings link', () => {
    const app = mountWithPermissions('proj', ['project.update'])
    const link = app.one('[data-testid="mcp-sign-in-link"]')
    expect(link).toBeDefined()
    expect(link?.props.href).toBe('/proj/settings?tab=project')
  })

  test('AC-3: readers without project.update get no sign-in link', () => {
    expect(mountWithPermissions('proj', []).one('[data-testid="mcp-sign-in-link"]')).toBeUndefined()
  })

  test('AC-4: an empty project slug gets no sign-in link', () => {
    expect(mountWithPermissions('', ['project.update']).one('[data-testid="mcp-sign-in-link"]')).toBeUndefined()
  })

  test('AC-5: an empty slug is passed as null to the reactive permission getter', () => {
    const targets: Array<string | null> = []
    const app = mountSfc(componentFile, {
      props: { mcp: signInStatus, slug: '' },
      globals: {
        useI18n: () => ({ t: (key: string) => key }),
        useProjectPermissionsFor: (getter: () => string | null) => {
          targets.push(getter())
          return { permissions: ref(permissionSet([])) }
        },
      },
    })
    expect(app.root.children.length).toBeGreaterThan(0)
    expect(targets).toEqual([null])
  })

  test('AC-7: a dropped server without signInRequired keeps its reason without sign-in diagnosis', () => {
    const app = mountStatus({ servers: [{ id: 'docs', source: 'project', transport: 'http', state: 'dropped', reason: 'connection-refused' }], withheld: [] })
    expect(app.text()).toContain('connection-refused')
    expect(app.text()).not.toContain('fleet.threads.mcp.needsSignIn')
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

  test('AC-6: ThreadTimeline passes its slug to ThreadMcpStatus', () => {
    const timelineFile = webFile('components', 'fleet', 'threads', 'ThreadTimeline.vue')
    const thread: ThreadDetailDto = {
      id: 't1', kind: 'REPO', repoId: 'r1', baseRef: 'main', feature: 'feature', title: 'Thread',
      createdById: 'u1', runnerId: 'r1', backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null,
      skills: [], maxCostUsd: '5', costUsd: '0', tokens: null, specPath: null, pendingQuestion: null,
      session: { jobId: 'j1', state: 'live', resumed: false, contextReset: false, reason: null, at: 'now', mcp: signInStatus },
      lastActivityAt: 'now', createdAt: 'now', activeJob: null, sendRefusal: null, writtenPaths: [],
      publishedSha: null, specPublished: false, lastWrite: null, handoff: { plan: null, run: null }, preApproval: null,
    }
    const app = mountSfc(timelineFile, {
      props: { thread, messages: [], isCreator: true, canAnswer: true, slug: 'proj' },
      globals: {
        useI18n: () => i18nStub(),
        useApprovalCountdown: () => ({ now: { value: new Date() } }),
        useProjectPermissionsFor: () => ({ permissions: ref(permissionSet(['project.update'])) }),
      },
      alias: { '~/composables/useApprovalCountdown': { useApprovalCountdown: () => ({ now: { value: new Date() } }) } },
    })
    expect(app.one('[data-testid="mcp-sign-in-link"]')?.props.href).toBe('/proj/settings?tab=project')
  })
})
