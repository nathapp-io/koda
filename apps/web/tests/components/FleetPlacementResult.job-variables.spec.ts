import { expect, test } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'

test('a queued job_variables misfit is worded for a person', () => {
  const app = mountSfc(webFile('components/fleet/FleetPlacementResult.vue'), {
    props: { slug: 'koda', result: { job: { id: 'run1', state: 'QUEUED' }, placement: { assigned: false, runnerId: null, misfits: [{ runnerId: 'r1', name: 'Runner', reason: 'job_variables' }] } }, runnerName: () => null },
    components: uiStubs, globals: { useI18n: () => enI18n() },
  })
  expect(app.text()).toContain('This job has secrets to deliver and the runner is too old to deliver them (upgrade the runner)')
  expect(app.text()).not.toContain('job_variables')
  app.unmount()
})
