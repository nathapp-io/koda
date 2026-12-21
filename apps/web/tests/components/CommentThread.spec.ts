import { describe, test, expect, jest } from '@jest/globals'
import { defineComponent, h, ref } from 'vue'
import { useField } from 'vee-validate'
import { mountSfc, webFile, loadSourceModule } from '../helpers/mount-sfc'
import { uiStubs, enI18n } from '../helpers/fleet-harness'
import { settle } from '../helpers/roles-dom'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

const webDir = join(__dirname, '../..')
const componentPath = join(webDir, 'components', 'CommentThread.vue')
const threadFile = webFile('components', 'CommentThread.vue')

const MarkdownEditor = defineComponent({
  props: { modelValue: String },
  emits: ['update:modelValue'],
  setup(props, { attrs, emit }) {
    return () => h('textarea', { ...attrs, value: props.modelValue, onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLTextAreaElement).value) })
  },
})

function mountThread(comments: unknown[] = [], post = jest.fn(async () => ({}))) {
  const fields: string[] = []
  const FormField = defineComponent({
    props: { name: { type: String, required: true } },
    setup(props, { slots }) {
      fields.push(props.name)
      const { value, handleChange, handleBlur } = useField<string>(() => props.name)
      return () => slots.default?.({ componentField: {
        modelValue: value.value,
        'onUpdate:modelValue': handleChange,
        onBlur: handleBlur,
      } })
    },
  })
  const api = { get: jest.fn(async () => comments), post, patch: jest.fn(async () => ({})), delete: jest.fn(async () => ({})) }
  const toast = { success: jest.fn(), error: jest.fn() }
  const store = loadSourceModule(webFile('composables', 'useHeldRequests.ts'))
  const app = mountSfc(threadFile, {
    props: { projectSlug: 'proj', ticketRef: 'ABC-1' },
    // The comment body now renders through `~/lib/markdown`, which pulls isomorphic-dompurify (ESM)
    // that this Jest setup cannot load; the rendering itself is covered by
    // tests/components/comment-thread-markdown.spec.ts and the real-stack harness.
    alias: { '~/lib/markdown': { renderMarkdownWithoutImages: (markdown: string) => markdown }, '~/composables/useHeldRequests': store },
    globals: {
      useApi: () => ({ $api: api }),
      useI18n: () => enI18n(),
      useAppToast: () => toast,
      useProjectMemberNames: () => ({ load: async () => undefined, nameOf: () => undefined }),
      useAsyncData: () => ({ data: ref(comments), pending: ref(false), error: ref(null), refresh: async () => undefined }),
    },
    components: {
      ...uiStubs,
      FormField,
      MarkdownEditor,
      Select: defineComponent({ setup: (_, { slots }) => () => h('select', slots.default?.()) }),
      SelectTrigger: defineComponent({ setup: (_, { slots }) => () => h('button', slots.default?.()) }),
    },
  })
  return { app, api, fields, toast, store }
}

describe('US-008 pending and rejected comment writes', () => {
  test('pending comment keeps its draft, reports its request and suppresses an unchanged resubmit', async () => {
    const post = jest.fn(async () => ({ id: 'comment-approval', permissionKey: 'comment.create', status: 'pending' }))
    const { app, api, toast, store } = mountThread([], post)
    const editor = app.one('textarea')
    ;(editor?.props.onInput as (event: Event) => void)({ target: { value: 'draft comment' } } as unknown as Event)
    await settle()
    const form = app.one('form')
    const submit = form?.props.onSubmit as (event: Event) => Promise<void>
    await submit({ preventDefault: () => undefined } as unknown as Event)
    await settle()
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith('Comment pending approval: comment-approval')
    expect(toast.success).not.toHaveBeenCalledWith('Comment added')
    expect(editor?.props.value).toBe('draft comment')
    await submit({ preventDefault: () => undefined } as unknown as Event)
    await settle()
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(store.useHeldRequests().held('comment.create:proj/ABC-1')?.requestId).toBe('comment-approval')
    app.unmount()
  })

  test('rejected comment write shows extracted error and creates no hold', async () => {
    const post = jest.fn(async () => { throw new Error('comment refused') })
    const { app, api, toast, store } = mountThread([], post)
    const editor = app.one('textarea')
    ;(editor?.props.onInput as (event: Event) => void)({ target: { value: 'draft comment' } } as unknown as Event)
    await settle()
    const form = app.one('form')
    await (form?.props.onSubmit as (event: Event) => Promise<void>)({ preventDefault: () => undefined } as unknown as Event)
    await settle()
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('comment refused')
    expect(store.useHeldRequests().held('comment.create:proj/ABC-1')).toBeNull()
    app.unmount()
  })
})

