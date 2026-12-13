import { threadDraftsKey, useLoginDrafts } from '~/composables/useThreadStartDraft'

export default defineNuxtPlugin((app) => {
  const { user } = useAuth()
  const drafts = useLoginDrafts(() => user.value?.id)
  app.vueApp.provide(threadDraftsKey, drafts)
  window.addEventListener('beforeunload', (event) => {
    if (drafts.value.size === 0) return
    event.preventDefault()
    event.returnValue = true
  })
})
