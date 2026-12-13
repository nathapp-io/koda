import { describe, expect, test } from '@jest/globals'
import { ref } from 'vue'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { ApprovalRequestCounts } from '~/lib/approval-requests'

const counts = {
  total: 5, unscoped: 1,
  projects: [{ projectId: 'one', slug: 'demo', pending: 3 }, { projectId: 'two', slug: 'other', pending: 1 }],
}

function mountHeader(global: boolean, snapshot: ApprovalRequestCounts | null, slug?: string) {
  return mountSfc(webFile('components', 'InboxHeader.vue'), {
    props: { section: slug ? 'approvals' : 'notifications', slug },
    components: uiStubs,
    globals: {
      useI18n: enI18n,
      useGlobalPermissions: () => ({ permissions: ref({ mayDecide: () => global }) }),
    },
    alias: {
      '~/composables/useNotifications': { useNotifications: () => ({ unreadCount: ref(7) }) },
      '~/composables/useInboxCounts': { useInboxCounts: () => ref(snapshot) },
    },
  })
}

describe('shared inbox navigation', () => {
  test('global navigation shows independent counts and no combined total', () => {
    const app = mountHeader(true, counts)
    expect(app.one('[data-testid="inbox-approvals"]')?.props).toMatchObject({ to: '/approvals', 'aria-label': 'Approvals, 5 pending' })
    expect(app.one('[data-testid="inbox-notifications"]')?.props['aria-label']).toBe('Notifications, 7 unread')
    app.unmount()
  })

  test('project-only access follows visible pending work and never creates a global link', () => {
    const app = mountHeader(false, counts)
    expect(app.one('[data-testid="inbox-approvals"]')?.props).toMatchObject({ to: '/demo/approvals', 'aria-label': 'Approvals, 3 pending' })
    app.unmount()
    const denied = mountHeader(false, null)
    expect(denied.one('[data-testid="inbox-approvals"]')).toBeUndefined()
    denied.unmount()
  })

  test('project pages show their own pending count including zero', () => {
    const app = mountHeader(true, counts, 'quiet')
    expect(app.one('[data-testid="inbox-approvals"]')?.props).toMatchObject({ to: '/quiet/approvals', 'aria-label': 'Approvals, 0 pending' })
    app.unmount()
  })
})
