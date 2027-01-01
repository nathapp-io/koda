import { describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, nextTick, ref, watch } from 'vue'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { mountSfc, webFile, type FakeNode } from '../helpers/mount-sfc'
import { uiStubs, enI18n } from '../helpers/fleet-harness'
import { globalPermissionsStub, projectPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'

const app = (path: string) => readFileSync(resolve(__dirname, '..', '..', path), 'utf8')
const locale = (name: string) => JSON.parse(app(`i18n/locales/${name}.json`)) as Record<string, unknown>

const slotStub = (tag: string) => ({
  name: `Slot${tag}`,
  setup(_props: unknown, { slots }: { slots: Record<string, (() => unknown) | undefined> }) {
    return () => Vue.h('x-stub-stub', { 'data-stub': tag }, slots.default?.() as never)
  },
})
const dialogStub = {
  name: 'StubDialog',
  props: ['open'],
  setup(props: { open?: boolean }, { slots }: { slots: Record<string, (() => unknown) | undefined> }) {
    return () => Vue.h('x-stub-stub', {}, props.open ? (slots.default?.() as never) : undefined)
  },
}
function mountPalette(projectSlug?: string) {
  return mountSfc(webFile('components', 'CommandPalette.vue'), {
    props: { open: true, projectSlug },
    components: {
      ...uiStubs, Dialog: dialogStub, DialogContent: slotStub('dialog-content'),
      DialogTitle: slotStub('dialog-title'), DialogDescription: slotStub('dialog-description'),
    },
    alias: { '~/composables/useApi': apiModule },
    globals: {
      ref, computed, watch, nextTick,
      useI18n: () => enI18n(), useApi: () => ({ $api: { get: async () => [] } }),
      useColorMode: () => ({ value: 'light', preference: 'light' }), navigateTo: () => undefined,
      useAuth: () => ({ user: ref({ email: 'user@example.com', role: 'MEMBER' }) }),
      useGlobalPermissions: () => globalPermissionsStub(),
    },
  })
}

describe('localized persistent control names (US-001)', () => {
  test('AC-6/7/8/9: rendered palette name and scope hint survive active and empty results', async () => {
    const mounted = mountPalette()
    await nextTick()
    const input = mounted.find('input').find(candidate => candidate.props.role === 'combobox')
    expect(input?.props['aria-label']).toBe('Search pages, projects and tickets')
    expect(input?.props['aria-describedby']).toBe('palette-input-hint')
    const hint = () => mounted.find('span').find(candidate => candidate.props.id === 'palette-input-hint')
    expect(mounted.textOf(hint() as FakeNode)).toBe('Search pages and projects, then press Enter to open.')
    expect(input?.props['aria-activedescendant']).toBeTruthy()

    const onInput = input?.props.onInput as (event: unknown) => void
    onInput({ target: { value: 'definitely-no-command-matches-this' } })
    await nextTick()
    await nextTick()
    expect(hint()).toBeDefined()
    expect(mounted.textOf(hint() as FakeNode)).toBe('Search pages and projects, then press Enter to open.')
    expect(mounted.find('[role="option"]')).toHaveLength(0)
    mounted.unmount()

    const projectPalette = mountPalette('web')
    await nextTick()
    const projectInput = projectPalette.find('input').find(candidate => candidate.props.role === 'combobox')
    const projectHint = projectPalette.find('span').find(candidate => candidate.props.id === 'palette-input-hint')
    expect(projectPalette.textOf(projectHint as FakeNode)).toBe('Search pages, projects and tickets, then press Enter to open.')
    ;(projectInput?.props.onInput as (event: unknown) => void)({ target: { value: 'dashboard' } })
    await nextTick()
    expect(projectInput?.props['aria-activedescendant']).toBeTruthy()
    expect(projectPalette.textOf(projectHint as FakeNode)).toBe('Search pages, projects and tickets, then press Enter to open.')
    projectPalette.unmount()
  })
  test('AC-3/5: rendered member-add label persists after model update', async () => {
    const members = ref<unknown[]>([])
    const mounted = mountSfc(webFile('components', 'ProjectMembersPanel.vue'), {
      props: { slug: 'web', projectId: 'p1' }, components: uiStubs,
      alias: { '~/composables/useApi': apiModule },
      globals: {
        ref, computed, watch, nextTick,
        useI18n: () => enI18n(), useConfirm: () => ({ confirm: async () => false }),
        useAppToast: () => ({ error: () => undefined, success: () => undefined }),
        useApi: () => ({ $api: { get: async () => [] } }), useAuth: () => ({ user: ref(null) }),
        useProjectPermissions: () => projectPermissionsStub(['member.add']),
        useGlobalPermissions: () => globalPermissionsStub(['user.read']),
        useProjectMembers: () => ({ members, total: ref(0), hasNext: ref(false), load: async () => undefined, reload: async () => undefined, loadMore: async () => undefined, add: async () => undefined }),
        useProjectRoles: () => ({ roles: ref([]), load: async () => undefined }),
        useRoleBindings: () => ({ create: async () => undefined, remove: async () => undefined }),
      },
    })
    await nextTick()
    const input = mounted.find('[data-testid="member-add-email"]')[0]
    const label = mounted.find('label').find(candidate => candidate.props.for === 'member-add-email')
    expect(label).toBeDefined()
    expect(mounted.textOf(label as FakeNode)).toBe('Add an existing user by email')
    ;(input?.props['onUpdate:modelValue'] as (value: string) => void)('someone@example.com')
    await nextTick()
    const currentInput = mounted.one('[id="member-add-email"]')
    const currentLabel = mounted.find('label').find(candidate => candidate.props.for === 'member-add-email')
    expect(currentInput).toBeDefined()
    expect(currentLabel).toBeDefined()
    expect(currentLabel?.props.for).toBe(currentInput?.props.id)
    expect(mounted.textOf(currentLabel as FakeNode)).toBe('Add an existing user by email')
    mounted.unmount()
  })

  test('AC-1: rendered editor tabs use Chinese and English locale copy', () => {
    const translations = {
      en: { 'common.editor.write': 'Write', 'common.editor.preview': 'Preview' },
      zh: { 'common.editor.write': '编写', 'common.editor.preview': '预览' },
    }
    for (const language of ['zh', 'en'] as const) {
      const mounted = mountSfc(webFile('components', 'MarkdownEditor.vue'), {
        props: { modelValue: '' },
        components: uiStubs,
        alias: {
          '~/components/ui/tabs': { Tabs: uiStubs.Tabs, TabsList: uiStubs.TabsList, TabsTrigger: uiStubs.TabsTrigger, TabsContent: uiStubs.TabsContent },
          '~/components/ui/textarea': { Textarea: uiStubs.Textarea },
          '~/lib/markdown': { renderMarkdownOrEscape: (text: string) => text },
        },
        globals: { useI18n: () => ({ t: (key: string) => translations[language][key as keyof typeof translations.en] }) },
      })
      const tabs = mounted.find('[data-stub="tabs-trigger"]')
      expect(tabs).toHaveLength(2)
      expect(tabs.map(tab => mounted.textOf(tab as FakeNode))).toEqual(language === 'zh' ? ['编写', '预览'] : ['Write', 'Preview'])
      mounted.unmount()
    }
  })

  test('AC-2: all five controls have distinct English and Chinese copy', () => {
    const en = locale('en')
    const zh = locale('zh')
    const resolveKey = (object: Record<string, unknown>, path: string): unknown =>
      path.split('.').reduce<unknown>((current, key) =>
        typeof current === 'object' && current !== null && key in current
          ? (current as Record<string, unknown>)[key]
          : undefined, object)
    for (const [path, expectedEn, expectedZh] of [
      ['common.editor.write', 'Write', '编写'], ['common.editor.preview', 'Preview', '预览'],
      ['projects.members.addEmailLabel', 'Add an existing user by email', '通过邮箱添加已有用户'],
      ['projects.invites.emailLabel', 'Invite by email', '通过邮箱邀请'],
      ['palette.inputLabel', 'Search pages, projects and tickets', '搜索页面、项目和工单'],
    ]) {
      expect(resolveKey(en, path)).toBe(expectedEn)
      expect(resolveKey(zh, path)).toBe(expectedZh)
      expect(resolveKey(zh, path)).not.toBe(resolveKey(en, path))
    }
  })

  test('AC-3/5: member email field has an associated persistent label', () => {
    const source = app('components/ProjectMembersPanel.vue')
    expect(source).toContain('id="member-add-email"')
    expect(source).toContain('<label for="member-add-email" class="text-sm font-medium">{{ t(\'projects.members.addEmailLabel\') }}</label>')
    expect(source).toContain('v-model="newEmail"')
  })

  test('AC-4/5: invite email field has a distinct associated persistent label', () => {
    const source = app('components/ProjectInvitesPanel.vue')
    expect(source).toContain('id="invite-email"')
    expect(source).toContain('name="email"')
    expect(source).toContain('<label for="invite-email" class="text-sm font-medium">{{ t(\'projects.invites.emailLabel\') }}</label>')
    expect(source).toContain('v-model="email"')
  })

  test('AC-6/7/8/9: palette input name and independent persistent scope hint', () => {
    const source = app('components/CommandPalette.vue')
    expect(source).toContain(':aria-label="t(\'palette.inputLabel\')"')
    expect(source).toContain('aria-describedby="palette-input-hint"')
    expect(source).toContain('<span id="palette-input-hint" class="sr-only">{{ projectSlug ? t(\'palette.description\') : t(\'palette.descriptionNoProject\') }}</span>')
  })
})
