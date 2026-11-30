import { describe, expect, jest, test } from '@jest/globals'
import { computed, nextTick, ref } from 'vue'
import { mountSfc, webFile, type FakeNode, type Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'

// R3-55: status reads in words, and the status control lists only the transitions.
const pagePath = webFile('pages', '[project]', 'agents.vue')

function mountAgents(status: string): Mounted {
  const items = ref([{ slug: 'bot', name: 'Bot', status, capabilities: [], openTicketCount: 0, openTicketRefs: [] }])
  const refresh = jest.fn(async () => undefined)
  const changeStatus = jest.fn(async () => undefined)
  return mountSfc(pagePath, {
    globals: {
      computed, ref, definePageMeta: () => undefined,
      useRoute: () => ({ params: { project: 'web' } }), useI18n: () => enI18n(),
      useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
      useGlobalPermissions: () => ({ permissions: ref({ has: () => true }) }),
      useProjectAgents: () => ({ pending: ref(false), error: ref(null), items, refresh, changeStatus }),
    },
    alias: {
      '~/composables/useApi': { extractApiError: String },
      '~/composables/useProjectAgents': { useProjectAgents: () => ({ pending: ref(false), error: ref(null), items, refresh, changeStatus }) },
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

  test('the actions control offers only the other statuses, not the current one', async () => {
    const mounted = mountAgents('ACTIVE')
    await nextTick()
    const select = mounted.one('select') as FakeNode
    const values = mounted.find('option', select).map(option => option.props.value)
    expect(values).toEqual(['', 'PAUSED', 'OFFLINE'])
    expect(select.value).toBe('')
    mounted.unmount()
  })

  test('after a successful change the control is back on the placeholder, so choosing the same status again still fires', async () => {
    const mounted = mountAgents('ACTIVE')
    await nextTick()
    const select = mounted.one('select') as FakeNode
    const target = { value: 'PAUSED' } as unknown as HTMLSelectElement
    ;(select.props.onChange as (e: Event) => void)({ target } as unknown as Event)
    await new Promise(resolve => setImmediate(resolve))
    await nextTick()
    expect(target.value).toBe('')
    mounted.unmount()
  })
})
