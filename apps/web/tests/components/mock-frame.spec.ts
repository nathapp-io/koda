import { describe, expect, test } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { Mounted } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'
import { buildMockSrcdoc } from '~/lib/mock-frame'

const frameFile = webFile('components', 'fleet', 'mocks', 'MockFrame.vue')
const html = '<!doctype html><section id="inner" onclick="steal()"><h2>Inside the mock</h2></section>'

const mountFrame = (width: number | 'fit' = 'fit') =>
  mountSfc(frameFile, { props: { html, width, title: 'Inbox row' }, globals: { useI18n: enI18n } })

/** The props of the first node matching `selector`; empty when there is none, so assertions fail loudly. */
const propsOf = (app: Mounted, selector: string): Record<string, unknown> => app.one(selector)?.props ?? {}
const WRAPPER = '[data-testid="mock-frame"]'

describe('MockFrame', () => {
  test('renders an iframe with sandbox exactly "allow-scripts" and the built srcdoc', () => {
    const app = mountFrame()
    const frame = propsOf(app, 'iframe')
    expect(frame.sandbox).toBe('allow-scripts')
    expect(frame.srcdoc).toBe(buildMockSrcdoc(html))
    expect(frame.referrerpolicy).toBe('no-referrer')
    for (const forbidden of ['src', 'allow', 'allowfullscreen']) expect(frame).not.toHaveProperty(forbidden)
    app.unmount()
  })

  test('never renders the mock with v-html', () => {
    const app = mountFrame()
    expect(app.find('section')).toHaveLength(0)
    expect(app.find('h2')).toHaveLength(0)
    const walk = (node: typeof app.root): boolean =>
      'innerHTML' in node.props || node.children.some(walk)
    expect(walk(app.root)).toBe(false)
    app.unmount()
  })

  test('applies the chosen width and labels the frame', () => {
    const app = mountFrame(390)
    expect(propsOf(app, WRAPPER).style).toEqual({ maxWidth: '390px' })
    expect(app.text()).toContain('Locked frame: cannot reach koda or load outside content')
    expect(propsOf(app, 'iframe').title).toBe('Inbox row')
    app.unmount()
  })

  test('uses the full width for "fit"', () => {
    const app = mountFrame('fit')
    expect(propsOf(app, WRAPPER).style).toEqual({ maxWidth: '100%' })
    app.unmount()
  })
})
