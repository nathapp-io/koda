import { describe, expect, jest, test } from '@jest/globals'
import { nextTick, reactive, ref } from 'vue'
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
  function fixture() {
    const user = ref({ id: 'alice' })
    const route = reactive({ fullPath: '/demo/threads' })
    const state = ref<unknown>()
    const get = jest.fn<() => Promise<unknown>>()
    let onAccessChange!: () => Promise<void>
    const globals = {
      useI18n: () => i18nStub(),
      useAuth: () => ({ user }),
      useApi: () => ({ $api: { get } }),
      useRoute: () => route,
      useState: (_key: string, init: () => unknown) => {
        state.value ??= init()
        return state
      },
    }
    const pins = loadSourceModule(webFile('composables', 'useThreadPins.ts'), globals).useThreadPins as typeof useThreadPins
    const alias = { '~/composables/useUserEvents': { useUserEvents: (fn: () => Promise<void>) => { onAccessChange = fn } } }
    const options = { globals: { ...globals, useThreadPins: pins }, components: { ...uiStubs, FleetThreadsThreadPinButton: { template: '<i />' } }, alias }
    const nav = mountSfc(component('ThreadPinnedNav'), options)
    return { user, route, get, nav, options, saved: pins(), refresh: () => onAccessChange() }
  }

  const granted = { projectSlug: 'demo', keys: ['project.read', 'thread.read'] }
  const projectPin = { to: '/demo/threads/t1', title: 'Protected summary' }
  const settle = () => new Promise(resolve => setImmediate(resolve))

  test('navigation hides project titles immediately and revoked access removes the shortcuts', async () => {
    const { nav, saved, route, get } = fixture()
    saved.toggle({ to: '/threads/private', title: 'Personal' })
    get.mockResolvedValueOnce(granted)
    saved.toggle(projectPin)
    expect(nav.text()).not.toContain(projectPin.title)
    await settle()
    expect(get).toHaveBeenCalledWith('/me/permissions', { query: { project: 'demo' } })
    expect(nav.text()).toContain(projectPin.title)
    get.mockResolvedValueOnce({ ...granted, keys: ['project.read'] })
    route.fullPath = '/threads'
    await nextTick()
    expect(nav.text()).not.toContain(projectPin.title)
    await settle()
    expect(saved.pins.value.map(pin => pin.title)).toEqual(['Personal'])
    expect(nav.text()).toContain('Personal')
    nav.unmount()
  })

  test('focus checks one grant for multiple pins in a project and drops all on deletion', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const browser = new EventTarget()
    Object.defineProperty(globalThis, 'window', { value: browser, configurable: true })
    try {
      const { nav, get, saved } = fixture()
      get.mockResolvedValue(granted)
      saved.toggle(projectPin)
      saved.toggle({ ...projectPin, to: '/demo/threads/t2' })
      await settle()
      expect(nav.find('[data-stub="nuxt-link"]')).toHaveLength(2)
      get.mockClear().mockRejectedValueOnce({ status: 404 })
      browser.dispatchEvent(new Event('focus'))
      await settle()
      expect(get).toHaveBeenCalledTimes(1)
      expect(saved.pins.value).toHaveLength(0)
      nav.unmount()
    }
    finally {
      if (original) Object.defineProperty(globalThis, 'window', original)
      else Reflect.deleteProperty(globalThis, 'window')
    }
  })

  test('transient failure hides titles, refresh recovers, and a slow success cannot undo a newer denial', async () => {
    const { get, nav, saved, refresh } = fixture()
    get.mockRejectedValueOnce(new Error('offline'))
    saved.toggle(projectPin)
    await settle()
    expect(nav.text()).not.toContain(projectPin.title)
    get.mockResolvedValueOnce(granted)
    await refresh()
    await nextTick()
    expect(nav.text()).toContain(projectPin.title)
    let finish!: (result: unknown) => void
    get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = refresh()
    get.mockRejectedValueOnce({ status: 403 })
    await refresh()
    finish(granted)
    await pending
    await nextTick()
    expect(nav.text()).not.toContain(projectPin.title)
    expect(saved.pins.value).toHaveLength(0)
    nav.unmount()
  })

  test('row toggles and sidebar share the same session and clear titles on account changes', async () => {
    const { nav, user, options } = fixture()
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
