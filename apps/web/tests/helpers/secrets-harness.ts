/** Shared mounting helpers for the secrets screens' specs. */
import { defineComponent, h, nextTick } from 'vue'
import { loadSfc, webFile } from './mount-sfc'
import type { FakeNode, Mounted } from './mount-sfc'
import { uiStubs } from './fleet-harness'

const passThrough = (tag: string) => defineComponent({
  name: `Stub${tag}`,
  inheritAttrs: false,
  setup: (_props, { slots, attrs }) => () => h('x-stub-stub', { ...attrs, 'data-stub': tag }, slots.default?.()),
})

/** The real shadcn Input, so a spec reads the field's value from the rendered `<input>`. */
export function secretUiStubs(): Record<string, unknown> {
  return {
    ...uiStubs,
    Input: loadSfc(webFile('components', 'ui', 'input', 'Input.vue')),
    Select: passThrough('select'),
    SelectTrigger: passThrough('select-trigger'),
    SelectValue: passThrough('select-value'),
    SelectContent: passThrough('select-content'),
    SelectItem: passThrough('select-item'),
  }
}

/** The row menu imports these wrappers itself, so they are replaced by path rather than by name. */
export function secretMenuAlias(): Record<string, unknown> {
  const wrapper = (name: string) => ({ __esModule: true, default: passThrough(name) })
  return {
    '~/components/ui/dropdown-menu/DropdownMenuRadioGroup.vue': wrapper('dropdown-menu-radio-group'),
    '~/components/ui/dropdown-menu/DropdownMenuRadioItem.vue': wrapper('dropdown-menu-radio-item'),
  }
}

export async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}

export const byId = (app: Mounted, id: string) => app.one(`[data-testid="${id}"]`)

function required(app: Mounted, id: string) {
  const found = byId(app, id)
  if (!found) throw new Error(`no "${id}" in: ${app.text()}`)
  return found
}

export async function click(app: Mounted, id: string): Promise<void> {
  const handler = required(app, id).props.onClick as () => unknown
  handler()
  await settle()
}

export async function type(app: Mounted, id: string, value: string): Promise<void> {
  const handler = required(app, id).props.onInput as (event: unknown) => void
  handler({ target: { value } })
  await settle()
}

export async function check(app: Mounted, id: string, checked: boolean): Promise<void> {
  const handler = required(app, id).props.onChange as (event: unknown) => void
  handler({ target: { checked } })
  await settle()
}

export async function select(app: Mounted, id: string, value: string): Promise<void> {
  const props = required(app, id).props
  const update = (props['onUpdate:modelValue'] ?? props['onUpdate:model-value']) as (next: string) => void
  update(value)
  await settle()
}

const menuContentOf = (node: FakeNode | null): FakeNode => {
  if (!node) throw new Error('not inside a menu')
  return node.props['data-stub'] === 'dropdown-menu-content' ? node : menuContentOf(node.parent)
}

/** What the menu holding this node does as it closes; says whether it was told to leave the focus alone. */
export async function closeMenu(app: Mounted, id: string): Promise<boolean> {
  let prevented = false
  const handler = menuContentOf(required(app, id)).props.onCloseAutoFocus as (event: unknown) => void
  handler({ preventDefault: () => { prevented = true } })
  await settle()
  return prevented
}

/** Chooses a menu item and lets its menu close, which is when the choice takes effect. */
export async function pick(app: Mounted, id: string): Promise<void> {
  const handler = required(app, id).props.onSelect as () => void
  handler()
  await closeMenu(app, id)
}

/** Chooses a place among a row's Move choices and lets the menu close. */
export async function moveTo(app: Mounted, group: string, value: string): Promise<void> {
  await select(app, group, value)
  await closeMenu(app, group)
}

export async function submit(app: Mounted): Promise<void> {
  const handler = required(app, 'secret-form').props.onSubmit as (event: unknown) => void
  handler({ preventDefault: () => undefined })
  await settle()
}

export const textOfId = (app: Mounted, id: string): string => app.textOf(required(app, id))

export const valueOf = (app: Mounted, id: string): unknown => required(app, id).props.value
