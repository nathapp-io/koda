import { describe, expect, test } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import type { FleetFlowJobDto } from '~/lib/fleet-flows'

const component = webFile('components', 'fleet', 'flows', 'FlowStepList.vue')

const job = (over: Partial<FleetFlowJobDto> = {}): FleetFlowJobDto => ({
  id: 'j1', feature: null, step: 'review', command: 'AGENT', state: 'RUNNING', costUsd: '0.5000',
  queuedAt: '2026-01-01T00:00:00.000Z', finishedAt: null, ...over,
})

function mount(jobs: FleetFlowJobDto[]) {
  return mountSfc(component, {
    props: { slug: 'web', jobs },
    components: uiStubs,
    globals: { useI18n: () => enI18n() },
  })
}

describe('R3-29: FlowStepList renders steps as a vertical stepper', () => {
  test('one step per job, in order, each carrying its state', () => {
    const app = mount([job({ id: 'j1', state: 'RUNNING' }), job({ id: 'j2', step: 'build', state: 'COMPLETED' })])
    const steps = app.find('[data-testid="flow-step"]')
    expect(steps.map(step => step.props['data-state'])).toEqual(['RUNNING', 'COMPLETED'])
    app.unmount()
  })

  test('each step has a state dot in the status colour, not underlined text alone', () => {
    const app = mount([job({ state: 'RUNNING' })])
    const dots = app.find('span').filter(span => String(span.props.class).includes('rounded-full'))
    expect(dots).toHaveLength(1)
    expect(String(dots[0].props.class)).toContain('bg-status-active')
    app.unmount()
  })

  test('the step label links to the job page', () => {
    const app = mount([job({ id: 'j1' })])
    const targets: unknown[] = []
    const visit = (node: { props: Record<string, unknown>; children: Array<{ props: Record<string, unknown>; children: unknown[] }> }): void => {
      if (node.props.to !== undefined || node.props.href !== undefined) targets.push(node.props.to ?? node.props.href)
      node.children.forEach(visit as never)
    }
    visit(app.root as never)
    expect(targets).toEqual(['/web/fleet/jobs/j1'])
    app.unmount()
  })

  test('no jobs renders no steps', () => {
    const app = mount([])
    expect(app.find('[data-testid="flow-step"]')).toHaveLength(0)
    app.unmount()
  })
})
