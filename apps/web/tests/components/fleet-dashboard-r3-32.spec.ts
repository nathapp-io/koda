import { describe, expect, it } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import type { AttentionItem, DashboardRunner } from '~/lib/fleet-dashboard-types'

const { FleetAge: _ageStub, ...stubs } = uiStubs
const NOW = new Date('2026-10-05T12:00:10.000Z')
const GEN = '2026-10-05T12:00:00.000Z'
const byId = (app: ReturnType<typeof mountSfc>, id: string) => app.find(`[data-testid="${id}"]`)

const attention = (over: Partial<AttentionItem> = {}): AttentionItem => ({
  key: 'runner_unhealthy:r1', kind: 'runner_unhealthy', severity: 'warning', subjectType: 'runner', subjectId: 'r1',
  subjectName: 'wk-mac', projectSlug: null, since: null, conditions: [{ type: 'configuration' }], ...over,
})

const mountAttention = (props: Record<string, unknown>) =>
  mountSfc(webFile('components', 'fleet', 'dashboard', 'AttentionList.vue'), {
    props: { items: [attention()], generatedAt: GEN, now: NOW, scope: 'project', ...props },
    components: stubs, fleetComponents: ['FleetAge'], globals: { useI18n: () => enI18n() },
  })

const runner = (over: Partial<DashboardRunner> = {}): DashboardRunner => ({
  id: 'r1', name: 'wk-mac', os: 'darwin', arch: 'arm64', labels: [], enabled: true, online: true, lastSeenAt: '2026-10-05T11:59:50.000Z',
  capacity: 1, activeJobs: 0, naxVersion: '0.94.7', daemonVersion: '0.1.0', credentials: [], ...over,
})
const mountRunners = (runners: DashboardRunner[], attentionRunnerIds: string[] = []) =>
  mountSfc(webFile('components', 'fleet', 'dashboard', 'RunnerHealthList.vue'), {
    props: { runners, now: NOW, scope: 'project', attentionRunnerIds },
    components: stubs, fleetComponents: ['FleetAge', 'FleetDashboardCredentialDigestChips'], globals: { useI18n: () => enI18n() },
  })

describe('FleetDashboardAttentionList: configuration problem for a project viewer (R3-32)', () => {
  it('an admin viewer gets a link to the fleet admin dashboard for the detail, not a runner link', () => {
    const app = mountAttention({ adminHref: '/admin/fleet' })
    const link = byId(app, 'fleet-dashboard-attention-admin-link')
    expect(link).toHaveLength(1)
    expect(link[0].props.to).toBe('/admin/fleet')
    expect(app.textOf(link[0])).toBe('Runner details in the fleet admin dashboard')
  })

  it('a member without the admin href sees the configuration line only, as before', () => {
    const app = mountAttention({})
    expect(byId(app, 'fleet-dashboard-attention-admin-link')).toHaveLength(0)
    expect(app.textOf(byId(app, 'fleet-dashboard-attention-detail')[0])).toBe('Configuration problem (ask a fleet admin)')
  })
})

describe('FleetDashboardRunnerHealthList: capacity and attention (R3-32, R3-33)', () => {
  it('a runner with an attention item says so on its row', () => {
    const app = mountRunners([runner()], ['r1'])
    expect(app.textOf(byId(app, 'fleet-dashboard-runner-attention')[0])).toBe('Needs attention')
  })

  it('a runner with nothing to attend to shows no attention badge', () => {
    const app = mountRunners([runner()], [])
    expect(byId(app, 'fleet-dashboard-runner-attention')).toHaveLength(0)
  })

  it('an offline or disabled runner shows no capacity, only its state', () => {
    expect(byId(mountRunners([runner({ online: false })]), 'fleet-dashboard-runner-busy')).toHaveLength(0)
    expect(byId(mountRunners([runner({ enabled: false })]), 'fleet-dashboard-runner-busy')).toHaveLength(0)
    expect(byId(mountRunners([runner()]), 'fleet-dashboard-runner-busy')).toHaveLength(1)
  })
})
