import { afterEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'
import { flowStatusShortKey } from '~/lib/thread-flow-status'
import type { ThreadFlowStatus } from '~/lib/thread-flow-status'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const file = webFile('components', 'fleet', 'threads', 'ThreadFlowStrip.vue')
const status = (over: Partial<ThreadFlowStatus> = {}): ThreadFlowStatus => ({
  flowId: 'f1', repoId: 'r1', feature: 'feature', kind: 'running',
  stages: [
    { stage: 'SPEC_REVIEW', state: 'done' }, { stage: 'PLAN', state: 'current' },
    { stage: 'RUN', state: 'pending' }, { stage: 'REVIEW', state: 'pending' },
  ],
  nextStage: 'RUN', currentStep: 'PLAN', currentJobId: 'j1', stepStartedAt: null,
  spentUsd: '0.04', costCapUsd: '1.00', stopReason: null, stopDetail: null,
  prNumber: null, questionCount: 0, liveCount: 1, endedAt: null, retryJobId: null, retryBlocked: null, ...over,
})
const mount = (value: ThreadFlowStatus | null, slug = 'acme', retry?: object) => mountSfc(file, {
  components: { Button: { inheritAttrs: false, props: ['variant', 'size'], template: `<button v-bind="$attrs" :data-variant="variant || 'default'" :data-size="size"><slot /></button>` }, NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } }, globals: { ...Vue, useI18n: () => enI18n() }, props: { slug, status: value, retry },
})
const stageChips = (app: ReturnType<typeof mount>) => app.find('[data-testid="thread-flow-stage"]')
const stageClass = (chip: { props: Record<string, unknown> }) => String(chip.props.class)

afterEach(() => jest.useRealTimers())

describe('ThreadFlowStrip (US-004)', () => {
  test('AC-1: null status renders no strip', () => {
    const app = mount(null)
    expect(app.one('[data-testid="thread-flow-strip"]')).toBeUndefined()
    app.unmount()
  })
  test('AC-2: running PLAN renders its translated label', () => {
    const app = mount(status())
    expect(app.text()).toContain('Plan running — nothing needed from you')
    app.unmount()
  })
  test('AC-3: running status says nothing is needed', () => {
    const app = mount(status())
    expect(app.text()).toContain('nothing needed from you')
    app.unmount()
  })
  test('AC-4: next RUN stage is translated', () => {
    const app = mount(status())
    expect(app.text()).toContain('next: Run')
    app.unmount()
  })
  test('AC-5: current job links to its project fleet job', () => {
    const app = mount(status())
    expect(app.find('a').some(link => link.props.href === '/acme/fleet/jobs/j1')).toBe(true)
    app.unmount()
  })
  test('AC-6: no current job has no job link', () => {
    const app = mount(status({ currentJobId: null }))
    expect(app.find('a').some(link => String(link.props.href).includes('/fleet/jobs/'))).toBe(false)
    app.unmount()
  })
  test('AC-7/AC-8: elapsed time updates every ten seconds', async () => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:01:10Z'), doNotFake: ['setImmediate'] })
    const app = mount(status({ stepStartedAt: '2026-01-01T00:00:00Z' }))
    expect(app.text()).toContain('1m 10s')
    await jest.advanceTimersByTimeAsync(10_000)
    expect(app.text()).toContain('1m 20s')
    app.unmount()
  })
  test('AC-9: needs status names the question count', () => {
    const app = mount(status({ kind: 'needs', questionCount: 2 }))
    expect(app.text()).toContain('2')
    expect(app.text()).toContain('question')
    app.unmount()
  })
  test('AC-10: Go to it emits needs-you', () => {
    const app = mount(status({ kind: 'needs', questionCount: 2 }))
    const button = app.find('button').find(node => app.textOf(node).includes('Go to it'))
    expect(button).toBeDefined()
    ;(button?.props.onClick as (() => void) | undefined)?.()
    expect(app.emitted('needs-you')).toHaveLength(1)
    app.unmount()
  })
  test('AC-11: waiting merge links to the flow', () => {
    const app = mount(status({ kind: 'waiting_merge' }))
    expect(app.find('a').some(link => link.props.href === '/acme/flows/f1')).toBe(true)
    app.unmount()
  })
  test('US-004 AC-4/AC-5/AC-6: approval status shows waiting copy and request-specific link', () => {
    const app = mount(status({ kind: 'approval', approvalRequestId: 'ask1', currentStep: null, nextStage: null,
      stages: [
        { stage: 'SPEC_REVIEW', state: 'pending' }, { stage: 'PLAN', state: 'pending' },
        { stage: 'RUN', state: 'pending' }, { stage: 'REVIEW', state: 'pending' },
      ] }), 'web')
    expect(app.text()).toContain('Waiting for approval to start')
    expect(app.text()).not.toContain('nothing needed from you')
    const link = app.find('[data-testid="thread-flow-open-approval"]')[0]
    expect(link?.props.href).toBe('/web/approvals?id=ask1')
    expect(link === undefined ? '' : app.textOf(link)).toBe('Open approval')
    app.unmount()
  })

  test('AC-16: missing step start renders no elapsed time', () => {
    const app = mount(status({ stepStartedAt: null }))
    expect(app.one('[data-testid="thread-flow-elapsed"]')).toBeUndefined()
    app.unmount()
  })
})

