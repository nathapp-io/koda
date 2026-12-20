import { describe, expect, jest, test } from '@jest/globals'
import { effectScope, nextTick } from 'vue'
import { useThreadPanelState } from '~/composables/useThreadPanelState'

describe('useThreadPanelState', () => {
  test('AC-1: restores collapsed state from the per-thread key', () => {
    const getItem = jest.fn(() => 'collapsed')
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem, setItem: jest.fn() } })
    const state = effectScope().run(() => useThreadPanelState('t1'))
    expect(state?.collapsed.value).toBe(true)
    expect(getItem).toHaveBeenCalledWith('koda.thread.panel.t1')
  })

  test('AC-3: storage read failure defaults to expanded', () => {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => { throw new Error('blocked') }, setItem: jest.fn() } })
    expect(effectScope().run(() => useThreadPanelState('t1'))?.collapsed.value).toBe(false)
  })

  test('AC-4: a collapsed change persists the value', async () => {
    const setItem = jest.fn()
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem } })
    const state = effectScope().run(() => useThreadPanelState('t1'))
    if (state === undefined) throw new Error('missing state')
    state.collapsed.value = true
    await nextTick()
    expect(setItem).toHaveBeenCalledWith('koda.thread.panel.t1', 'collapsed')
  })

  test('AC-16: storage write failure does not reject the watcher flush', async () => {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem: () => { throw new Error('blocked') } } })
    const state = effectScope().run(() => useThreadPanelState('t1'))
    if (state === undefined) throw new Error('missing state')
    state.collapsed.value = true
    await expect(nextTick()).resolves.toBeUndefined()
  })
})
