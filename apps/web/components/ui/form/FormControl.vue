<script lang="ts">
import { Comment, Text, cloneVNode, defineComponent, inject } from 'vue'
import type { VNode } from 'vue'
import { FORM_FIELD_CONTEXT } from './form-field-context'
import type { FormFieldContext } from './form-field-context'

/**
 * The components FormControl must not hand its id and aria attributes to. radix-vue's SelectRoot
 * renders a fragment, so attributes passed to it apply nowhere and Vue warns about extraneous
 * non-props attributes; the local `components/ui/select/Select.vue` wrapper (compiled `__name`
 * 'Select') has it as its single root and passes them straight down, so it warns too.
 */
const UNWIRABLE_SELECT = new Set(['Select', 'SelectRoot'])

function isSelectRoot(type: VNode['type']): boolean {
  if (typeof type !== 'object' || type === null) return false
  const { name, __name: compiledName } = type as { name?: string; __name?: string }
  return UNWIRABLE_SELECT.has(name ?? '') || UNWIRABLE_SELECT.has(compiledName ?? '')
}

/** The single vnode to render, or the slot's own list when there is more than one (US-001). */
function render(vnodes: VNode[]): VNode | VNode[] | null {
  if (vnodes.length === 0) return null
  return vnodes.length === 1 ? (vnodes[0] as VNode) : vnodes
}

export default defineComponent({
  name: 'FormControl',
  props: {
    /** `:wire="false"` renders the slot untouched, for a control that sets its own attributes. */
    wire: { type: Boolean, default: true },
  },
  setup(props, { slots }) {
    const field = inject<FormFieldContext | null>(FORM_FIELD_CONTEXT, null)

    /** The attributes the field adds, skipping every one a consumer already set. */
    const wiring = (child: VNode): Record<string, unknown> => {
      if (!field) return {}
      const own = (child.props ?? {}) as Record<string, unknown>
      const has = (...keys: string[]): boolean => keys.some((key) => key in own)
      const extra: Record<string, unknown> = {}
      if (field.id && !has('id')) extra.id = field.id
      if (field.errorMessage.value) {
        if (!has('aria-invalid', 'ariaInvalid')) extra['aria-invalid'] = 'true'
        if (!has('aria-describedby', 'ariaDescribedby')) extra['aria-describedby'] = `${field.id}-message`
      }
      return extra
    }

    return () => {
      const children = (slots.default?.() ?? []) as VNode[]
      if (!props.wire || !field) return render(children)
      // A compiler may keep whitespace or a comment around the one real child; those are not it.
      const meaningful = children.filter((child) => child.type !== Comment && child.type !== Text)
      const child = meaningful[0]
      if (meaningful.length !== 1 || !child) return render(children)
      const isElement = typeof child.type === 'string'
      if (!isElement && (typeof child.type !== 'object' || child.type === null || isSelectRoot(child.type))) return render(children)
      const extra = wiring(child)
      return render([Object.keys(extra).length > 0 ? cloneVNode(child, extra) : child])
    }
  },
})
</script>
