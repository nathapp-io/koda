import { describe, expect, test } from '@jest/globals'
import { computed, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'

// R3-43: the Optimize button needs a description of what it does, reachable as a tooltip.
function mountKb() {
  return mountSfc(webFile('pages', '[project]', 'kb.vue'), {
    components: uiStubs,
    globals: {
      useRoute: () => ({ params: { project: 'acme' } }), useI18n: () => ({ ...enI18n(), locale: ref('en') }),
      useAppToast: () => ({ error: () => undefined, success: () => undefined }),
      useApi: () => ({ $api: { post: async () => ({}), get: async () => ({ items: [] }), delete: async () => undefined } }),
      useAsyncData: () => ({ data: ref({ items: [] }), pending: ref(false), error: ref(null), refresh: async () => undefined }),
      apiPath: (parts: TemplateStringsArray, ...values: string[]) => parts.reduce((s, p, i) => s + p + (values[i] ?? ''), ''),
      computed, ref, definePageMeta: () => undefined,
      // US-006: the Optimize button is gated on kb.optimize, so this fixture holds it.
      useProjectPermissions: () => projectPermissionsStub(['kb.optimize']),
    },
  })
}

describe('KB Optimize button', () => {
  test('R3-43: the Optimize button carries a tooltip that says what it does', () => {
    const app = mountKb()
    const optimize = app.find('[data-stub="button"]').filter(button => app.textOf(button).includes('Optimize'))
    expect(optimize.length).toBeGreaterThan(0)
    for (const button of optimize) {
      expect(String(button.props.title)).toBe('Compacts the knowledge base storage so searches stay fast. Documents are not changed.')
    }
    app.unmount()
  })
})