describe('ThreadFlowStrip retry of a failed step', () => {
  const failed = (over: Partial<ThreadFlowStatus> = {}) => status({ kind: 'stopped', stopReason: 'step_failed', retryJobId: 'j1', ...over })
  const can = { allowed: true, busy: false, held: false, requestId: null }
  const labels = (app: ReturnType<typeof mount>) => app.find('button').map(node => app.textOf(node))

  test('offers the step before a new flow, and names the job', () => {
    const app = mount(failed(), 'acme', can)
    expect(labels(app)).toEqual(['Retry step', 'Start again'])
    ;(app.find('button')[0]?.props.onClick as () => void)()
    expect(app.emitted('retry-step')).toHaveLength(1)
    app.unmount()
  })
  test('is absent without the permission, with no reason line', () => {
    for (const over of [{}, { retryJobId: null, retryBlocked: 'job_gone' as const }]) {
      const app = mount(failed(over), 'acme', { ...can, allowed: false })
      expect(labels(app)).toEqual(['Start again'])
      expect(app.one('[data-testid="flow-retry-blocked"]')).toBeUndefined()
      app.unmount()
    }
  })
  test('says why a failed step cannot be retried', () => {
    const app = mount(failed({ retryJobId: null, retryBlocked: 'several_features' }), 'acme', can)
    expect(labels(app)).toEqual(['Start again'])
    expect(app.text()).toContain('A flow with several features cannot retry a step. Start it again.')
    app.unmount()
  })
  test('a flow stopped for another reason has neither', () => {
    const app = mount(status({ kind: 'stopped', stopReason: 'human_stop' }), 'acme', can)
    expect(labels(app)).toEqual(['Start again'])
    expect(app.one('[data-testid="flow-retry-blocked"]')).toBeUndefined()
    app.unmount()
  })
  test('is disabled while the request is on its way', () => {
    const app = mount(failed(), 'acme', { ...can, busy: true })
    expect(app.find('button')[0]?.props.disabled).toBe(true)
    app.unmount()
  })
  test('a request that waits for approval replaces the button with its link', () => {
    const app = mount(failed(), 'acme', { ...can, held: true, requestId: 'ask-1' })
    expect(labels(app)).toEqual(['Start again'])
    expect(app.text()).toContain('Waiting for approval to retry')
    expect(app.one('[data-testid="flow-retry-approval"]')?.props.href).toBe('/acme/approvals?id=ask-1')
    app.unmount()
  })
})

describe('ThreadFlowStrip actions look like what they are', () => {
  const variants = (app: ReturnType<typeof mount>) => app.find('button').map(node => [app.textOf(node), node.props['data-variant'], node.props['data-size']])
  test('the way on is the filled button, a new flow the outlined one', () => {
    const app = mount(status({ kind: 'stopped', stopReason: 'step_failed', retryJobId: 'j1' }), 'acme', { allowed: true, busy: false, held: false, requestId: null })
    expect(variants(app)).toEqual([['Retry step', 'default', 'sm'], ['Start again', 'outline', 'sm']])
    app.unmount()
  })
  test('a question to answer is the filled button, the other flows the outlined one', () => {
    const app = mount(status({ kind: 'needs', questionCount: 1, liveCount: 3 }))
    expect(variants(app).map(([, variant, size]) => [variant, size])).toEqual([['default', 'sm'], ['outline', 'sm']])
    app.unmount()
  })
  test('links are coloured and underlined', () => {
    for (const over of [{}, { kind: 'stopped' }, { kind: 'done' }, { kind: 'approval', approvalRequestId: 'a1' }] as const) {
      const app = mount(status(over))
      const links = app.find('a')
      expect(links).toHaveLength(1)
      expect(String(links[0]?.props.class)).toMatch(/text-link.*underline/)
      app.unmount()
    }
  })
})

