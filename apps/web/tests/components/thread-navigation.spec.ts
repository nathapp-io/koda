import { describe, expect, test } from '@jest/globals'
import { nextTick, ref } from 'vue'
import type { useThreadPins } from '~/composables/useThreadPins'
import { loadSourceModule, mountSfc, webFile } from '../helpers/mount-sfc'
import { i18nStub, uiStubs } from '../helpers/fleet-harness'

const component = (name: string) => webFile('components', 'fleet', 'threads', name + '.vue')

describe('thread creation shortcuts', () => {
  function render(slug: string | undefined, keys: string[], enabled = ref(true)) {
    return mountSfc(component('ThreadNavCreate'), {
      props: { slug },
      components: uiStubs,
      globals: {
        useI18n: () => i18nStub(),
        useState: () => enabled,
        useGlobalPermissions: () => ({ permissions: ref(new Set(keys)) }),
        useProjectPermissions: (project: string) => ({ permissions: ref(new Set(project === 'demo' ? keys : [])) }),
      },
    })
  }

  test('a disabled instance hides the sidebar shortcut after a list read', async () => {
    const enabled = ref(true)
    const personal = render(undefined, ['thread.workspace.create'], enabled)
    const status = mountSfc(component('ThreadNavStatus'), { props: { enabled: false }, globals: { useState: () => enabled } })
    await nextTick()
    expect(personal.find('[data-stub="nuxt-link"]')).toHaveLength(0)
    status.setProps({ enabled: true })
    await nextTick()
    expect(personal.one('[data-stub="nuxt-link"]')?.props.to).toBe('/threads/new')
    status.unmount()
    personal.unmount()
  })

  test('workspace create and project create use distinct keys and destinations', () => {
    const personal = render(undefined, ['thread.workspace.create'])
    expect(personal.one('[data-stub="nuxt-link"]')?.props.to).toBe('/threads/new')
    const project = render('demo', ['thread.create'])
    expect(project.one('[data-stub="nuxt-link"]')?.props.to).toBe('/demo/threads/new')
    const deniedProject = render('demo', ['thread.workspace.create'])
    const deniedPersonal = render(undefined, ['thread.create'])
    expect(deniedProject.find('[data-stub="nuxt-link"]')).toHaveLength(0)
    expect(deniedPersonal.find('[data-stub="nuxt-link"]')).toHaveLength(0)
    for (const app of [personal, project, deniedProject, deniedPersonal]) app.unmount()
  })
})

describe('thread pins', () => {
  test('row toggles and sidebar share the same session and clear titles on account changes', async () => {
    const user = ref<{ id: string } | null>({ id: 'alice' })
    const state = ref<unknown>()
    const globals = {
      useI18n: () => i18nStub(),
      useAuth: () => ({ user }),
      useState: (_key: string, init: () => unknown) => {
        state.value ??= init()
        return state
      },
    }
    const pins = loadSourceModule(webFile('composables', 'useThreadPins.ts'), globals).useThreadPins as typeof useThreadPins
    const options = { globals: { ...globals, useThreadPins: pins }, components: uiStubs }
    const nav = mountSfc(component('ThreadPinnedNav'), options)
    const row = mountSfc(component('ThreadPinButton'), { ...options, props: { to: '/threads/t1', title: 'Private summary' } })
    const toggle = async () => {
      const click = row.one('button')?.props.onClick as () => void
      click()
      await nextTick()
    }
    await toggle()
    expect(nav.text()).toContain('Private summary')
    expect(nav.one('[data-stub="nuxt-link"]')?.props.to).toBe('/threads/t1')
    await toggle()
    expect(nav.text()).not.toContain('Private summary')
    await toggle()
    user.value = { id: 'bob' }
    await nextTick()
    expect(nav.text()).not.toContain('Private summary')
    user.value = { id: 'alice' }
    await nextTick()
    expect(nav.text()).not.toContain('Private summary')
    nav.unmount()
    row.unmount()
  })
})
