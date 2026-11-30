import { describe, expect, test, jest } from '@jest/globals'
import { nextTick, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'

/** R3-17: Escape closes the picker, the search takes focus, "Assign to me", and the caller is listed first. */
const pickerFile = webFile('components', 'AssigneePicker.vue')
const roster = {
  items: [
    { type: 'user', id: 'u-ann', name: 'Ann', secondary: 'ann@koda.test' },
    { type: 'user', id: 'u-me', name: 'Zed', secondary: 'zed@koda.test' },
    { type: 'agent', id: 'a-1', name: 'Bot', secondary: 'agent' },
  ],
}
const flush = async () => { for (let i = 0; i < 4; i += 1) { await Promise.resolve(); await nextTick() } }

function mount(me: { id: string } | null = { id: 'u-me' }) {
  const get = jest.fn(async () => roster)
  const app = mountSfc(pickerFile, {
    props: { projectSlug: 'web' },
    components: uiStubs,
    globals: {
      useApi: () => ({ $api: { get } }), useI18n: () => enI18n(),
      useAppToast: () => ({ success: jest.fn(), error: jest.fn() }),
      useAuth: () => ({ user: ref(me) }),
    },
  })
  return app
}

describe('AssigneePicker (R3-17)', () => {
  test('Escape emits cancel and stops there, so page and drawer Escape handlers do not also fire', async () => {
    const app = mount()
    await flush()
    const stopPropagation = jest.fn()
    ;(app.one('[data-testid="assignee-picker"]')?.props.onKeydown as (event: unknown) => void)({ key: 'Escape', stopPropagation })
    expect(app.emitted('cancel')).toHaveLength(1)
    expect(stopPropagation).toHaveBeenCalled()
    app.unmount()
  })

  test('the signed-in user is listed first among people', async () => {
    const app = mount()
    await flush()
    const people = app.find('button').map((node) => node.props['data-testid']).filter((id) => String(id).startsWith('assignee-option-u-'))
    expect(people).toEqual(['assignee-option-u-me', 'assignee-option-u-ann'])
    app.unmount()
  })

  test('"Assign to me" selects the signed-in user', async () => {
    const app = mount()
    await flush()
    const button = app.one('[data-testid="assignee-assign-me"]')
    expect(button).toBeDefined()
    ;(button?.props.onClick as () => void)()
    expect(app.emitted('select')).toEqual([[{ type: 'user', id: 'u-me' }]])
    app.unmount()
  })

  test('"Assign to me" is absent when the signed-in user is not in the roster', async () => {
    const app = mount({ id: 'u-outsider' })
    await flush()
    expect(app.one('[data-testid="assignee-assign-me"]')).toBeUndefined()
    app.unmount()
  })
})

test('R3-17 review: "Assign to me" stays while searching for someone else', async () => {
  let call = 0
  const get = jest.fn(async () => (++call === 1 ? roster : { items: [roster.items[0]] }))
  jest.useFakeTimers()
  const app = mountSfc(pickerFile, {
    props: { projectSlug: 'web' },
    components: uiStubs,
    globals: { useApi: () => ({ $api: { get } }), useI18n: () => enI18n(), useAppToast: () => ({ success: jest.fn(), error: jest.fn() }), useAuth: () => ({ user: ref({ id: 'u-me' }) }) },
  })
  await flush()
  ;(app.one('[data-testid="assignee-search"]')?.props['onUpdate:modelValue'] as (value: string) => void)('ann')
  jest.advanceTimersByTime(200)
  await flush()
  expect(get).toHaveBeenCalledTimes(2)
  expect(app.one('[data-testid="assignee-assign-me"]')).toBeDefined()
  app.unmount()
  jest.useRealTimers()
})
