import { nextTick } from 'vue'
import type { Mounted } from './mount-sfc'

export function offeredModels(app: Mounted): string[] {
  const group = app.one('[data-testid="thread-new-model"]')
  return group ? app.find('button', group).map(option => String(option.props['data-model'])) : []
}

/** Exercise the same staged selection as the modal, then commit all three fields together. */
export async function pickBackend(app: Mounted, values: { agent?: string; model?: string; effort?: string }): Promise<void> {
  async function click(selector: string) {
    const node = app.one(selector)
    if (!node || node.props.disabled) throw new Error(`Missing or disabled backend picker option ${selector}`)
    ;(node.props.onClick as () => void)()
    await nextTick()
  }
  await click('[data-testid="thread-new-picker"]')
  if (values.agent !== undefined) await click(`[data-agent="${values.agent}"]`)
  if (values.model !== undefined) await click(`[data-model="${values.model}"]`)
  if (values.effort !== undefined) {
    const select = app.one('[data-testid="thread-new-effort"]')
    if (!select || select.props.disabled) throw new Error('Missing or disabled effort control')
    ;(select.props.onChange as (event: unknown) => void)({ target: { value: values.effort } })
    await nextTick()
  }
  await click('[data-testid="thread-new-apply"]')
}
