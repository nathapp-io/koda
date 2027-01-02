import { describe, expect, jest, test, beforeAll } from '@jest/globals'
import * as Vue from 'vue'
import { computed, defineComponent, ref, watch } from 'vue'
import { useField } from 'vee-validate'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'
import type { ConfirmOptions } from '../../composables/useConfirm'
import type { ReminderDto, ReminderPage } from '~/lib/reminder-types'

/**
 * US-011 — the reminders page: the rows (text, date and time in the reminder's own time zone, the
 * repeat, the project), the due marker and its Done, the open/done listing, the form (the browser's
 * zone and 09:00 for a new one, validated before anything is posted), Edit, the confirmation before a
 * delete, and the toast and kept values of a write the API refused.
 */
const remindersPage = webFile('pages', 'reminders.vue')

/**
 * `FormField` hands its slot the vee-validate binding. The default stub is inert, so a spec that
 * submits a real form swaps in this one, whose `handleChange` is what the control's
 * `update:modelValue` reaches.
 */
const formFieldStub = defineComponent({
  props: { name: { type: String, required: true } },
  setup(props, { slots }) {
    const field = useField(props.name)
    return () => slots.default?.({ componentField: {
      name: props.name, modelValue: field.value.value,
      'onUpdate:modelValue': field.handleChange, onBlur: field.handleBlur,
    } }) as never
  },
})

// The real `FleetNativeSelect` is imported by the form itself, so its global stub is dropped here.
const { FleetNativeSelect: _selectStub, FormField: _formFieldStub, ...stubs } = uiStubs

/** A monthly reminder whose next occurrence is 09:00 on 30 Jan 2027 in Kuala Lumpur (01:00 UTC). */
const reminderRow = (over: Partial<ReminderDto> = {}): ReminderDto => ({
  id: 'r1',
  text: 'Refresh the runner snapshot',
  date: '2027-01-30',
  time: '09:00',
  timezone: 'Asia/Kuala_Lumpur',
  repeat: 'monthly',
  project: { id: 'p1', slug: 'shop' },
  nextAt: '2027-01-30T01:00:00.000Z',
  dueAt: null,
  doneAt: null,
  ...over,
})

const listing = (records: readonly ReminderDto[]): ReminderPage => ({
  records: [...records], total: records.length, size: 20, current: 1, hasNext: false, hasPrev: false,
})

const PROJECTS = [{ id: 'p1', slug: 'shop' }, { id: 'p2', slug: 'blog' }]

interface Api {
  get: jest.Mock<(path: string, opts?: { query?: Record<string, string> }) => Promise<unknown>>
  post: jest.Mock<(path: string, body: Record<string, unknown>) => Promise<unknown>>
  patch: jest.Mock<(path: string, body: Record<string, unknown>) => Promise<unknown>>
  delete: jest.Mock<(path: string) => Promise<unknown>>
}

/** The composable's poller gets this instead of the browser poller: every task by its interval. */
function fakePolling() {
  const tasks = new Map<number, Array<() => Promise<void>>>()
  const module = {
    useVisiblePolling: (task: () => Promise<void>, ms: number) => {
      const list = tasks.get(ms) ?? []
      list.push(task)
      tasks.set(ms, list)
      return { start: () => undefined, stop: () => undefined, runNow: () => task(), isActive: () => true }
    },
  }
  /** One tick of every poller registered for that interval, as the browser would run them. */
  const tick = async (ms: number): Promise<void> => {
    for (const task of tasks.get(ms) ?? []) await task()
  }
  return { module, tick, count: (ms: number): number => (tasks.get(ms) ?? []).length }
}

interface PageOptions {
  /** What `GET /me/reminders` answers; the query it was read with (`state`, `current`). */
  reminders?: (query?: Record<string, string>) => Promise<unknown> | unknown
  /** What `GET /projects` answers. */
  projects?: () => Promise<unknown> | unknown
  post?: (path: string, body: Record<string, unknown>) => Promise<unknown>
  patch?: (path: string, body: Record<string, unknown>) => Promise<unknown>
  delete_?: (path: string) => Promise<unknown>
  confirmAnswer?: boolean
}

