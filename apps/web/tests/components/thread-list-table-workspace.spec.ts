import { describe, expect, test } from '@jest/globals'
import { ref, computed, watch } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { uiStubs, i18nStub } from '../helpers/fleet-harness'
import type { ThreadDto } from '~/lib/thread-types'

// Personal history and aggregate history share this list. A hosting project never determines the audience.
const threadListTableFile = webFile('components', 'fleet', 'threads', 'ThreadListTable.vue')

/** A WORKSPACE thread: no repository, no feature, a home project instead (1d-1). */
const workspaceItem = (overrides: Record<string, unknown> = {}): ThreadDto => ({
  id: 'th1',
  kind: 'WORKSPACE',
  repoId: null,
  baseRef: null,
  feature: null,
  homeProject: { slug: 'web', name: 'Sandbox' },
  title: 'Plan the rollout',
  createdById: 'u1',
  runnerId: null,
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
  writtenPaths: [],
  publishedSha: null,
  specPublished: false,
  lastWrite: null,
  ...overrides,
})

/** The personal list's props: no slug, a `basePath` of `/threads`. */
function mountPersonalTable(threads: ThreadDto[], over: { basePath?: string } = {}) {
  return mountSfc(threadListTableFile, {
    props: {
      threads,
      status: 'ACTIVE',
      nameOf: () => 'Dana',
      ...(over.basePath === undefined ? { basePath: '/threads' } : { basePath: over.basePath }),
    },
    components: uiStubs,
    globals: { ref, computed, watch, useI18n: () => i18nStub() },
  })
}

/** The first node whose `to` or `href` is the given path. */
function linkTo(app: { root: FakeNode }, to: string): FakeNode | undefined {
  const found: FakeNode[] = []
  const walk = (node: FakeNode): void => {
    if (node.props.to === to || node.props.href === to) found.push(node)
    node.children.forEach(walk)
  }
  walk(app.root)
  return found[0]
}

const scope = (app: Mounted): FakeNode | undefined => app.find('[data-testid="thread-list-scope"]')[0]

describe('US-005 AC-2/AC-3: ThreadListTable for the personal thread list', () => {
  test('AC-2: with basePath /threads and no slug a row links to /threads/th1', () => {
    const app = mountPersonalTable([workspaceItem()])

    const link = linkTo(app, '/threads/th1')
    expect(link).toBeDefined()
    expect(app.textOf(link as FakeNode)).toBe('Plan the rollout')
  })

  test('AC-3: a WORKSPACE row labels its private audience and puts hosting under details', () => {
    const app = mountPersonalTable([workspaceItem({ homeProject: { slug: 'web', name: 'Sandbox' } })])

    const cell = scope(app)
    expect(cell).toBeDefined()
    expect(app.textOf(cell as FakeNode)).toBe('fleet.threads.history.personal')
    expect(app.textOf(app.find('details')[0])).toContain('fleet.threads.history.host')
    expect(app.text()).not.toContain('feat/')
  })

  test('AC-3 (edge): a WORKSPACE row without a home project keeps its personal label', () => {
    const app = mountPersonalTable([workspaceItem({ homeProject: undefined })])

    const cell = scope(app)
    expect(cell).toBeDefined()
    expect(app.textOf(cell as FakeNode)).toBe('fleet.threads.history.personal')
  })

  test('AC-2 (boundary): a project table with slug still links through /<slug>/threads', () => {
    const app = mountSfc(threadListTableFile, {
      props: { threads: [workspaceItem({ kind: 'PROJECT' })], status: 'ACTIVE', nameOf: () => 'Dana', slug: 'web' },
      components: uiStubs,
      globals: { ref, computed, watch, useI18n: () => i18nStub() },
    })

    expect(linkTo(app, '/web/threads/th1')).toBeDefined()
    expect(linkTo(app, '/threads/th1')).toBeUndefined()
  })

  test('a unified history routes personal and project rows to their own audiences', () => {
    const app = mountPersonalTable([
      workspaceItem({ projectSlug: 'never-use-the-host' }),
      workspaceItem({ id: 'th2', kind: 'PROJECT', projectSlug: 'store', projectName: 'Store ERP' }),
      workspaceItem({ id: 'th3', kind: 'REPO', projectSlug: 'web', feature: 'login' }),
    ])
    expect(linkTo(app, '/threads/th1')).toBeDefined()
    expect(linkTo(app, '/store/threads/th2')).toBeDefined()
    expect(linkTo(app, '/web/threads/th3')).toBeDefined()
    expect(app.text()).toContain('Store ERP · fleet.threads.kind.project')
    expect(app.text()).toContain('web · feat/login')
    app.unmount()
  })

  test('M3: with neither slug nor basePath a row links to /threads/th1, never //threads/th1', () => {
    const app = mountSfc(threadListTableFile, {
      props: { threads: [workspaceItem()], status: 'ACTIVE', nameOf: () => 'Dana' },
      components: uiStubs,
      globals: { ref, computed, watch, useI18n: () => i18nStub() },
    })

    expect(linkTo(app, '/threads/th1')).toBeDefined()
    const links: FakeNode[] = []
    const walk = (node: FakeNode): void => {
      if (typeof node.props.to === 'string') links.push(node)
      node.children.forEach(walk)
    }
    walk(app.root)
    expect(links.map(link => link.props.to)).not.toContain('//threads/th1')
  })
})