describe('US-011 ruling comments', () => {
  const ruling = { id: 'c1', body: 'D-1 (advisor): confirm: test green', type: 'RULING', createdAt: '2026-11-22T00:00:00.000Z', authorUserId: 'u1' }

  test('AC-5: renders the translated RULING label', async () => {
    const { app } = mountThread([ruling])
    await settle()
    expect(app.text()).toContain('Ruling')
    app.unmount()
  })

  // R3-20: the API refuses to delete any non-GENERAL comment (409 comments.workflowUndeletable), so a
  // RULING offers neither Edit nor Delete.
  test('AC-6 (R3-20): a viewer-authored RULING comment has no edit or delete control', async () => {
    const { app } = mountThread([ruling])
    await settle()
    expect(app.text()).not.toContain('Edit')
    expect(app.text()).not.toContain('Delete')
    app.unmount()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// File existence
// ──────────────────────────────────────────────────────────────────────────────

describe('US-005-3: components/CommentThread.vue exists', () => {
  test('file is present at components/CommentThread.vue', () => {
    expect(existsSync(componentPath)).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC1 — accepts projectSlug and ticketRef props
// ──────────────────────────────────────────────────────────────────────────────

describe('US-005-3 AC1: CommentThread.vue accepts projectSlug and ticketRef props', () => {
  test('source defines props with defineProps', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('defineProps')
  })

  test('source declares a projectSlug prop', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('projectSlug')
  })

  test('source declares a ticketRef prop', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('ticketRef')
  })

  test('source uses TypeScript typing for props', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasTypedProps =
      source.includes('defineProps<') ||
      source.includes('defineProps({') ||
      source.includes('PropType')
    expect(hasTypedProps).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC2 — comments fetched via useAsyncData and rendered in chronological order
// ──────────────────────────────────────────────────────────────────────────────

describe('US-005-3 AC2: comments fetched via useAsyncData and rendered chronologically', () => {
  test('source uses useAsyncData for data fetching', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('useAsyncData')
  })

  test('source uses useApi composable', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('useApi')
  })

  test('source calls $api.get to fetch comments', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('$api.get')
  })

  test('source fetches from /projects/${slug}/tickets/${ref}/comments endpoint', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasFetchEndpoint =
      source.includes('/comments') &&
      (source.includes('/projects/') || source.includes('projects/${') || source.includes('projects/`'))
    expect(hasFetchEndpoint).toBe(true)
  })

  test('source renders comments using v-for', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('v-for')
  })

  test('source renders comment body content', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasBody =
      source.includes('.body') ||
      source.includes('comment.body') ||
      source.includes('c.body')
    expect(hasBody).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC3 — colored type pills per comment type
// ──────────────────────────────────────────────────────────────────────────────

describe('US-005-3 AC3: each comment displays a colored type pill', () => {
  test('source references VERIFICATION comment type', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('VERIFICATION')
  })

  test('source references FIX_REPORT comment type', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('FIX_REPORT')
  })

  test('source references REVIEW comment type', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('REVIEW')
  })

  test('source references GENERAL comment type', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('GENERAL')
  })

  test('source applies active token styling for VERIFICATION type', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasBlue =
      source.includes('blue') ||
      source.includes('border-status-active') ||
      source.includes('border-status-active/40')
    expect(hasBlue).toBe(true)
  })

  test('source applies review token styling for FIX_REPORT type', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasOrange =
      source.includes('orange') ||
      source.includes('border-status-review') ||
      source.includes('border-status-review/40')
    expect(hasOrange).toBe(true)
  })

  test('source applies done token styling for REVIEW type', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasGreen =
      source.includes('green') ||
      source.includes('border-status-done') ||
      source.includes('border-status-done/40')
    expect(hasGreen).toBe(true)
  })

  test('source applies gray styling for GENERAL type', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasGray =
      source.includes('gray') ||
      source.includes('bg-gray') ||
      source.includes('text-gray') ||
      source.includes('muted')
    expect(hasGray).toBe(true)
  })

  test('source uses Badge component or equivalent for type pills', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasPill =
      source.includes('Badge') ||
      source.includes('pill') ||
      source.includes('rounded-full') ||
      source.includes('rounded-md')
    expect(hasPill).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC4 — add-comment form with required body MarkdownEditor (no type selector)
// ──────────────────────────────────────────────────────────────────────────────

describe('US-005-3 AC4: add-comment form has a required body MarkdownEditor', () => {
  test('source uses MarkdownEditor component for comment body', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('MarkdownEditor')
  })

  test('mounted ticket thread renders no comment type select or type field', () => {
    const { app, fields } = mountThread()
    expect(app.find('select')).toHaveLength(0)
    expect(fields).toEqual(['body'])
    app.unmount()
  })

  test('source has a submit button for the form', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasSubmit =
      source.includes('type="submit"') ||
      source.includes("type='submit'") ||
      source.includes('@submit') ||
      source.includes('v-on:submit')
    expect(hasSubmit).toBe(true)
  })
})

