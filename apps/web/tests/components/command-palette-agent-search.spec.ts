import { afterAll, beforeAll, describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, nextTick, ref, watch } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { uiStubs, enI18n } from '../helpers/fleet-harness'
import { globalPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'

const realInput = globalThis.HTMLInputElement
beforeAll(() => { globalThis.HTMLInputElement = class HTMLInputElement {} as typeof HTMLInputElement })
afterAll(() => {
  if (realInput === undefined) delete (globalThis as { HTMLInputElement?: typeof HTMLInputElement }).HTMLInputElement
  else globalThis.HTMLInputElement = realInput
})

const dialogStub = {
  name: 'StubDialog',
  props: ['open'],
  setup(props: { open?: boolean }, { slots }: { slots: Record<string, (() => unknown) | undefined> }) {
    return () => props.open ? Vue.h('x-stub-stub', {}, slots.default?.() as never) : Vue.h('x-stub-stub', {})
  },
}
const slotStub = (tag: string) => ({
  name: `Slot${tag}`,
  setup(_props: unknown, { slots }: { slots: Record<string, (() => unknown) | undefined> }) {
    return () => Vue.h('x-stub-stub', { 'data-stub': tag }, slots.default?.() as never)
  },
})
const hiddenStub = (tag: string) => ({ name: `Hidden${tag}`, setup: () => () => Vue.h('x-stub-stub', { 'data-stub': tag }) })

function mountPalette(projectSlug: string | undefined): Mounted {
  return mountSfc(webFile('components', 'CommandPalette.vue'), {
    props: { open: false, projectSlug },
    components: {
      ...uiStubs,
      Dialog: dialogStub,
      DialogContent: slotStub('dialog-content'),
      DialogTitle: hiddenStub('dialog-title'),
      DialogDescription: hiddenStub('dialog-description'),
    },
    alias: { '~/composables/useApi': apiModule },
    globals: {
      ref, computed, watch, nextTick,
      useI18n: () => enI18n(),
      useAppToast: () => ({ error: () => undefined }),
      useApi: () => ({ $api: { get: async () => [] } }),
      useColorMode: () => ({ value: 'light', preference: 'light' }),
      navigateTo: () => undefined,
      useAuth: () => ({ user: ref({ email: 'a@k.t', role: 'MEMBER' }) }),
      useGlobalPermissions: () => globalPermissionsStub(),
    },
  })
}

function option(app: Mounted, id: string): FakeNode | undefined {
  return app.find('[role="option"]').find((node) => node.props.id === `palette-${id}`)
}

async function flush() {
  await Promise.resolve()
  await nextTick()
}

async function type(app: Mounted, value: string) {
  const input = app.one('[role="combobox"]')
  if (!input) throw new Error('palette search input was not rendered')
  ;(input.props.onInput as (event: unknown) => void)({ target: { value } })
  await flush()
}

describe('CommandPalette search after the agent-accounts rename', () => {
  test('typing "agents" still finds both Agent accounts destinations', async () => {
    const app = mountPalette('acme')
    app.setProps({ open: true })
    await flush()
    await type(app, 'agents')

    // The global registry entry and the project roster entry, labelled and hinted as before.
    expect(app.textOf(option(app, 'agents') ?? app.root)).toBe('Agent accounts')
    const roster = option(app, 'project-agents') ?? app.root
    expect(app.textOf(roster)).toContain('Agent accounts')
    expect(app.textOf(roster)).toContain('acme')
    app.unmount()
  })

  test('the project roster entry is the one the e2e journey clicks, by label and slug hint', async () => {
    const app = mountPalette('acme')
    app.setProps({ open: true })
    await flush()
    await type(app, 'agents')

    const roster = option(app, 'project-agents')
    expect(roster).toBeDefined()
    // Label then slug hint: the accessible name the e2e journey selects by.
    expect(app.textOf(roster ?? app.root)).toMatch(/^Agent accounts\s*acme$/)
    app.unmount()
  })

  test('a query with no match still reports the empty state', async () => {
    // No project slug, so no ticket search is in flight over the empty list.
    const app = mountPalette(undefined)
    app.setProps({ open: true })
    await flush()
    await type(app, 'zzz-nothing')

    expect(app.find('[role="option"]')).toHaveLength(0)
    expect(app.text()).toContain('No matches')
    app.unmount()
  })
})
