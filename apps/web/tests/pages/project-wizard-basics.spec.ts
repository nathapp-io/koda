import { describe, expect, test, jest } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { inputStub, wizardComposableAliases, wizardProjectPermissions } from '../helpers/project-wizard-harness'

const page = webFile('pages', 'projects', 'new.vue')

function mountWizard(keys: string[] = ['project.create']) {
  const permissions = { has: (key: string) => keys.includes(key) }
  return mountSfc(page, {
    globals: {
      useRoute: () => ({ query: {} }),
      useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
      useI18n: () => ({ t: (key: string, values?: Record<string, string>) => values ? `${key}:${values.key}-12` : key }),
      useGlobalPermissions: () => ({ permissions: { value: permissions } }),
      useProjectPermissionsFor: () => wizardProjectPermissions(['fleet.repo.read']),
      definePageMeta: () => undefined,
    },
    components: {
      Input: inputStub(),
      Textarea: inputStub(),
      Button: { template: '<button><slot /></button>' },
      PageHeader: { props: ['title'], template: '<header>{{ title }}</header>' },
      ErrorState: { template: '<div />' },
    },
    alias: wizardComposableAliases(),
  })
}

const input = (mounted: ReturnType<typeof mountWizard>, id: string) => mounted.one(`[id="${id}"]`)
const update = (found: ReturnType<typeof input>, value: string) => {
  const handler = found?.props['onUpdate:modelValue'] as ((value: string) => void) | undefined
  handler?.(value)
}

