import { describe, expect, test } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'

const breadcrumbFile = webFile('components', 'AppBreadcrumb.vue')
const nuxtLinkStub = {
  props: ['to'],
  template: '<a v-bind="$attrs" :href="to"><slot /></a>',
}

describe('AppBreadcrumb', () => {
  test('uses a mobile touch target for links and renders destination-less items as spans', () => {
    const app = mountSfc(breadcrumbFile, {
      props: { items: [{ label: 'Koda', to: '/' }, { label: 'web' }] },
      components: { NuxtLink: nuxtLinkStub },
    })
    const kodaLink = app.one('a')
    expect(kodaLink && app.textOf(kodaLink)).toBe('Koda')
    expect(app.find('a')).toHaveLength(1)
    expect(kodaLink?.props.class).toContain('inline-flex')
    expect(kodaLink?.props.class).toContain('min-h-11')
    expect(kodaLink?.props.class).toContain('items-center')
    expect(kodaLink?.props.class).toContain('sm:min-h-0')
    const webSpan = app.find('span').find((span) => app.textOf(span) === 'web')
    expect(webSpan).toBeDefined()
    expect(webSpan?.tag).toBe('span')
    app.unmount()
  })

  test('lets the last crumb shrink and wrap, so a long unbroken title stays on the page', () => {
    const app = mountSfc(breadcrumbFile, {
      props: { items: [{ label: 'Koda', to: '/' }, { label: 'web', to: '/web' }, { label: 'a'.repeat(120) }] },
      components: { NuxtLink: nuxtLinkStub },
    })
    expect(String(app.one('nav')?.props.class)).toContain('min-w-0')
    const last = app.find('span').find((span) => app.textOf(span) === 'a'.repeat(120))
    expect(String(last?.props.class)).toContain('min-w-0')
    expect(String(last?.props.class)).toContain('[overflow-wrap:anywhere]')
    for (const link of app.find('a')) expect(String(link.props.class)).not.toContain('overflow-wrap')
    app.unmount()
  })
})
