import { describe, test, expect } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'

// R3-5: the API's similarity tier is 'high' | 'medium' | 'low' | 'none' (apps/api/src/rag/dto/kb-result.dto.ts).
// A 'none' result used to throw while rendering, which blanked the whole search tab.
const card = webFile('components', 'KbResultCard.vue')

function mountCard(similarity: string) {
  return mountSfc(card, {
    props: {
      id: 'doc-1',
      source: 'ticket',
      sourceId: 'SB-13',
      content: 'Title: smoke',
      score: 0.5,
      similarity,
      createdAt: '2026-10-29T01:58:31.138Z',
    },
    globals: {
      ref: Vue.ref,
      computed: Vue.computed,
      onMounted: Vue.onMounted,
      useI18n: () => ({ ...enI18n(), locale: Vue.ref('en') }),
    },
  })
}

describe('KbResultCard renders every similarity tier', () => {
  test.each([
    ['high', 'High'],
    ['medium', 'Medium'],
    ['low', 'Low'],
    ['none', 'No match'],
  ])('%s shows its label and the score', (tier, label) => {
    const app = mountCard(tier)
    expect(app.text()).toContain(`${label} 0.50`)
    expect(app.text()).toContain('SB-13')
  })

  test('an unknown tier from a newer API still renders the result', () => {
    const app = mountCard('unexpected')
    expect(app.text()).toContain('SB-13')
    expect(app.text()).toContain('0.50')
  })
})
