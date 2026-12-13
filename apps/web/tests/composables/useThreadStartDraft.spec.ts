import { expect, test } from '@jest/globals'
import { effectScope, getCurrentInstance, nextTick, reactive, ref } from 'vue'
import { threadDraftsKey, useLoginDrafts, useThreadStartDraft } from '../../composables/useThreadStartDraft'
import { mountSetup } from '../helpers/mount-sfc'

test('restores attachments and retry identity per project and ticket, resets mode and isolates logins', async () => {
  const user = ref<string | undefined>('a')
  const scope = effectScope()
  const drafts = scope.run(() => useLoginDrafts(() => user.value))
  if (!drafts) throw new Error('Missing draft scope')
  const failure = { path: '/projects/web/threads/one', message: { text: 'hi', clientMessageId: 'nonce' }, error: 'offline' }
  const fields = reactive({ firstMessage: 'hi', mode: 'full', agent: 'native' as const })
  const mount = (project?: string, ticket?: string) => {
    let draft!: ReturnType<typeof useThreadStartDraft>
    const app = mountSetup(() => {
      getCurrentInstance()?.appContext.app.provide(threadDraftsKey, drafts)
      draft = useThreadStartDraft(project, ticket)
    })
    return { draft, unmount: app.unmount }
  }
  const form = mount('web', 'WEB-1')
  form.draft.picked.value = true
  form.draft.images.value = [{ id: 'id', name: 'screen.png', sizeBytes: 123 }]
  form.draft.track(fields, ref(failure), ref(false))
  form.unmount()
  for (const other of [mount(), mount('web'), mount('api', 'WEB-1')]) {
    expect(other.draft.initial).toBeUndefined()
    expect(other.draft.images.value).toEqual([])
    expect(other.draft.failed).toBeUndefined()
    other.unmount()
  }
  const retry = mount('web', 'WEB-1')
  expect(retry.draft.failed).toEqual(failure)
  expect(retry.draft.initial).not.toHaveProperty('mode')
  expect(retry.draft.images.value).toEqual(form.draft.images.value)
  expect(retry.draft.picked.value).toBe(true)
  retry.draft.clear()
  expect(drafts.value.size).toBe(0)
  retry.unmount()
  const personal = mount()
  personal.draft.track(fields, ref(), ref(false))
  expect(drafts.value.size).toBe(1)
  user.value = undefined
  user.value = 'b'
  fields.firstMessage = 'late update'
  await nextTick()
  expect(drafts.value.size).toBe(0)
  personal.unmount()
  scope.stop()
})
