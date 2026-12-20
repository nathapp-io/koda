export type SystemNoteView =
  | { kind: 'flow_started'; flowId: string; feature: string }
  | { kind: 'flow_step'; flowId: string; feature: string; step: string; jobId: string }
  | { kind: 'flow_stopped'; flowId: string; feature: string; reason: string; detail: string | null }
  | { kind: 'flow_completed'; flowId: string; feature: string; prNumber: number | null }
  | { kind: 'flow_feature_ready'; flowId: string; feature: string; prNumber: number | null }
  | { kind: 'flow_waiting_merge'; flowId: string }
  | { kind: 'flow_questions'; flowId: string; feature: string; step: string; count: number }
  | { kind: 'request_done'; requestId: string; tool: string; result: string }

const capture = (match: RegExpExecArray, index: number): string => match[index] ?? ''

/** Parse English, agent-facing flow and executed-action notes into displayable data. */
export function parseSystemNote(content: string): SystemNoteView | null {
  let match = /^Flow (.+?) \((.+?)\) started\.$/.exec(content)
  if (match) return { kind: 'flow_started', flowId: capture(match, 1), feature: capture(match, 2) }

  match = /^Flow (.+?) \((.+?)\): step (.+?) started, job (.+?)\.$/.exec(content)
  if (match) return { kind: 'flow_step', flowId: capture(match, 1), feature: capture(match, 2), step: capture(match, 3), jobId: capture(match, 4) }

  match = /^Flow (.+?) \((.+?)\) stopped: (.+?), detail ("(?:\\.|[^"\\])*")$/.exec(content)
  if (match) {
    try {
      const detail: unknown = JSON.parse(capture(match, 4))
      if (typeof detail !== 'string') return null
      return { kind: 'flow_stopped', flowId: capture(match, 1), feature: capture(match, 2), reason: capture(match, 3), detail }
    } catch {
      return null
    }
  }

  match = /^Flow (.+?) \((.+?)\) stopped: ([^,]+)$/.exec(content)
  if (match) return { kind: 'flow_stopped', flowId: capture(match, 1), feature: capture(match, 2), reason: capture(match, 3), detail: null }

  match = /^Flow (.+?) \((.+?)\) completed\.(?: PR #(\d+)\.)?$/.exec(content)
  if (match) return { kind: 'flow_completed', flowId: capture(match, 1), feature: capture(match, 2), prNumber: match[3] === undefined ? null : Number(match[3]) }

  match = /^Flow (.+?): feature (.+?) is ready(?: \(PR #(\d+)\))?\.$/.exec(content)
  if (match) return { kind: 'flow_feature_ready', flowId: capture(match, 1), feature: capture(match, 2), prNumber: match[3] === undefined ? null : Number(match[3]) }

  match = /^Flow (.+?) is waiting for its pull requests to be merged\.$/.exec(content)
  if (match) return { kind: 'flow_waiting_merge', flowId: capture(match, 1) }

  match = /^Flow (.+?) \((.+?)\) is waiting for an answer at (.+?): (\d+) question\(s\)\. Answer them on the flow page\.$/.exec(content)
  if (match) return { kind: 'flow_questions', flowId: capture(match, 1), feature: capture(match, 2), step: capture(match, 3), count: Number(capture(match, 4)) }

  match = /^Action (.+?) \((.+?)\) was approved and done: ([\s\S]*)$/.exec(content)
  if (match) return { kind: 'request_done', requestId: capture(match, 1), tool: capture(match, 2), result: capture(match, 3) }

  return null
}