describe('Project wizard Basics', () => {
  test('AC-1 steps nav renders all labels in order', () => {
    const mounted = mountWizard()
    const nav = mounted.one('[data-testid="project-wizard-steps"]')
    expect(nav).toBeDefined()
    expect(mounted.find('li', nav).map(item => mounted.textOf(item))).toEqual([
      'projects.wizard.steps.basics', 'projects.wizard.steps.repos', 'projects.wizard.steps.people', 'projects.wizard.steps.ready',
    ])
  })

  test('AC-2 Basics is the current step', () => {
    const mounted = mountWizard()
    const current = mounted.one('[aria-current="step"]')
    expect(current && mounted.textOf(current)).toBe('projects.wizard.steps.basics')
  })

  test('AC-3 missing create permission shows no-permission instead of Basics', () => {
    const mounted = mountWizard([])
    expect(mounted.text()).toContain('projects.wizard.noPermission')
    expect(input(mounted, 'project-wizard-name')).toBeUndefined()
  })

  test('AC-4 Name label is associated with its input', () => {
    const mounted = mountWizard()
    expect(mounted.find('label').find(label => mounted.textOf(label) === 'projects.form.name')?.props.for).toBe('project-wizard-name')
    expect(input(mounted, 'project-wizard-name')).toBeDefined()
  })

  test.each([
    ['projects.form.slug', 'project-wizard-slug'],
    ['projects.form.key', 'project-wizard-key'],
    ['projects.wizard.description', 'project-wizard-description'],
  ])('AC-5 %s label is associated with %s', (labelText, id) => {
    const mounted = mountWizard()
    expect(mounted.find('label').find(label => mounted.textOf(label) === labelText)?.props.for).toBe(id)
    expect(input(mounted, id)).toBeDefined()
  })

  test('AC-6 name edits derive a slug', async () => {
    const mounted = mountWizard()
    update(input(mounted, 'project-wizard-name'), 'Audit Probe')
    await nextTick()
    expect(input(mounted, 'project-wizard-slug')?.props.value).toBe('audit-probe')
  })

  test('AC-7 name edits derive a key', async () => {
    const mounted = mountWizard()
    update(input(mounted, 'project-wizard-name'), 'Audit Probe')
    await nextTick()
    expect(input(mounted, 'project-wizard-key')?.props.value).toBe('AP')
  })

  test('AC-8 key hint includes the current key ticket example', async () => {
    const mounted = mountWizard()
    update(input(mounted, 'project-wizard-name'), 'Audit Probe')
    await nextTick()
    expect(mounted.text()).toContain('projects.wizard.keyHint:AP-12')
  })

  test('AC-9 slug hint renders after the slug input', () => {
    const mounted = mountWizard()
    const slug = input(mounted, 'project-wizard-slug')
    const hint = mounted.one('[data-testid="project-wizard-slug-hint"]')
    expect(slug).toBeDefined()
    expect(hint).toBeDefined()
    if (!slug || !hint) throw new Error('Expected slug input and hint')
    expect(slug.parent?.children.indexOf(hint)).toBeGreaterThan(slug.parent?.children.indexOf(slug) ?? 0)
    expect(mounted.textOf(hint)).toBe('projects.wizard.slugHint')
  })

  test('AC-10 manual slug is preserved after name changes', async () => {
    const mounted = mountWizard()
    update(input(mounted, 'project-wizard-slug'), 'ops')
    update(input(mounted, 'project-wizard-name'), 'Audit Probe Two')
    await nextTick()
    expect(input(mounted, 'project-wizard-slug')?.props.value).toBe('ops')
  })

  test('AC-11 manual key is preserved after name changes', async () => {
    const mounted = mountWizard()
    update(input(mounted, 'project-wizard-key'), 'QA')
    update(input(mounted, 'project-wizard-name'), 'Audit Probe Two')
    await nextTick()
    expect(input(mounted, 'project-wizard-key')?.props.value).toBe('QA')
  })

  test('AC-12 slug still follows the name when only key was edited', async () => {
    const mounted = mountWizard()
    update(input(mounted, 'project-wizard-key'), 'QA')
    update(input(mounted, 'project-wizard-name'), 'Audit Probe Two')
    await nextTick()
    expect(input(mounted, 'project-wizard-slug')?.props.value).toBe('audit-probe-two')
  })

  test('AC-13 key input normalizes to uppercase ASCII letters', async () => {
    const mounted = mountWizard()
    update(input(mounted, 'project-wizard-key'), 'ab1-c')
    await nextTick()
    expect(input(mounted, 'project-wizard-key')?.props.value).toBe('ABC')
  })

  test('AC-14 one-letter name shows the schema validation message on submit', async () => {
    const mounted = mountWizard()
    update(input(mounted, 'project-wizard-name'), 'A')
    const form = mounted.one('form')
    await (form?.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined })
    await nextTick()
    expect(mounted.text()).toContain('projects.validation.nameMin')
  })

  test('AC-12 first render has no validation alerts', () => {
    const mounted = mountWizard()
    expect(mounted.find('[role="alert"]')).toHaveLength(0)
  })

  test('AC-13 blurring an empty Name reveals the linked field error', async () => {
    const mounted = mountWizard()
    const name = input(mounted, 'project-wizard-name')
    const blur = name?.props.onBlur as (() => Promise<void>) | undefined
    await blur?.()
    await nextTick()
    await nextTick()
    await nextTick()
    const updatedName = input(mounted, 'project-wizard-name')
    expect(updatedName?.props['aria-invalid']).toBe('true')
    expect(mounted.find('[role="alert"]')).toHaveLength(1)
  })

  test('AC-14 invalid submit focuses the first invalid control', async () => {
    const focusFirstInvalid = jest.fn()
    const mounted = mountSfc(page, {
      globals: {
        useRoute: () => ({ query: {} }),
        useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
        useI18n: () => ({ t: (key: string, values?: Record<string, string>) => values ? `${key}:${values.key}-12` : key }),
        useGlobalPermissions: () => ({ permissions: { value: { has: () => true } } }),
        useProjectPermissionsFor: () => wizardProjectPermissions(['fleet.repo.read']),
        definePageMeta: () => undefined,
      },
      components: { Input: inputStub(), Textarea: inputStub(), Button: { template: '<button><slot /></button>' }, PageHeader: { props: ['title'], template: '<header>{{ title }}</header>' }, ErrorState: { template: '<div />' } },
      alias: { ...wizardComposableAliases(), '~/lib/focus-target': { focusFirstInvalid } },
    })
    const form = mounted.one('form')
    await (form?.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined })
    await nextTick()
    expect(focusFirstInvalid).toHaveBeenCalledTimes(1)
  })

  test('AC-15 relocated projects index redirects to root with 301', () => {
    const navigateTo = jest.fn()
    mountSfc(webFile('pages', 'projects', 'index.vue'), { globals: { navigateTo, definePageMeta: () => undefined } })
    expect(navigateTo).toHaveBeenCalledWith('/', { redirectCode: 301 })
  })
})
