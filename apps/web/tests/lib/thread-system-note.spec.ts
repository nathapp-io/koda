import { parseSystemNote } from '~/lib/thread-system-note'

describe('parseSystemNote', () => {
  it("AC-1: parses a flow started note", () => {
    expect(parseSystemNote('Flow f1 (feat-a) started.')).toEqual({ kind: 'flow_started', flowId: 'f1', feature: 'feat-a' })
  })

  it("AC-2: parses a flow step note", () => {
    expect(parseSystemNote('Flow f1 (feat-a): step SPEC_REVIEW started, job j1.')).toEqual({ kind: 'flow_step', flowId: 'f1', feature: 'feat-a', step: 'SPEC_REVIEW', jobId: 'j1' })
  })

  it('AC-3: decodes JSON-quoted stop detail', () => {
    expect(parseSystemNote('Flow f1 (feat-a) stopped: step_failed, detail "agent \\"Explore\\" not found"')).toEqual({ kind: 'flow_stopped', flowId: 'f1', feature: 'feat-a', reason: 'step_failed', detail: 'agent "Explore" not found' })
  })

  it('AC-4: parses a stopped note without detail', () => {
    expect(parseSystemNote('Flow f1 (feat-a) stopped: human_stop')).toEqual({ kind: 'flow_stopped', flowId: 'f1', feature: 'feat-a', reason: 'human_stop', detail: null })
  })

  it('AC-5: rejects malformed JSON-quoted stop detail', () => {
    expect(parseSystemNote('Flow f1 (feat-a) stopped: step_failed, detail "unterminated')).toBeNull()
  })

  it('AC-6: parses a completed note with a PR', () => {
    expect(parseSystemNote('Flow f1 (feat-a) completed. PR #8.')).toEqual({ kind: 'flow_completed', flowId: 'f1', feature: 'feat-a', prNumber: 8 })
  })

  it('AC-7: parses a completed note without a PR', () => {
    expect(parseSystemNote('Flow f1 (feat-a) completed.')).toEqual({ kind: 'flow_completed', flowId: 'f1', feature: 'feat-a', prNumber: null })
  })

  it('AC-8: parses a feature-ready note with a PR', () => {
    expect(parseSystemNote('Flow f1: feature feat-a is ready (PR #8).')).toEqual({ kind: 'flow_feature_ready', flowId: 'f1', feature: 'feat-a', prNumber: 8 })
  })

  it('AC-9: parses a waiting-for-merge note', () => {
    expect(parseSystemNote('Flow f1 is waiting for its pull requests to be merged.')).toEqual({ kind: 'flow_waiting_merge', flowId: 'f1' })
  })

  it('AC-10: parses a flow questions note', () => {
    expect(parseSystemNote('Flow f1 (feat-a) is waiting for an answer at REVIEW: 2 question(s). Answer them on the flow page.')).toEqual({ kind: 'flow_questions', flowId: 'f1', feature: 'feat-a', step: 'REVIEW', count: 2 })
  })

  it('AC-11: parses an executed request outcome', () => {
    expect(parseSystemNote('Action r1 (koda_start_flow) was approved and done: started 1 flows: nathapp-io/pulse')).toEqual({ kind: 'request_done', requestId: 'r1', tool: 'koda_start_flow', result: 'started 1 flows: nathapp-io/pulse' })
  })

  it('AC-12: preserves an empty request result', () => {
    expect(parseSystemNote('Action r1 (koda_start_flow) was approved and done: ')).toEqual({ kind: 'request_done', requestId: 'r1', tool: 'koda_start_flow', result: '' })
  })

  it('AC-13: leaves a rejected request outcome unparsed', () => {
    expect(parseSystemNote('Action r1 (koda_start_flow) was rejected.')).toBeNull()
  })

  it('AC-14: returns null for unrelated text', () => {
    expect(parseSystemNote('anything else')).toBeNull()
  })

  it('accepts executed result text ending with an ellipsis', () => {
    expect(parseSystemNote('Action r1 (tool) was approved and done: result…')).toEqual({ kind: 'request_done', requestId: 'r1', tool: 'tool', result: 'result…' })
  })
})
