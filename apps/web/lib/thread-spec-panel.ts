import { worktreeRemoved } from '~/lib/thread-handoff'
import type { ThreadDetailDto, ThreadWorktreeDto } from '~/lib/thread-types'

/**
 * thread-spec-panel-flow US-009: the pure logic of the read-only spec panel.
 *
 * A worktree's drafts live in `ThreadSpecVersion` rows (US-002/US-003) and are read through the thread's own
 * permission-scoped routes, never the forge: a thread publish does not push, so nothing serves a published spec
 * from the repository. Everything this module answers is a function of the thread and the spec text, so the panel
 * component stays a thin renderer and the rules are testable without mounting anything.
 */

/** The views of the side panel: three of the selected worktree's draft, the thread's mocks and its flows. */
export type SpecPanelTab = 'spec' | 'source' | 'changes' | 'mocks' | 'flow'

/** The tabs in the order the panel shows them. */
export const SPEC_PANEL_TABS: readonly SpecPanelTab[] = ['spec', 'source', 'changes', 'mocks', 'flow']

/**
 * One line of the draft a person may Ask about. `quote` is what the composer receives (`> ` followed by the line
 * as the spec writes it), so a heading's `## ` marker and an acceptance criterion's number survive the quote.
 */
export interface AskTarget {
  kind: 'heading' | 'criterion'
  /** The line as the draft writes it, trimmed. */
  text: string
  /** The quote the Ask button emits: `> ` followed by that line. */
  quote: string
}

/** The heading whose numbered items are the acceptance criteria a person asks about. */
const ACCEPTANCE_CRITERIA = 'Acceptance Criteria'

/** A numbered list item (`1. …`), with or without the indentation of a nested list. */
const NUMBERED_ITEM = /^\s*\d+\.\s+\S/

/**
 * A bullet list item (`-`, `*`, `+`) that starts with an `AC-<n>` label, plain or bold (`- AC-1: …`,
 * `- **AC-1**: …`): the criterion form a thread agent writes in conversation. A bullet without the label is prose.
 */
const LABELLED_BULLET = /^\s*[-*+]\s+(?:\*\*)?AC-\d+/

/** A markdown ATX heading, up to three spaces of indentation. */
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/

