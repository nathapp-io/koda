import { describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'

const wrap = (tag: string) => ({ setup: (_props: unknown, { slots, attrs }: { slots: Record<string, (() => unknown) | undefined>; attrs: Record<string, unknown> }) => () => Vue.h(tag, attrs, slots.default?.() as never) })
function mountDialog() {
  return mountSfc(webFile('components', 'fleet', 'RepoImportDialog.vue'), {
    props: { open: true, record: null, repoLabel: 'acme/app' },
    globals: { useI18n: () => ({ t: (key: string) => key }) },
    components: {
      Dialog: wrap('dialog'), DialogContent: wrap('section'), DialogHeader: wrap('header'), DialogTitle: wrap('h2'),
      FormField: { setup: (_p: unknown, { slots }: { slots: Record<string, (() => unknown) | undefined> }) => () => slots.default?.() as never },
      FormItem: wrap('div'), FormLabel: wrap('label'), FormMessage: wrap('p'),
      Input: { setup: (_p: unknown, { attrs }: { attrs: Record<string, unknown> }) => () => Vue.h('input', attrs) },
      Button: wrap('button'),
    },
  })
}
async function flush() { await Vue.nextTick(); await Promise.resolve(); await Vue.nextTick(); await Promise.resolve(); await Vue.nextTick() }

describe('RepoImportDialog', () => {
  test('AC-8: converts minutes and trims comma-separated authors on valid save', async () => {
    const dialog = mountDialog()
    await flush()
    const inputs = dialog.find('input')
    ;(inputs[0]?.props['onUpdate:modelValue'] as (value: unknown) => void)(15)
    ;(inputs[1]?.props['onUpdate:modelValue'] as (value: unknown) => void)('alice, bob')
    await flush()
    const form = dialog.one('form')
    await (form?.props.onSubmit as (event: { preventDefault(): void }) => void)({ preventDefault() {} })
    await flush()
    expect(dialog.emitted('submit')).toEqual([[{ pollingIntervalMs: 900000, allowedAuthors: ['alice', 'bob'] }]])
    dialog.unmount()
  })
  test('rejects an author longer than 100 characters with a field error and no submit', async () => {
    const dialog = mountDialog()
    await flush()
    ;(dialog.find('input')[1]?.props['onUpdate:modelValue'] as (value: unknown) => void)('a'.repeat(101))
    await flush()
    const form = dialog.one('form')
    await (form?.props.onSubmit as (event: { preventDefault(): void }) => void)({ preventDefault() {} })
    await flush()
    expect(dialog.text()).toContain('vcs.repoImport.authorTooLong')
    expect(dialog.emitted('submit')).toEqual([])
    dialog.unmount()
  })
  test('rejects more than 100 non-empty authors with a field error and no submit', async () => {
    const dialog = mountDialog()
    await flush()
    const authors = Array.from({ length: 101 }, (_, index) => `author${index}`).join(', ')
    ;(dialog.find('input')[1]?.props['onUpdate:modelValue'] as (value: unknown) => void)(authors)
    await flush()
    const form = dialog.one('form')
    await (form?.props.onSubmit as (event: { preventDefault(): void }) => void)({ preventDefault() {} })
    await flush()
    expect(dialog.text()).toContain('vcs.repoImport.tooManyAuthors')
    expect(dialog.emitted('submit')).toEqual([])
    dialog.unmount()
  })
  test('AC-9, AC-10: rejects zero minutes with a validation message and no submit', async () => {
    const dialog = mountDialog()
    await flush()
    ;(dialog.find('input')[0]?.props['onUpdate:modelValue'] as (value: unknown) => void)(0)
    await flush()
    const form = dialog.one('form')
    await (form?.props.onSubmit as (event: { preventDefault(): void }) => void)({ preventDefault() {} })
    await flush()
    expect(dialog.text()).toContain('vcs.repoImport.intervalMin')
    expect(dialog.emitted('submit')).toEqual([])
    dialog.unmount()
  })
})
