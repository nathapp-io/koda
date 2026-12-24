/**
 * What a spec draft declares about the UI, on its `UI impact:` line. Pure: the runner's upload stores the answer beside
 * the draft.
 */
export type SpecUiImpact = 'none' | 'changes';

/** A stored column value as the type: the columns are plain strings, so anything else reads as no line. */
export function toSpecUiImpact(value: string | null | undefined): SpecUiImpact | null {
  return value === 'none' || value === 'changes' ? value : null;
}

/** How many lines from the top of the spec may carry the line, fenced lines included. */
const WINDOW_LINES = 40;
const FENCE = /^(`{3,}|~{3,})/;
const BULLET = /^[-*] /;
const UI_IMPACT = /^ui impact:\s*(none|changes)$/i;

/**
 * The first `UI impact: none` or `UI impact: changes` line within the window and outside code fences, or null when
 * there is none. A line with any other value or with trailing text is not a match. A fence closes on a line that holds
 * only the same character, at least as many of them as opened it; one that never closes hides the rest of the text.
 * Only fences hide a line: an indented code block or an HTML comment does not.
 */
export function parseSpecUiImpact(content: string): SpecUiImpact | null {
  const lines = content.replace(/^\uFEFF/, '').split('\n').slice(0, WINDOW_LINES);
  let fence: string | null = null;
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '').trim();
    const marker = FENCE.exec(line)?.[1];
    if (fence !== null) {
      // The line is trimmed, so a bare fence line is one that is its marker and nothing else.
      if (marker === line && marker.startsWith(fence)) fence = null;
      continue;
    }
    if (marker !== undefined) {
      fence = marker;
      continue;
    }
    const value = UI_IMPACT.exec(line.replaceAll('**', '').trim().replace(BULLET, '').trim())?.[1];
    if (value !== undefined) return value.toLowerCase() as SpecUiImpact;
  }
  return null;
}