describe('ThreadFlowStrip stage states (US-002)', () => {
  test('AC-1: PLAN stages expose ordered states', () => {
    const app = mount(status())
    expect(app.find('[data-testid="thread-flow-stage"]').map(chip => chip.props['data-state'])).toEqual(['done', 'current', 'pending', 'pending'])
    app.unmount()
  })
  test('AC-2: current stage uses primary filled styling', () => {
    const app = mount(status())
    const chip = stageChips(app).find(item => item.props['data-state'] === 'current')
    expect(chip).toBeDefined()
    if (chip !== undefined) {
      expect(stageClass(chip)).toContain('bg-primary')
      expect(stageClass(chip)).toContain('text-primary-foreground')
    }
    app.unmount()
  })
  test('AC-3: done stage uses muted background', () => {
    const app = mount(status())
    const chip = stageChips(app).find(item => item.props['data-state'] === 'done')
    expect(chip).toBeDefined()
    if (chip !== undefined) expect(stageClass(chip)).toContain('bg-muted')
    app.unmount()
  })
  test('AC-4: pending stages use dashed borders', () => {
    const app = mount(status())
    const chips = stageChips(app).filter(chip => chip.props['data-state'] === 'pending')
    expect(chips).toHaveLength(2)
    expect(chips.every(chip => stageClass(chip).includes('border-dashed'))).toBe(true)
    app.unmount()
  })
  test('AC-5: failed stage uses rejected status text', () => {
    const app = mount(status({ kind: 'stopped', stages: [
      { stage: 'SPEC_REVIEW', state: 'failed' }, { stage: 'PLAN', state: 'pending' },
      { stage: 'RUN', state: 'pending' }, { stage: 'REVIEW', state: 'pending' },
    ] }))
    const chip = stageChips(app)[0]
    expect(chip?.props['data-state']).toBe('failed')
    if (chip !== undefined) expect(stageClass(chip)).toContain('text-status-rejected')
    app.unmount()
  })
  test('AC-6: waiting stage uses outline link styling', () => {
    const app = mount(status({ kind: 'waiting_merge', stages: [
      { stage: 'SPEC_REVIEW', state: 'done' }, { stage: 'PLAN', state: 'done' },
      { stage: 'RUN', state: 'done' }, { stage: 'REVIEW', state: 'waiting' },
    ] }))
    const chip = stageChips(app).find(item => item.props['data-state'] === 'waiting')
    expect(chip).toBeDefined()
    if (chip !== undefined) {
      expect(stageClass(chip)).toContain('text-link')
      expect(stageClass(chip)).not.toContain('bg-primary')
    }
    app.unmount()
  })
  test('AC-7: current stage includes localized screen-reader state', () => {
    const app = mount(status())
    const chip = stageChips(app).find(item => item.props['data-state'] === 'current')
    const hiddenState = chip === undefined ? undefined : app.find('[class="sr-only"]', chip)[0]
    expect(hiddenState).toBeDefined()
    if (hiddenState !== undefined) expect(app.textOf(hiddenState)).toBe('current step')
    app.unmount()
  })
  test('AC-8: stages are a list of listitems', () => {
    const app = mount(status())
    const row = app.find('div').find(node => node.props['aria-label'] === 'Flow stages')
    expect(row?.props.role).toBe('list')
    expect(app.find('[data-testid="thread-flow-stage"]').every(chip => chip.props.role === 'listitem')).toBe(true)
    app.unmount()
  })
  test('AC-9: English stage state labels match the contract', () => {
    type Locale = { fleet: { threads: { flowStrip: { stageState: Record<string, string> } } } }
    const en = JSON.parse(readFileSync(join(__dirname, '../../i18n/locales/en.json'), 'utf8')) as Locale
    expect(en.fleet.threads.flowStrip.stageState).toEqual({ done: 'done', current: 'current step', pending: 'not started', failed: 'stopped here', waiting: 'waiting' })
  })
  test('AC-10: Chinese stage state labels are translated and non-empty', () => {
    type Locale = { fleet: { threads: { flowStrip: { stageState: Record<string, string> } } } }
    const en = JSON.parse(readFileSync(join(__dirname, '../../i18n/locales/en.json'), 'utf8')) as Locale
    const zh = JSON.parse(readFileSync(join(__dirname, '../../i18n/locales/zh.json'), 'utf8')) as Locale
    for (const key of ['done', 'current', 'pending', 'failed', 'waiting']) {
      expect(zh.fleet.threads.flowStrip.stageState[key]).toBeTruthy()
      expect(zh.fleet.threads.flowStrip.stageState[key]).not.toBe(en.fleet.threads.flowStrip.stageState[key])
    }
  })
})