function mountPage(o: PageOptions = {}) {
  const polling = fakePolling()
  const toasts = toastRecorder()
  const confirms: ConfirmOptions[] = []
  /** What the page did, in order — how a test proves a confirm came before its write. */
  const order: string[] = []
  const answer = o.confirmAnswer ?? true
  const api: Api = {
    get: jest.fn(async (path: string, opts?: { query?: Record<string, string> }) => {
      if (path === '/me/reminders') return await (o.reminders ?? (() => listing([])))(opts?.query)
      if (path === '/projects') return await (o.projects ?? (() => PROJECTS))()
      throw new Error(`unexpected ${path}`)
    }) as unknown as Api['get'],
    post: jest.fn(async (path: string, body: Record<string, unknown>) => {
      order.push('post')
      return await (o.post ?? (() => reminderRow({ id: 'r2' })))(path, body)
    }) as unknown as Api['post'],
    patch: jest.fn(async (path: string, body: Record<string, unknown>) => {
      order.push('patch')
      return await (o.patch ?? (() => reminderRow()))(path, body)
    }) as unknown as Api['patch'],
    delete: jest.fn(async (path: string) => {
      order.push('delete')
      return await (o.delete_ ?? (() => undefined))(path)
    }) as unknown as Api['delete'],
  }
  const app = mountSfc(remindersPage, {
    components: { ...stubs, FormField: formFieldStub },
    alias: { '~/composables/useApi': apiModule, '~/composables/useVisiblePolling': polling.module },
    globals: {
      ref, computed, watch, onMounted: Vue.onMounted, onBeforeUnmount: Vue.onBeforeUnmount,
      useI18n: () => ({ ...enI18n(), locale: ref('en') }),
      useApi: () => ({ $api: api }),
      useAppToast: () => toasts,
      useConfirm: () => ({
        confirm: async (options: ConfirmOptions): Promise<boolean> => {
          confirms.push(options)
          order.push('confirm')
          return answer
        },
        settle: () => undefined,
        current: { value: null },
      }),
      definePageMeta: () => undefined,
    },
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }
  const byId = (id: string) => app.find(`[data-testid="${id}"]`)
  const paths = (): string[] => api.get.mock.calls.map(([path]) => path)
  const listReads = (): number => paths().filter((path) => path === '/me/reminders').length
  /** The queries `GET /me/reminders` was read with, in order. */
  const stateQueries = (): Array<string | undefined> =>
    api.get.mock.calls.filter(([path]) => path === '/me/reminders').map(([, opts]) => opts?.query?.state)
  /** The page number `GET /me/reminders` was read with, in order. */
  const pageQueries = (): Array<string | undefined> =>
    api.get.mock.calls.filter(([path]) => path === '/me/reminders').map(([, opts]) => opts?.query?.current)
  const toastMessages = (): string[] => toasts.calls.map((call) => call.message)
  /** One control of a row, by the reminder it belongs to. */
  const rowControl = (testid: string, id = 'r1') =>
    byId(testid).find((node) => node.props['data-reminder'] === id)
  /** Any node of one row, by the reminder it belongs to. */
  const inRow = (testid: string, id = 'r1') => {
    const row = byId('reminder-row').find((node) => node.props['data-reminder'] === id)
    if (!row) throw new Error(`no reminder row ${id}`)
    return app.find(`[data-testid="${testid}"]`, row)
  }
  /** The options a native select renders, in order. */
  const optionsOf = (testid: string): Array<{ value: string; label: string }> => {
    const node = field(testid)
    if (!node) throw new Error(`no select ${testid}`)
    return node.options.map((option) => ({ value: String(option.props.value), label: app.textOf(option) }))
  }
  const field = (testid: string) => app.one(`[data-testid="${testid}"]`)
  /** The value a control shows: an input stub carries its modelValue, the real select its `value`. */
  const fieldValue = (testid: string): unknown => {
    const node = field(testid)
    return node?.props.modelValue ?? node?.props.value
  }
  /** Types into a control the way the control does: the input's update event, or the select's change. */
  const set = (testid: string, value: string): void => {
    const node = field(testid)
    if (!node) throw new Error(`no form control ${testid}`)
    const update = node.props['onUpdate:modelValue']
    if (typeof update === 'function') {
      (update as (next: string) => void)(value)
      return
    }
    const onChange = node.props.onChange
    if (typeof onChange === 'function') {
      (onChange as (event: { target: { value: string } }) => void)({ target: { value } })
      return
    }
    throw new Error(`${testid} cannot be changed: no update:modelValue and no change handler`)
  }
  const click = (testid: string): void => {
    const node = field(testid)
    if (!node) throw new Error(`no ${testid}`)
    ;(node.props.onClick as () => void)()
  }
  const clickRow = (testid: string, id = 'r1'): void => {
    const node = rowControl(testid, id)
    if (!node) throw new Error(`no ${testid} on ${id}`)
    ;(node.props.onClick as () => void)()
  }
  const submit = async (): Promise<void> => {
    const form = app.one('form')
    if (!form) throw new Error('no form')
    await (form.props.onSubmit as () => Promise<void>)()
  }
  /** One tick of the reminder poller, as the browser would run it. */
  const poll = async (): Promise<void> => {
    await polling.tick(60_000)
    await settle()
  }
  return {
    app, api, toasts, confirms, order, settle, byId, paths, listReads, stateQueries, pageQueries,
    toastMessages, rowControl, inRow, optionsOf, field, fieldValue, set, click, clickRow, submit, poll,
    pollerCount: polling.count,
  }
}

// The first mount pays the compile cost of the page, the form and their imports; the tests keep
// their own 5 s budget for the behaviour they assert.
beforeAll(async () => {
  const warm = mountPage()
  await warm.settle()
  warm.app.unmount()
}, 60_000)

describe('/reminders (US-011)', () => {
  test('AC-1: an open reminder shows its text, its date and time in its own time zone and its repeat', async () => {
    const p = mountPage({ reminders: () => listing([reminderRow()]) })
    await p.settle()

    expect(p.byId('reminder-row')).toHaveLength(1)
    expect(p.app.textOf(p.byId('reminder-text')[0])).toBe('Refresh the runner snapshot')
    // 09:00 in Kuala Lumpur — the instant is 01:00 UTC, so a browser-zone rendering would fail this.
    expect(p.app.textOf(p.byId('reminder-when')[0])).toMatch(/30 Jan 2027.*09:00 \(Asia\/Kuala_Lumpur\)/)
    expect(p.app.textOf(p.byId('reminder-repeat')[0])).toBe('Every month')
    expect(p.app.textOf(p.byId('reminder-project')[0])).toBe('shop')
    p.app.unmount()
  })

  test('AC-1: a due repeating reminder shows the occurrence that became due, not the one after it', async () => {
    // The ticker made it due on 30 Jan 2027 09:00 (Kuala Lumpur) and moved nextAt on to the following
    // month, so a rendering from nextAt would name a date the reminder is not due on yet.
    const p = mountPage({
      reminders: () => listing([reminderRow({
        dueAt: '2027-01-30T01:00:00.000Z',
        nextAt: '2027-02-28T01:00:00.000Z',
      })]),
    })
    await p.settle()

    expect(p.inRow('reminder-due')).toHaveLength(1)
    expect(p.app.textOf(p.byId('reminder-when')[0])).toMatch(/30 Jan 2027.*09:00 \(Asia\/Kuala_Lumpur\)/)
    expect(p.app.textOf(p.byId('reminder-when')[0])).not.toContain('Feb')
    expect(p.app.textOf(p.byId('reminder-repeat')[0])).toBe('Every month')
    p.app.unmount()
  })

  test('the state of a reminder: a due one is marked, a one-off with no occurrence left shows its own date', async () => {
    const p = mountPage({
      reminders: () => listing([
        reminderRow({ id: 'r1', dueAt: '2027-01-30T01:00:00.000Z' }),
        reminderRow({
          id: 'r2', text: 'One off', date: '2027-03-31', time: '09:00', repeat: 'none',
          nextAt: null, doneAt: '2027-03-31T01:00:00.000Z', project: null,
        }),
      ]),
    })
    await p.settle()

    expect(p.inRow('reminder-due', 'r1')).toHaveLength(1)
    expect(p.inRow('reminder-due', 'r2')).toHaveLength(0)
    expect(p.app.textOf(p.byId('reminder-when')[1])).toMatch(/31 Mar 2027.*09:00 \(Asia\/Kuala_Lumpur\)/)
    expect(p.app.textOf(p.byId('reminder-repeat')[1])).toBe('Does not repeat')
    expect(p.byId('reminder-project')).toHaveLength(1)
    p.app.unmount()
  })

  test('AC-2: a due reminder has Done, which posts to its acknowledge route and reads the list again', async () => {
    const p = mountPage({ reminders: () => listing([reminderRow({ dueAt: '2027-01-30T01:00:00.000Z' })]) })
    await p.settle()

    const done = p.rowControl('reminder-done')
    if (!done) throw new Error('no Done on the due reminder')
    expect(p.app.textOf(done)).toBe('Done')
    p.clickRow('reminder-done')
    await p.settle()

    expect(p.api.post.mock.calls).toEqual([['/me/reminders/r1/acknowledge', {}]])
    expect(p.listReads()).toBe(2)
    p.app.unmount()
  })

  test('AC-2: a refused acknowledge toasts the message and keeps the row', async () => {
    const p = mountPage({
      reminders: () => listing([reminderRow({ dueAt: '2027-01-30T01:00:00.000Z' })]),
      post: () => { throw new ApiError(40900, 'This reminder is not due, or a later occurrence became due.') },
    })
    await p.settle()
    p.clickRow('reminder-done')
    await p.settle()

    expect(p.toasts.errors).toEqual(['This reminder is not due, or a later occurrence became due.'])
    expect(p.byId('reminder-row')).toHaveLength(1)
    p.app.unmount()
  })

  test('AC-3: a reminder that is not due has no Done', async () => {
    const p = mountPage({ reminders: () => listing([reminderRow()]) })
    await p.settle()

    expect(p.byId('reminder-row')).toHaveLength(1)
    expect(p.byId('reminder-done')).toHaveLength(0)
    p.app.unmount()
  })

  test('AC-4: the form of a new reminder starts with the browser time zone and 09:00', async () => {
    // A zone unlike the one the runner happens to sit in: the form must ask Intl for it.
    const spy = jest.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ timeZone: 'America/New_York', locale: 'en-GB' } as Intl.ResolvedDateTimeFormatOptions)
    try {
      const p = mountPage()
      await p.settle()
      p.click('reminders-add')
      await p.settle()

      expect(p.fieldValue('reminder-form-timezone')).toBe('America/New_York')
      expect(p.fieldValue('reminder-form-time')).toBe('09:00')
      p.app.unmount()
    } finally {
      spy.mockRestore()
    }
  })

  test('AC-5: submitting the form posts text, date, time, timezone and repeat, then reads the list again', async () => {
    const p = mountPage()
    await p.settle()
    p.click('reminders-add')
    await p.settle()
    p.set('reminder-form-text', 'Review the budget')
    p.set('reminder-form-date', '2027-03-31')
    p.set('reminder-form-time', '09:00')
    p.set('reminder-form-timezone', 'Asia/Kuala_Lumpur')
    p.set('reminder-form-repeat', 'quarterly')
    await p.submit()
    await p.settle()

    expect(p.api.post.mock.calls).toEqual([
      ['/me/reminders', {
        text: 'Review the budget', date: '2027-03-31', time: '09:00',
        timezone: 'Asia/Kuala_Lumpur', repeat: 'quarterly',
      }],
    ])
    expect(p.byId('reminder-form')).toHaveLength(0)
    expect(p.listReads()).toBe(2)
    p.app.unmount()
  })

  test('AC-6: an empty text shows an error and posts nothing', async () => {
    const p = mountPage()
    await p.settle()
    p.click('reminders-add')
    await p.settle()
    p.set('reminder-form-text', '   ')
    p.set('reminder-form-date', '2027-03-31')
    await p.submit()
    await p.settle()

    expect(p.api.post).not.toHaveBeenCalled()
    expect(p.app.textOf(p.byId('reminder-form-text-error')[0])).toBe('Enter a reminder text.')
    expect(p.byId('reminder-form')).toHaveLength(1)
    p.app.unmount()
  })

  test('AC-6: a date the form has not been given yet, and a text over 500 characters, each show their own error', async () => {
    const p = mountPage()
    await p.settle()
    p.click('reminders-add')
    await p.settle()
    // A new reminder starts with no date: the API needs one, so the form asks before anything is sent.
    p.set('reminder-form-text', 'Review the budget')
    await p.submit()
    await p.settle()

    expect(p.api.post).not.toHaveBeenCalled()
    expect(p.app.textOf(p.byId('reminder-form-date-error')[0])).toBe('Enter a date as YYYY-MM-DD.')

    p.set('reminder-form-date', '2027-03-31')
    p.set('reminder-form-text', 'x'.repeat(501))
    await p.submit()
    await p.settle()

    expect(p.api.post).not.toHaveBeenCalled()
    expect(p.app.textOf(p.byId('reminder-form-text-error')[0])).toBe('The text may be at most 500 characters.')
    p.app.unmount()
  })

  test('AC-7: Delete sends DELETE only after the confirmation, and reads the list again', async () => {
    const p = mountPage({ reminders: () => listing([reminderRow()]) })
    await p.settle()
    p.clickRow('reminder-delete')
    await p.settle()

    expect(p.confirms).toHaveLength(1)
    expect(p.confirms[0]).toMatchObject({ confirmLabel: 'Delete', destructive: true })
    expect(p.confirms[0].title).toContain('Refresh the runner snapshot')
    expect(p.order).toEqual(['confirm', 'delete'])
    expect(p.api.delete.mock.calls).toEqual([['/me/reminders/r1']])
    expect(p.listReads()).toBe(2)
    p.app.unmount()
  })

  test('AC-7: when the confirmation is refused no DELETE is sent', async () => {
    const p = mountPage({ reminders: () => listing([reminderRow()]), confirmAnswer: false })
    await p.settle()
    p.clickRow('reminder-delete')
    await p.settle()

    expect(p.confirms).toHaveLength(1)
    expect(p.api.delete).not.toHaveBeenCalled()
    expect(p.listReads()).toBe(1)
    p.app.unmount()
  })

  test('AC-8: a write that fails toasts extractApiError and keeps the values of the form', async () => {
    const p = mountPage({
      post: () => { throw new ApiError(40900, 'You can keep at most 200 open reminders.') },
    })
    await p.settle()
    p.click('reminders-add')
    await p.settle()
    p.set('reminder-form-text', 'Review the budget')
    p.set('reminder-form-date', '2027-03-31')
    p.set('reminder-form-time', '10:30')
    p.set('reminder-form-timezone', 'Asia/Kuala_Lumpur')
    p.set('reminder-form-repeat', 'quarterly')
    await p.submit()
    await p.settle()

    expect(p.toasts.errors).toEqual(['You can keep at most 200 open reminders.'])
    expect(p.byId('reminder-form')).toHaveLength(1)
    expect(p.fieldValue('reminder-form-text')).toBe('Review the budget')
    expect(p.fieldValue('reminder-form-date')).toBe('2027-03-31')
    expect(p.fieldValue('reminder-form-time')).toBe('10:30')
    expect(p.fieldValue('reminder-form-repeat')).toBe('quarterly')
    p.app.unmount()
  })

  test('a save that answers after another form was opened leaves that form and its input alone', async () => {
    const held: Array<(value: unknown) => void> = []
    const p = mountPage({
      reminders: () => listing([reminderRow(), reminderRow({ id: 'r2', text: 'Second' })]),
      patch: () => new Promise<unknown>((resolve) => { held.push(resolve) }),
    })
    await p.settle()
    p.clickRow('reminder-edit', 'r1')
    await p.settle()
    await p.submit()
    await p.settle()
    p.clickRow('reminder-edit', 'r2')
    await p.settle()
    p.set('reminder-form-text', 'Typed meanwhile')

    held[0](reminderRow())
    await p.settle()

    expect(p.byId('reminder-form')).toHaveLength(1)
    expect(p.fieldValue('reminder-form-text')).toBe('Typed meanwhile')
    p.app.unmount()
  })

  test('AC-9: choosing done reads /me/reminders with state done', async () => {
    const p = mountPage({ reminders: () => listing([reminderRow()]) })
    await p.settle()
    expect(p.stateQueries()).toEqual(['open'])

    p.click('reminders-state-done')
    await p.settle()

    expect(p.stateQueries()).toEqual(['open', 'done'])
    p.app.unmount()
  })

  test('Edit opens the form on the stored values, and *No project* sends projectId null', async () => {
    const p = mountPage({ reminders: () => listing([reminderRow()]) })
    await p.settle()
    p.clickRow('reminder-edit')
    await p.settle()

    expect(p.byId('reminder-form')).toHaveLength(1)
    expect(p.fieldValue('reminder-form-text')).toBe('Refresh the runner snapshot')
    expect(p.fieldValue('reminder-form-date')).toBe('2027-01-30')
    expect(p.fieldValue('reminder-form-timezone')).toBe('Asia/Kuala_Lumpur')
    expect(p.fieldValue('reminder-form-repeat')).toBe('monthly')
    expect(p.fieldValue('reminder-form-project')).toBe('p1')

    p.set('reminder-form-project', '')
    await p.submit()
    await p.settle()

    expect(p.api.patch.mock.calls).toEqual([
      ['/me/reminders/r1', {
        text: 'Refresh the runner snapshot', date: '2027-01-30', time: '09:00',
        timezone: 'Asia/Kuala_Lumpur', repeat: 'monthly', projectId: null,
      }],
    ])
    expect(p.byId('reminder-form')).toHaveLength(0)
    expect(p.listReads()).toBe(2)
    p.app.unmount()
  })

  test('the form offers the projects the user can read, and a new reminder may have none', async () => {
    const p = mountPage()
    await p.settle()
    p.click('reminders-add')
    await p.settle()

    const project = p.field('reminder-form-project')
    expect(p.optionsOf('reminder-form-project')).toEqual([
      { value: '', label: 'No project' },
      { value: 'p1', label: 'shop' },
      { value: 'p2', label: 'blog' },
    ])
    expect(project?.props.value).toBe('')

    p.set('reminder-form-text', 'Review the budget')
    p.set('reminder-form-date', '2027-03-31')
    p.set('reminder-form-project', 'p2')
    await p.submit()
    await p.settle()

    expect(p.api.post.mock.calls[0][1]).toEqual({
      text: 'Review the budget', date: '2027-03-31', time: '09:00',
      timezone: expect.any(String), repeat: 'none', projectId: 'p2',
    })
    p.app.unmount()
  })

  test('the list is read again every 60 seconds while the tab is visible', async () => {
    const p = mountPage({ reminders: () => listing([reminderRow()]) })
    await p.settle()
    expect(p.listReads()).toBe(1)
    expect(p.pollerCount(60_000)).toBe(1)

    await p.poll()
    expect(p.listReads()).toBe(2)
    p.app.unmount()
  })

  test('a failed read keeps the last rows and says they are out of date', async () => {
    let fail = false
    const p = mountPage({
      reminders: () => {
        if (fail) throw new ApiError(50000, 'bad gateway')
        return listing([reminderRow()])
      },
    })
    await p.settle()
    expect(p.byId('reminder-row')).toHaveLength(1)
    expect(p.byId('reminders-stale')).toHaveLength(0)

    fail = true
    await p.poll()
    expect(p.byId('reminder-row')).toHaveLength(1)
    expect(p.app.textOf(p.byId('reminders-stale')[0])).toBe('Could not refresh. Showing the last data.')
    p.app.unmount()
  })

  /**
   * B5: the API answers 20 rows a page and a user may keep 200 open reminders, so the listing pages.
   * Without the page number and its navigation the 21st reminder could not be reached at all.
   */
  describe('paging (B5)', () => {
    const many = (count: number): ReminderDto[] =>
      Array.from({ length: count }, (_, index) => reminderRow({ id: `r${index + 1}`, text: `Reminder ${index + 1}` }))

    /** What the API answers for one page of that list: 20 rows a page, in the order given. */
    const paged = (all: readonly ReminderDto[], query?: Record<string, string>) => {
      const current = Number(query?.current ?? '1')
      return {
        records: all.slice((current - 1) * 20, current * 20),
        total: all.length,
        size: 20,
        current,
        hasNext: current * 20 < all.length,
        hasPrev: current > 1,
      }
    }

    test('the 21st reminder is on the second page, which Next reads', async () => {
      const p = mountPage({ reminders: (query) => paged(many(21), query) })
      await p.settle()

      expect(p.byId('reminder-row')).toHaveLength(20)
      expect(p.app.text()).not.toContain('Reminder 21')
      expect(p.app.textOf(p.byId('reminders-page')[0])).toBe('Page 1 of 2')
      expect(p.field('reminders-prev')?.props.disabled).toBe(true)
      expect(p.field('reminders-next')?.props.disabled).toBe(false)

      p.click('reminders-next')
      await p.settle()

      expect(p.pageQueries()).toEqual(['1', '2'])
      expect(p.byId('reminder-row')).toHaveLength(1)
      expect(p.app.textOf(p.byId('reminder-text')[0])).toBe('Reminder 21')
      expect(p.app.textOf(p.byId('reminders-page')[0])).toBe('Page 2 of 2')
      expect(p.field('reminders-next')?.props.disabled).toBe(true)

      p.click('reminders-prev')
      await p.settle()

      expect(p.pageQueries()).toEqual(['1', '2', '1'])
      expect(p.byId('reminder-row')).toHaveLength(20)
      p.app.unmount()
    })

    test('a single page of reminders has no navigation at all', async () => {
      const p = mountPage({ reminders: () => listing([reminderRow()]) })
      await p.settle()

      expect(p.byId('reminders-pagination')).toHaveLength(0)
      p.app.unmount()
    })

    test('switching to done goes back to the first page of that listing', async () => {
      const p = mountPage({
        reminders: (query) => query?.state === 'done'
          ? listing([reminderRow({ id: 'd1', text: 'Done one', doneAt: '2027-01-31T01:00:00.000Z' })])
          : paged(many(40), query),
      })
      await p.settle()
      p.click('reminders-next')
      await p.settle()
      expect(p.pageQueries()).toEqual(['1', '2'])

      p.click('reminders-state-done')
      await p.settle()

      expect(p.stateQueries()).toEqual(['open', 'open', 'done'])
      expect(p.pageQueries()).toEqual(['1', '2', '1'])
      expect(p.app.textOf(p.byId('reminder-text')[0])).toBe('Done one')
      p.app.unmount()
    })

    test('a page a delete emptied steps back to the last page that has rows', async () => {
      let deleted = false
      const p = mountPage({
        reminders: (query) => paged(many(deleted ? 20 : 21), query),
        delete_: () => { deleted = true },
      })
      await p.settle()
      p.click('reminders-next')
      await p.settle()
      expect(p.app.textOf(p.byId('reminder-text')[0])).toBe('Reminder 21')

      p.clickRow('reminder-delete', 'r21')
      await p.settle()

      // Page 2 was read again and came back empty, so the list steps back to page 1.
      expect(p.pageQueries()).toEqual(['1', '2', '2', '1'])
      expect(p.byId('reminder-row')).toHaveLength(20)
      expect(p.byId('reminders-pagination')).toHaveLength(0)
      p.app.unmount()
    })

    test('a poll that starts while Next waits for its answer reads the page that was asked for', async () => {
      const held: Array<() => void> = []
      let hold = false
      const p = mountPage({
        reminders: (query) => hold
          ? new Promise((resolve) => { held.push(() => resolve(paged(many(21), query))) })
          : paged(many(21), query),
      })
      await p.settle()
      hold = true
      p.click('reminders-next')
      await p.settle()
      const polled = p.poll()
      await p.settle()

      expect(p.pageQueries()).toEqual(['1', '2', '2'])
      for (const answer of held) answer()
      await polled
      await p.settle()
      expect(p.app.textOf(p.byId('reminders-page')[0])).toBe('Page 2 of 2')
      p.app.unmount()
    })

    test('a failed Previous keeps page 2 and its rows, and asks for page 1 again', async () => {
      let failPageOne = false
      const p = mountPage({
        reminders: (query) => {
          if (failPageOne && query?.current === '1') throw new ApiError(50000, 'bad gateway')
          return paged(many(21), query)
        },
      })
      await p.settle()
      p.click('reminders-next')
      await p.settle()
      expect(p.app.textOf(p.byId('reminders-page')[0])).toBe('Page 2 of 2')

      failPageOne = true
      p.click('reminders-prev')
      await p.settle()

      // The rows on screen are still page 2's, so the page number and the navigation stay with them
      // instead of going to page 1 without its rows and hiding the pagination.
      expect(p.pageQueries()).toEqual(['1', '2', '1'])
      expect(p.byId('reminders-stale')).toHaveLength(1)
      expect(p.app.textOf(p.byId('reminder-text')[0])).toBe('Reminder 21')
      expect(p.app.textOf(p.byId('reminders-page')[0])).toBe('Page 2 of 2')
      expect(p.byId('reminders-pagination')).toHaveLength(1)
      expect(p.field('reminders-prev')?.props.disabled).toBe(false)

      failPageOne = false
      p.click('reminders-prev')
      await p.settle()

      expect(p.pageQueries()).toEqual(['1', '2', '1', '1'])
      expect(p.app.textOf(p.byId('reminders-page')[0])).toBe('Page 1 of 2')
      expect(p.byId('reminder-row')).toHaveLength(20)
      p.app.unmount()
    })
  })

  /**
   * B6: the API answers `project: null` for a project the user can no longer read while keeping the
   * stored `projectId`, so the selector opens on *No project* for a reminder that still has one. An
   * edit that does not touch the selector must not send that empty selection back and clear it.
   */
  describe('an untouched project selector (B6)', () => {
    test('a text edit of a reminder whose project is hidden sends no projectId', async () => {
      const p = mountPage({ reminders: () => listing([reminderRow({ project: null })]) })
      await p.settle()
      p.clickRow('reminder-edit')
      await p.settle()

      expect(p.fieldValue('reminder-form-project')).toBe('')
      p.set('reminder-form-text', 'Refresh the snapshot again')
      await p.submit()
      await p.settle()

      expect(p.api.patch.mock.calls).toEqual([
        ['/me/reminders/r1', {
          text: 'Refresh the snapshot again', date: '2027-01-30', time: '09:00',
          timezone: 'Asia/Kuala_Lumpur', repeat: 'monthly',
        }],
      ])
      expect(p.api.patch.mock.calls[0][1]).not.toHaveProperty('projectId')
      p.app.unmount()
    })

    test('a text edit of a reminder whose project is visible also sends no projectId', async () => {
      const p = mountPage({ reminders: () => listing([reminderRow()]) })
      await p.settle()
      p.clickRow('reminder-edit')
      await p.settle()

      expect(p.fieldValue('reminder-form-project')).toBe('p1')
      p.set('reminder-form-text', 'Refresh the snapshot again')
      await p.submit()
      await p.settle()

      expect(p.api.patch.mock.calls[0][1]).not.toHaveProperty('projectId')
      p.app.unmount()
    })

    test('choosing another project sends its id', async () => {
      const p = mountPage({ reminders: () => listing([reminderRow({ project: null })]) })
      await p.settle()
      p.clickRow('reminder-edit')
      await p.settle()

      p.set('reminder-form-project', 'p2')
      await p.submit()
      await p.settle()

      expect(p.api.patch.mock.calls[0][1]).toMatchObject({ projectId: 'p2' })
      p.app.unmount()
    })

    test('choosing another project and then No project sends projectId null for a hidden one', async () => {
      // The selector opens on *No project* for a hidden project, so returning to that same value is
      // an explicit choice: comparing it with the opening value would silently keep the association.
      const p = mountPage({ reminders: () => listing([reminderRow({ project: null })]) })
      await p.settle()
      p.clickRow('reminder-edit')
      await p.settle()

      expect(p.fieldValue('reminder-form-project')).toBe('')
      p.set('reminder-form-project', 'p2')
      await p.settle()
      expect(p.fieldValue('reminder-form-project')).toBe('p2')
      p.set('reminder-form-project', '')
      await p.submit()
      await p.settle()

      expect(p.api.patch.mock.calls).toEqual([
        ['/me/reminders/r1', {
          text: 'Refresh the runner snapshot', date: '2027-01-30', time: '09:00',
          timezone: 'Asia/Kuala_Lumpur', repeat: 'monthly', projectId: null,
        }],
      ])
      expect(p.api.patch.mock.calls[0][1]).toHaveProperty('projectId', null)
      p.app.unmount()
    })

    test('a visible project chosen and then returned to No project sends projectId null', async () => {
      const p = mountPage({ reminders: () => listing([reminderRow()]) })
      await p.settle()
      p.clickRow('reminder-edit')
      await p.settle()

      p.set('reminder-form-project', 'p2')
      p.set('reminder-form-project', '')
      await p.submit()
      await p.settle()

      expect(p.api.patch.mock.calls[0][1]).toHaveProperty('projectId', null)
      p.app.unmount()
    })
  })
})
