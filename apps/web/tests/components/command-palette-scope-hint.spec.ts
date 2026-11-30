import { describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, nextTick, ref, watch } from 'vue'
import { mountSfc, webFile, type FakeNode } from '../helpers/mount-sfc'
import { uiStubs, enI18n } from '../helpers/fleet-harness'
import { globalPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'

// R3-7: ticket search runs only with a project open, so the hint must not promise it outside one.
const slotStub = (tag: string) => ({
  name: `Slot${tag}`,
  setup(_props: unknown, { slots }: { slots: Record<string, (() => unknown) | undefined> }) {
    return () => Vue.h('x-stub-stub', { 'data-stub': tag }, slots.default?.() as never)
  },
})
const dialogStub = {
  name: 'StubDialog',
  props: ['open'],
  setup(props: { open?: boolean }, { slots }: { slots: Record<string, (() => unknown) | undefined> }) {
    return () => Vue.h('x-stub-stub', {}, props.open ? (slots.default?.() as never) : undefined)
  },
}

function mountPalette(projectSlug: string | undefined) {
  const app = mountSfc(webFile('components', 'CommandPalette.vue'), {
    props: { open: true, projectSlug },
    components: {
      ...uiStubs,
      Dialog: dialogStub,
      DialogContent: slotStub('dialog-content'),
      DialogTitle: slotStub('dialog-title'),
      DialogDescription: slotStub('dialog-description'),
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
  return app
}

describe('CommandPalette scope hint', () => {
  test('outside a project the description and placeholder do not promise ticket search', async () => {
    const app = mountPalette(undefined)
    await nextTick()
    const description = app.textOf(app.one('[data-stub="dialog-description"]') as FakeNode)
    expect(description).toBe('Search pages and projects, then press Enter to open.')
    expect(app.find('input').some(input => String(input.props.placeholder).includes('ticket'))).toBe(false)
    app.unmount()
  })

  test('with a project open the hint includes tickets', async () => {
    const app = mountPalette('web')
    await nextTick()
    const description = app.textOf(app.one('[data-stub="dialog-description"]') as FakeNode)
    expect(description).toBe('Search pages, projects and tickets, then press Enter to open.')
    expect(app.find('input').some(input => String(input.props.placeholder).includes('ticket'))).toBe(true)
    app.unmount()
  })
})