describe('US-011 AC-2: comment submission always posts GENERAL', () => {
  test('submitting the form sends the comments endpoint and GENERAL payload', async () => {
    const { app, api } = mountThread()
    const body = app.one('textarea')
    expect(body).toBeDefined()
    ;(body?.props.onInput as (event: Event) => void)({ target: { value: 'Typed comment' } } as unknown as Event)
    await settle()
    const form = app.one('form')
    expect(form).toBeDefined()
    await (form?.props.onSubmit as (event: Event) => Promise<void>)({ preventDefault: () => undefined } as unknown as Event)
    await settle()
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post).toHaveBeenCalledWith('/projects/proj/tickets/ABC-1/comments', { body: 'Typed comment', type: 'GENERAL' })
    app.unmount()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC5 — form submits POST to correct endpoint and appends comment reactively
// ──────────────────────────────────────────────────────────────────────────────

describe('US-005-3 AC5: form POSTs to correct endpoint and appends comment without full reload', () => {
  test('source calls $api.post to submit a comment', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('$api.post')
  })

  test('source POSTs to the /comments endpoint', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasCommentsPost =
      source.includes('/comments') &&
      source.includes('$api.post')
    expect(hasCommentsPost).toBe(true)
  })

  test('source refreshes or appends comment reactively after POST (no full reload)', () => {
    const source = readFileSync(componentPath, 'utf-8')
    // US-001 replaced .push() with refreshComments(); either pattern is acceptable
    const hasReactiveUpdate =
      source.includes('refreshComments()') ||
      source.includes('.push(') ||
      source.includes('unshift(')
    expect(hasReactiveUpdate).toBe(true)
  })

  test('source awaits the POST call before appending', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('await')
  })

  test('source uses a reactive ref or computed for comments list', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasReactiveComments =
      source.includes('ref(') ||
      source.includes('reactive(') ||
      source.includes('computed(')
    expect(hasReactiveComments).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC6 — body field shows validation error if submitted empty
// ──────────────────────────────────────────────────────────────────────────────

describe('US-005-3 AC6: body field shows a validation error if submitted empty', () => {
  test('source uses vee-validate or zod for form validation', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasValidation =
      source.includes('vee-validate') ||
      source.includes('useForm') ||
      source.includes('toTypedSchema') ||
      source.includes('z.string') ||
      source.includes('zod') ||
      source.includes('min(1') ||
      source.includes('min(3')
    expect(hasValidation).toBe(true)
  })

  test('source marks body as required in validation schema', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasRequired =
      source.includes('required') ||
      source.includes('.min(1') ||
      source.includes('.min(3') ||
      source.includes('nonempty') ||
      source.includes('z.string()')
    expect(hasRequired).toBe(true)
  })

  test('source uses FormMessage or equivalent to display validation errors', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasErrorDisplay =
      source.includes('FormMessage') ||
      source.includes('errorMessage') ||
      source.includes('error-message') ||
      source.includes('errors.body')
    expect(hasErrorDisplay).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// US-002: Form validation with toTypedSchema
// ──────────────────────────────────────────────────────────────────────────────

describe('US-002 AC1: Empty body field shows validation error without calling API', () => {
  test('source imports toTypedSchema from ~/lib/zod-vee-adapter', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain("import { toTypedSchema } from '~/lib/zod-vee-adapter'")
  })

  test('source wraps commentSchema with toTypedSchema', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasToTypedSchema =
      source.includes('toTypedSchema(') &&
      (source.includes('commentSchema') ||
       (source.includes('z.object(') && source.includes('toTypedSchema')))
    expect(hasToTypedSchema).toBe(true)
  })
})

describe('US-002 AC2: Valid body field allows API call with body and type', () => {
  test('commentSchema validates body with z.string().min(1)', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasBodyMin =
      source.includes("body: z.string().min(1") ||
      source.includes("body: z.string().min( 1")
    expect(hasBodyMin).toBe(true)
  })

  test('onSubmit handles form submission and calls $api.post', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasSubmit =
      source.includes('onSubmit') &&
      source.includes('$api.post')
    expect(hasSubmit).toBe(true)
  })
})

describe('US-011: comment type is not a form value', () => {
  test('commentSchema validates only the body field', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).not.toContain('type: z.enum(')
  })
})

