/**
 * A working vee-validate form harness for the fake renderer (`mount-sfc`).
 *
 * `uiStubs.FormField` hands its slot an inert `componentField`, so a form mounted with it can be
 * neither typed into nor submitted. These two stubs register the real field (so `useField` state,
 * validation and submit all run) and render the message the component's own `<FormMessage />`
 * carries — the same provide/inject pair `components/ui/form/FormField.vue` uses, so a spec asserts
 * the text a person would read in the browser rather than a key echoed from a stub.
 */
import { computed, h, inject, provide } from 'vue'
import type { Ref } from 'vue'
import { useField } from 'vee-validate'
import type { Mounted } from './mount-sfc'

/** `FormField` / `FormMessage` replacements, to spread over `uiStubs` in a `mountSfc` call. */
export function veeFormStubs(): Record<string, unknown> {
  return {
    FormField: {
      name: 'HarnessFormField',
      props: { name: { type: String, required: true } },
      setup(props: { name: string }, { slots }: { slots: Record<string, ((arg: unknown) => unknown) | undefined> }) {
        const field = useField<string>(() => props.name)
        // The real FormField provides the field's error; FormMessage injects it.
        provide('errorMessage', field.errorMessage)
        const componentField = computed(() => ({
          modelValue: field.value.value,
          'onUpdate:modelValue': field.handleChange,
          onBlur: field.handleBlur,
        }))
        return () => slots.default?.({ componentField: componentField.value })
      },
    },
    FormMessage: {
      name: 'HarnessFormMessage',
      setup() {
        const errorMessage = inject<Ref<string | undefined>>('errorMessage')
        return () => h('x-stub-stub', { 'data-stub': 'form-message' }, errorMessage?.value ? [errorMessage.value] : [])
      },
    },
  }
}

/**
 * Submits the mounted component's `<form>`: vee-validate's `handleSubmit` handler decides whether the
 * values are valid, so a spec observes the same refusal a person gets. Awaiting it drains the submit;
 * a spec still settles its own ticks afterwards for the reload a saved write starts.
 */
export async function submitForm(app: Mounted): Promise<void> {
  const form = app.one('form')
  if (!form) throw new Error(`vee-form-harness: no <form> in: ${app.text()}`)
  await (form.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined })
}