/** A code fence opening (` ``` ` or `~~~`), which is what keeps a `## ` inside an example from reading as a heading. */
const FENCE = /^\s*(`{3,}|~{3,})/

interface SpecLine {
  text: string
  /** True inside a fenced code block (the fence lines themselves included): never a heading, never a section end. */
  fenced: boolean
}

/** The lines of a spec, each flagged when it lies inside a fenced code block. */
function specLines(content: string): SpecLine[] {
  const lines: SpecLine[] = []
  let fence: { marker: string; length: number } | null = null
  for (const raw of content.split(/\r?\n/)) {
    const run = FENCE.exec(raw)?.[1] ?? null
    if (fence === null) {
      if (run !== null) fence = { marker: run[0], length: run.length }
      lines.push({ text: raw, fenced: run !== null })
      continue
    }
    lines.push({ text: raw, fenced: true })
    // A closing fence is that marker alone, at least as long as the one that opened the block.
    if (run !== null && run[0] === fence.marker && run.length >= fence.length && raw.trim() === run) fence = null
  }
  return lines
}

/** The level and text of a markdown heading line, or null when the line is not one. */
function headingOf(line: SpecLine): { level: number; text: string } | null {
  if (line.fenced) return null
  const match = HEADING.exec(line.text)
  return match === null ? null : { level: match[1].length, text: match[2].trim() }
}

/** A live worktree: one the cleanup pass has not removed. */
const isLive = (worktree: ThreadWorktreeDto): boolean => !worktree.removedAt

/** Whether the worktree has a stored draft the spec panel can load. */
const hasDraft = (worktree: ThreadWorktreeDto): boolean =>
  worktree.latestSpecVersion !== null && worktree.latestSpecVersion !== undefined

/**
 * The worktrees the spec panel offers: live worktrees with a stored draft or a recorded upload refusal, in the
 * thread's order. A refusal-only worktree (its first upload was refused, so nothing was stored) still has a notice
 * to show; `#695`: a removed worktree (cleanup pass) has nothing to show and is left out — the API refuses a bundle
 * naming it too. A worktree with neither a draft nor a refusal (its runner predates the upload) has nothing to show,
 * so it is left out rather than rendered as an empty panel.
 */
export function panelWorktrees(thread: Pick<ThreadDetailDto, 'worktrees'> | null | undefined): ThreadWorktreeDto[] {
  return (thread?.worktrees ?? []).filter((worktree) =>
    isLive(worktree) && (hasDraft(worktree) || worktree.specRefusal != null))
}

/**
 * The worktrees the approval bar offers: live worktrees with a stored draft only. A refusal-only worktree has no
 * stored spec to publish or bundle, so the panel shows its notice without making it approvable.
 */
export function draftWorktrees(thread: Pick<ThreadDetailDto, 'worktrees'> | null | undefined): ThreadWorktreeDto[] {
  return (thread?.worktrees ?? []).filter((worktree) => isLive(worktree) && hasDraft(worktree))
}

/** The localized refusal notice for a live worktree, or null when there is no refusal to show. */
export function specRefusalNotice(worktree: ThreadWorktreeDto): { key: string; params?: { size: number } } | null {
  const refusal = worktree.specRefusal
  if (refusal == null || worktreeRemoved(worktree)) return null

  if (refusal.reason === 'too_large') {
    return refusal.bytes == null
      ? { key: 'fleet.threads.specRefusal.tooLargeNoSize' }
      : { key: 'fleet.threads.specRefusal.tooLarge', params: { size: Math.ceil(refusal.bytes / 1024) } }
  }

  const keyByReason = {
    not_text: 'notText',
    unreadable: 'unreadable',
    hash_mismatch: 'hashMismatch',
  } as const
  return { key: `fleet.threads.specRefusal.${keyByReason[refusal.reason]}` }
}

/**
 * Whether the newest draft is unpublished. A worktree that never published anything with the newest draft is ahead
 * of the published spec too: the publish committed a different spec, or none.
 */
export function draftAhead(worktree: Pick<ThreadWorktreeDto, 'latestSpecSha256' | 'publishedSpecSha256'>): boolean {
  const latest = worktree.latestSpecSha256 ?? null
  return latest !== null && latest !== (worktree.publishedSpecSha256 ?? null)
}

/**
 * The body of the spec's `## Open Questions` section, up to the next heading of the same or a higher level — the
 * next `## ` heading, or a `# ` one — and null when the spec has no such section. The body is trimmed, so an
 * existing but empty section answers an empty string.
 */
export function openQuestions(content: string): string | null {
  const lines = specLines(content)
  const start = lines.findIndex((line) => {
    const heading = headingOf(line)
    return heading !== null && heading.level === 2 && heading.text === 'Open Questions'
  })
  if (start === -1) return null
  const body: string[] = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const heading = headingOf(lines[index])
    if (heading !== null && heading.level <= 2) break
    body.push(lines[index].text)
  }
  return body.join('\n').trim()
}

/**
 * One target per markdown heading, plus one per acceptance-criterion line (a numbered list item, or a bullet
 * labelled `AC-<n>`, under `## Acceptance Criteria`, sub-sections and all — the criteria of a feature spec sit under `### US-…` headings).
 */
export function askTargets(content: string): AskTarget[] {
  const targets: AskTarget[] = []
  let inCriteria = false
  for (const line of specLines(content)) {
    const heading = headingOf(line)
    if (heading !== null) {
      targets.push(targetOf('heading', line.text.trim()))
      // Only a level-two heading moves the acceptance-criteria section in or out.
      if (heading.level === 2) inCriteria = heading.text === ACCEPTANCE_CRITERIA
      continue
    }
    if (inCriteria && isCriterionLine(line.text)) targets.push(targetOf('criterion', line.text.trim()))
  }
  return targets
}

const isCriterionLine = (text: string): boolean => NUMBERED_ITEM.test(text) || LABELLED_BULLET.test(text)

const targetOf = (kind: AskTarget['kind'], text: string): AskTarget => ({ kind, text, quote: `> ${text}` })

/**
 * mock-publish: the worktree's approved mocks are all it has left to publish (no written files, no newer spec draft),
 * so the unpublished-work copy names the mock instead of a draft or a file count.
 */
export function onlyMocksUnpublished(worktree: ThreadWorktreeDto): boolean {
  return worktree.mocksAhead && worktree.writtenPaths.length === 0 && !draftAhead(worktree)
}
