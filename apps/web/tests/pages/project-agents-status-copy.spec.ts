import { describe, expect, jest, test } from '@jest/globals'
import { computed, nextTick, ref } from 'vue'
import { mountSfc, webFile, type Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'

// US-007: status chip remains translated while project roster controls are read-only.
const pagePath = webFile('pages', '[project]', 'agents.vue')

function mountAgents(status: string): Mounted {
  const items = ref([{ slug: 'bot', name: 'Bot', status, capabilities: [], openTicketCount: 0, openTicketRefs: [] }])
  const refresh = jest.fn(async () => undefined)
  return mountSfc(pagePath, {
    globals: {
      computed, ref, definePageMeta: () => undefined,
      useRoute: () => ({ params: { project: 'web' } }), useI18n: () => enI18n(),
      useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
      useGlobalPermissions: () => ({ permissions: ref({ has: () => true }) }),
      useProjectAgents: () => ({ pending: ref(false), error: ref(null), items, refresh }),
    },
    alias: {
      '~/composables/useApi': { extractApiError: String },
      '~/composables/useProjectAgents': { useProjectAgents: () => ({ pending: ref(false), error: ref(null), items, refresh }) },
    },
    components: { ...uiStubs, PageHeader: { template: '<header />' } },
  })
}

describe('project agents status copy (R3-55)', () => {
  test('the status chip shows the translated word, not the API enum', async () => {
    const mounted = mountAgents('ACTIVE')
    await nextTick()
    const text = mounted.text()
    expect(text).toContain('Active')
    expect(text).not.toContain('ACTIVE')
    mounted.unmount()
  })


})