describe('US-002 AC4: After successful submission, form is reset', () => {
  test('onSubmit calls resetForm() after successful submission', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasResetForm =
      source.includes('resetForm()')
    expect(hasResetForm).toBe(true)
  })

  test('resetForm initialValues set body to empty string without a type field', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain("body: ''")
    const values = source.match(/initialValues:\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(values).not.toContain('type')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// Quality — no console.log
// ──────────────────────────────────────────────────────────────────────────────

describe('US-005-3: CommentThread.vue has no console.log statements', () => {
  test('source does not contain console.log', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).not.toContain('console.log')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// US-004 AC4 — onSubmit catch uses extractApiError, not instanceof Error
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004 AC4: CommentThread onSubmit catch uses extractApiError', () => {
  test('source imports extractApiError from ~/composables/useApi', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasImport =
      source.includes('extractApiError') &&
      (source.includes('useApi') || source.includes('composables/useApi'))
    expect(hasImport).toBe(true)
  })

  test('source calls extractApiError(err) in onSubmit catch block', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('extractApiError(')
  })

  test('source does not use inferior instanceof Error pattern in catch block', () => {
    const source = readFileSync(componentPath, 'utf-8')
    // The old pattern: err instanceof Error ? err.message : fallback
    const hasInferiorPattern =
      source.includes('instanceof Error ? err.message') ||
      source.includes('instanceof Error ? error.message')
    expect(hasInferiorPattern).toBe(false)
  })

  test('toast.error is called with extractApiError result on comment submit failure', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const hasExtractBeforeToast =
      source.includes('extractApiError(') &&
      source.includes('toast.error(')
    expect(hasExtractBeforeToast).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// US-001 — Fix CommentThread SSR/hydration and stale data
// ──────────────────────────────────────────────────────────────────────────────

describe('US-001 AC1: CommentThread useAsyncData does not use the await keyword', () => {
  test('useAsyncData call has no await prefix', () => {
    const source = readFileSync(componentPath, 'utf-8')
    // The fix removes `await` from `const { data, pending, error } = await useAsyncData(...)`
    expect(source).not.toMatch(/await\s+useAsyncData/)
  })

  test('useAsyncData is still present after removing await', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('useAsyncData')
  })
})

describe('US-001 AC2: comments is a computed derived from data.value', () => {
  test('comments is declared as computed(() => data.value ?? [])', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toMatch(/computed\s*\(\s*\(\s*\)\s*=>\s*data\.value\s*\?\?\s*\[\]/)
  })

  test('comments is NOT declared as a plain ref', () => {
    const source = readFileSync(componentPath, 'utf-8')
    // The old pattern: `const comments = ref([] as Comment[])` followed by assignment
    expect(source).not.toMatch(/const\s+comments\s*=\s*ref\s*\(/)
  })
})

describe('US-001 AC3: onSubmit calls refreshComments() instead of pushing to comments.value', () => {
  test('onSubmit calls refreshComments() after a successful POST', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toContain('refreshComments()')
  })

  test('onSubmit does not mutate comments.value via push', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).not.toContain('comments.value.push')
  })
})

describe('US-001 AC4: onSubmit calls resetForm() after refreshComments()', () => {
  test('resetForm() is called and appears after refreshComments() in source order', () => {
    const source = readFileSync(componentPath, 'utf-8')
    const refreshIdx = source.indexOf('refreshComments()')
    const resetIdx = source.indexOf('resetForm()')
    expect(refreshIdx).toBeGreaterThanOrEqual(0)
    expect(resetIdx).toBeGreaterThanOrEqual(0)
    expect(resetIdx).toBeGreaterThan(refreshIdx)
  })
})

describe('US-001 AC5: template renders loading text via v-if="pending"', () => {
  test('template has a v-if="pending" branch for the loading state', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toMatch(/v-if="pending"/)
  })
})

describe('US-001 AC6: template renders error text via v-else-if="error"', () => {
  test('template has a v-else-if="error" branch for the error state', () => {
    const source = readFileSync(componentPath, 'utf-8')
    expect(source).toMatch(/v-else-if="error"/)
  })
})

describe('R3-20: system comments', () => {
  test('a workflow comment (a Fix Report written by a user transition) shows no Delete control', async () => {
    const report = { id: 'c9', body: 'Fix report', type: 'FIX_REPORT', createdAt: '2026-11-22T00:00:00.000Z', authorUserId: 'u1', authorAgentId: null }
    const { app } = mountThread([report])
    await settle()
    expect(app.text()).not.toContain('Delete')
    app.unmount()
  })

  test('a GENERAL comment with no author (a fleet system note) keeps its Delete control', async () => {
    const note = { id: 'c8', body: 'Fleet note', type: 'GENERAL', createdAt: '2026-11-22T00:00:00.000Z', authorUserId: null, authorAgentId: null }
    const { app } = mountThread([note])
    await settle()
    expect(app.text()).toContain('Delete')
    app.unmount()
  })
})
