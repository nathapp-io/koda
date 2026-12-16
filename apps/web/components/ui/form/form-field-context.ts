import type { Ref } from 'vue'

/**
 * What a `FormField` hands its descendants (US-001): the id its label, control and message share,
 * and the field's error, so the control can mark itself invalid and point at the message.
 */
export interface FormFieldContext {
  /** The id the label, control and message agree on: the FormField's `id` prop, else a generated one. */
  readonly id: string
  /** The field's validation error; the control and the message render from it. */
  readonly errorMessage: Ref<string | undefined>
}

/**
 * The key the shared form primitives pair themselves through, exported so a spec (or a hand-wired
 * form) can read what a `FormField` provides without depending on the component.
 *
 * A string, not a Symbol: `tests/helpers/mount-sfc.ts` instantiates each file's module graph
 * separately, so a Symbol imported by two primitives would be two different keys there; the string
 * pairs them exactly the way the existing `'errorMessage'` provide does.
 */
export const FORM_FIELD_CONTEXT = 'formField'
