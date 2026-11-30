import { describe, expect, test, jest } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile, type Mounted } from '../helpers/mount-sfc'
import { uiStubs, enI18n } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'

// R3-45: every SLO value carries its unit, and the latency cards say how many queries they rest on.
const pagePath = webFile('pages', 'admin', 'slos.vue')
const response = {
  retrievalLatency: { p50: 80, p95: 120, p99: 200, sampleCount: 1000 },
  staleHitRate: 0.05,
  provenanceCoverage: 0.9,
  leakageIncidents: 0,
  memoryGrowthRate: 2.5,
}

async function mountSlos(payload: unknown): Promise<Mounted> {
  const app = mountSfc(pagePath, {
    components: uiStubs,
    alias: { '~/composables/useApi': apiModule },
    globals: {
      ref: Vue.ref, computed: Vue.computed, onMounted: Vue.onMounted, nextTick: Vue.nextTick,
      useI18n: () => enI18n(),
      useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
      useApi: () => ({ $api: { get: async () => payload } }),
      definePageMeta: () => undefined,
    },
  })
  await new Promise(resolve => setImmediate(resolve))
  await Vue.nextTick()
  return app
}

const cardTexts = (app: Mounted): string[] => app.find('[data-testid="slo-metric-card"]').map(card => app.textOf(card))

describe('admin SLOs: units and sample context', () => {
  test('R3-45: latency is in ms, rates are percentages, counts and growth carry their units', async () => {
    const app = await mountSlos(response)
    const texts = cardTexts(app).join('\n')
    expect(texts).toContain('Retrieval latency p50')
    expect(texts).toContain('80 ms')
    expect(texts).toContain('120 ms')
    expect(texts).toContain('200 ms')
    expect(texts).toContain('1000 queries')
    expect(texts).toContain('5%')
    expect(texts).toContain('90%')
    expect(texts).toContain('0 incidents')
    expect(texts).toContain('2.5 items/day')
    app.unmount()
  })

  test('R3-45: each latency card says how many queries it is based on', async () => {
    const app = await mountSlos(response)
    const p50 = cardTexts(app).find(text => text.includes('Retrieval latency p50')) as string
    expect(p50).toContain('Based on 1000 queries')
    app.unmount()
  })

  test('R3-45: with no queries in the window the latency reads as no data, not as 0 ms', async () => {
    const app = await mountSlos({ ...response, retrievalLatency: { p50: 0, p95: 0, p99: 0, sampleCount: 0 } })
    const p50 = cardTexts(app).find(text => text.includes('Retrieval latency p50')) as string
    expect(p50).toContain('No queries in this window')
    app.unmount()
  })
})