describe('ThreadFlowStrip (US-005)', () => {
  test('AC-1: stopped status renders translated stop reason', () => {
    const app = mount(status({ kind: 'stopped', stopReason: 'step_failed' }))
    expect(app.text()).toContain('Step failed')
    app.unmount()
  })
  test('AC-2: stopped status names its translated current stage', () => {
    const app = mount(status({ kind: 'stopped', currentStep: 'SPEC_REVIEW' }))
    expect(app.text()).toContain('Stopped at Spec review')
    app.unmount()
  })
  test('AC-3: stop detail is truncated to 160 characters plus ellipsis', () => {
    const detail = 'x'.repeat(300)
    const app = mount(status({ kind: 'stopped', stopDetail: detail }))
    expect(app.text()).toContain(`${'x'.repeat(160)}…`)
    expect(app.text()).not.toContain('x'.repeat(161))
    app.unmount()
  })
  test('AC-4: stopped flow has a Details link', () => {
    const app = mount(status({ kind: 'stopped' }))
    expect(app.find('a').some(link => link.props.href === '/acme/flows/f1' && app.textOf(link).includes('Details'))).toBe(true)
    app.unmount()
  })
  test('AC-5: Start again emits flow and repo ids', () => {
    const app = mount(status({ kind: 'stopped' }))
    const button = app.find('button').find(node => app.textOf(node).includes('Start again'))
    expect(button).toBeDefined()
    ;(button?.props.onClick as (() => void) | undefined)?.()
    expect(app.emitted('start-again')).toEqual([[{ flowId: 'f1', repoId: 'r1' }]])
    app.unmount()
  })
  test('AC-6: done status names ready PR', () => {
    const app = mount(status({ kind: 'done', prNumber: 8 }))
    expect(app.text()).toContain('Done — PR #8 ready')
    app.unmount()
  })
  test('AC-7: done status without PR renders plain Done', () => {
    const app = mount(status({ kind: 'done', prNumber: null }))
    expect(app.text()).toContain('Done')
    expect(app.text()).not.toContain('PR #')
    app.unmount()
  })
  test('AC-8: multiple live flows show additional count', () => {
    const app = mount(status({ liveCount: 3 }))
    expect(app.find('button').some(button => app.textOf(button) === '+2 more')).toBe(true)
    app.unmount()
  })
  test('AC-9: additional flow button emits open-flow-tab', () => {
    const app = mount(status({ liveCount: 3 }))
    const button = app.find('button').find(node => app.textOf(node) === '+2 more')
    expect(button).toBeDefined()
    ;(button?.props.onClick as (() => void) | undefined)?.()
    expect(app.emitted('open-flow-tab')).toHaveLength(1)
    app.unmount()
  })
  test('AC-10: short status key names stopped', () => {
    expect(flowStatusShortKey('stopped')).toBe('fleet.threads.flowStrip.short.stopped')
  })
  test('AC-11: flow strip English keys all have non-empty Chinese values', () => {
    type Locale = { fleet: { threads: { flowStrip: Record<string, string | Record<string, string>> } } }
    const en = JSON.parse(readFileSync(join(__dirname, '../../i18n/locales/en.json'), 'utf8')) as Locale
    const zh = JSON.parse(readFileSync(join(__dirname, '../../i18n/locales/zh.json'), 'utf8')) as Locale
    const assertNonEmptyParity = (english: Record<string, string | Record<string, string>>, chinese: Record<string, string | Record<string, string>>) => {
      for (const [key, value] of Object.entries(english)) {
        const translated = chinese[key]
        expect(translated).toBeDefined()
        if (typeof value === 'string') {
          expect(typeof translated).toBe('string')
          expect(translated).not.toBe('')
        } else {
          expect(typeof translated).toBe('object')
          if (typeof translated === 'object') assertNonEmptyParity(value, translated)
        }
      }
    }
    assertNonEmptyParity(en.fleet.threads.flowStrip, zh.fleet.threads.flowStrip)
  })
  test('US-004 AC-11/AC-12: approval locale keys have exact English and distinct Chinese copy', () => {
    type Tree = Record<string, unknown>
    const root = join(__dirname, '../../i18n/locales')
    const en = JSON.parse(readFileSync(join(root, 'en.json'), 'utf8')) as Tree
    const zh = JSON.parse(readFileSync(join(root, 'zh.json'), 'utf8')) as Tree
    const at = (tree: Tree, path: string): unknown => path.split('.').reduce<unknown>((node, part) => (node as Tree | undefined)?.[part], tree)
    expect(at(en, 'fleet.threads.flowStrip.short.approval')).toBe('Flow waiting for approval')
    for (const path of ['fleet.threads.flowStrip.approval', 'fleet.threads.flowStrip.openApproval', 'fleet.threads.flowStrip.short.approval', 'fleet.threads.needsYou.flowApproval']) {
      const english = at(en, path)
      const chinese = at(zh, path)
      expect(typeof chinese).toBe('string')
      expect(String(chinese).trim()).not.toBe('')
      expect(chinese).not.toBe(english)
    }
  })

  test('AC-12: running status without a current step renders starting without next stage', () => {
    const app = mount(status({ currentStep: null, nextStage: 'RUN' }))
    expect(app.text()).toContain('Starting — nothing needed from you')
    expect(app.text()).not.toContain('next:')
    app.unmount()
  })
  test('AC-13: stopped status without a current step renders plain stopped text', () => {
    const app = mount(status({ kind: 'stopped', currentStep: null }))
    expect(app.text()).toContain('Stopped')
    expect(app.text()).not.toContain('Stopped at')
    app.unmount()
  })
  test('AC-14: running PLAN retains translated step label', () => {
    const app = mount(status())
    expect(app.text()).toContain('Plan running')
    app.unmount()
  })
  test('AC-15: running PLAN has four stage labels and PLAN is current', () => {
    const app = mount(status())
    const stageLabels = app.find('span').filter(stage => String(stage.props.class).includes('rounded-full'))
    expect(stageLabels).toHaveLength(4)
    const current = stageLabels.find(stage => stage.props['aria-current'] === 'step')
    expect(current).toBeDefined()
    const currentLabel = current === undefined ? undefined : app.find('[data-testid="thread-flow-stage-label"]', current)[0]
    expect(currentLabel).toBeDefined()
    if (currentLabel !== undefined) expect(app.textOf(currentLabel)).toBe('Plan')
    app.unmount()
  })
  test('AC-16: flow cost renders spent and cap', () => {
    const app = mount(status({ costCapUsd: '10' }))
    expect(app.text()).toContain('Flow $0.04 / $10')
    app.unmount()
  })
  test('B12: the stage group accessible name is translated', () => {
    const app = mount(status())
    const group = app.find('div').find(node => String(node.props.class ?? '').includes('mb-2'))
    expect(group?.props['aria-label']).toBe(enI18n().t('fleet.threads.flowStrip.stages'))
    expect(group?.props['aria-label']).toBe('Flow stages')
    app.unmount()

    type Tree = Record<string, unknown>
    const zh = JSON.parse(readFileSync(join(__dirname, '../../i18n/locales/zh.json'), 'utf8')) as Tree
    const zhT = (key: string): string =>
      key.split('.').reduce<unknown>((node, part) => (node as Tree | undefined)?.[part], zh) as string
    const zhApp = mountSfc(file, {
      components: { Button: { inheritAttrs: false, props: ['variant', 'size'], template: `<button v-bind="$attrs" :data-variant="variant || 'default'" :data-size="size"><slot /></button>` }, NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } },
      globals: { ...Vue, useI18n: () => ({ t: zhT }) },
      props: { slug: 'acme', status: status() },
    })
    const zhGroup = zhApp.find('div').find(node => String(node.props.class ?? '').includes('mb-2'))
    expect(zhGroup?.props['aria-label']).toBe('流程阶段')
    expect(zhGroup?.props['aria-label']).not.toBe('Flow stages')
    zhApp.unmount()
  })
})
