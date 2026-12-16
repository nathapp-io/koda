/**
 * Shared pieces for the `/projects/new` wizard specs (US-003/US-004).
 *
 * The page imports its composables explicitly (`~/composables/useCreateProject`, `useProjectRef`,
 * `useProjectRepos`, `useProjectSetupStatus` — never Nuxt auto-imports), so `mountSfc` calls the real
 * module unless the harness aliases it. A real one asks for `useApi()`, which a harness that only
 * stubs `$api` does not provide: the mount would fail before any form assertion runs. Every wizard
 * harness therefore stubs all four through `wizardComposableAliases`, and the field stubs here keep
 * the label/input wiring identical between suites.
 *
 * No `@jest/globals` import: this is a helper, not a spec, so `tsc` type-checks it (only `*.spec.ts`
 * is excluded) and jest's types are not in the program.
 */
import { ref } from 'vue'

export interface WizardComposableOptions {
  /** The `useCreateProject().create` under test; the default resolves a pending approval. */
  create?: (...args: never[]) => Promise<unknown>
  /** What `useProjectRef()` already holds, as a loaded page would. */
  project?: { id?: string | null; name?: string | null }
  /** What `useProjectRepos()` reports besides its (empty) rows. */
  repos?: { hasMore?: boolean }
}

/** The `alias` map for the page's four explicit composable imports. */
export function wizardComposableAliases(options: WizardComposableOptions = {}) {
  const create = options.create ?? (async () => ({ kind: 'pending' as const, request: { id: 'approval-1', permissionKey: 'project.create', status: 'pending' } }))
  return {
    '~/composables/useCreateProject': { useCreateProject: () => ({ create }) },
    '~/composables/useProjectRef': {
      useProjectRef: () => ({
        id: ref(options.project?.id ?? null),
        name: ref(options.project?.name ?? null),
        load: async () => options.project?.id ?? null,
      }),
    },
    '~/composables/useProjectRepos': {
      useProjectRepos: () => ({
        repos: ref([]),
        hasMore: ref(options.repos?.hasMore ?? false),
        loadingMore: ref(false),
        loadFailed: ref(false),
        pending: ref(false),
        load: async () => undefined,
        loadMore: async () => undefined,
        append: () => undefined,
      }),
    },
    '~/composables/useProjectSetupStatus': {
      useProjectSetupStatus: () => ({ items: ref([]), pending: ref(false), load: async () => undefined }),
    },
  }
}

/**
 * The resolved project permission set the step gates read (`useProjectPermissionsFor`). The page
 * watches `permissions` and `pending`, so a harness that left the auto-import default in place would
 * watch an undefined source; this is the fixture both wizard harnesses bind.
 */
export function wizardProjectPermissions(keys: readonly string[] = []) {
  const held = { has: (key: string) => keys.includes(key), hasOwn: (key: string) => keys.includes(key) }
  return { permissions: ref(held), pending: ref(false), error: ref<unknown>(null), refresh: async () => undefined }
}

/** The Basics fields: an `Input` that emits `update:modelValue` like the shadcn primitive does. */
export function inputStub() {
  return {
    inheritAttrs: false,
    props: ['modelValue', 'id', 'placeholder', 'type', 'onBlur'],
    template: '<input v-bind="$attrs" :id="id" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" @blur="onBlur" />',
  }
}

/** The Description `Textarea`, the same contract without a placeholder. */
export function textareaStub() {
  return {
    inheritAttrs: false,
    props: ['modelValue', 'id'],
    template: '<textarea v-bind="$attrs" :id="id" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  }
}
