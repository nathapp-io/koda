/** Pure rules of a mock: its limits, title, slug, accepted document and text edits. */
import { cleanCommentBody } from './mock-comment-rules';

export const MOCK_LIMITS = {
  maxBytes: 524_288,
  titleMax: 120,
  noteMax: 500,
  versionsKept: 50,
  activePerThread: 200,
  maxEdits: 50,
  editTextMax: 100_000,
  // Characters of one `koda_get_mock` page. At 3 bytes each at most, a page with its fence and header lines stays
  // under the 16,384-byte cap of a tool result.
  getPageChars: 5_000,
} as const;

const SLUG_MAX = 60;
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/;
// Joiners and variation selectors change how their neighbours look and show nothing of their own.
const BLANK_TITLE = /^(?:\u200C|\u200D|\uFE0E|\uFE0F|\s)*$/u;
const DOCUMENT_START = /^\uFEFF?\s*<!doctype html/i;
// With the u flag a paired surrogate is one code point, so only a lone one matches.
const LONE_SURROGATE = /\p{Surrogate}/u;
const OUTSIDE_REF = /(?:src|href)\s*=\s*["']?https?:\/\/|url\(\s*["']?https?:\/\/|@import\s+["']https?:\/\//gi;

export type MockHtmlCheck =
  | { ok: true; bytes: number; outsideRefs: number }
  | { ok: false; reason: 'too_large' | 'not_text' | 'not_html' };

export interface MockEdit {
  oldText: string;
  newText: string;
}

export type MockEditResult =
  | { ok: true; html: string }
  | { ok: false; index: number; reason: 'not_found' | 'not_unique' | 'empty' };

/** A title as a person renames a mock: one line of 1 to `titleMax` characters that shows something. */
export function cleanMockTitle(raw: string): { ok: true; title: string } | { ok: false } {
  // Looked for first: the filter below would silently drop some of the line breaks.
  if (LINE_BREAK.test(raw.trim())) return { ok: false };
  const title = cleanCommentBody(raw).trim();
  if (BLANK_TITLE.test(title) || title.length > MOCK_LIMITS.titleMax) return { ok: false };
  return { ok: true, title };
}

export function mockSlug(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-/, '')
    .slice(0, SLUG_MAX)
    .replace(/-$/, '');
  return slug || 'mock';
}

export function checkMockHtml(html: string): MockHtmlCheck {
  if (LONE_SURROGATE.test(html)) return { ok: false, reason: 'not_text' };
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > MOCK_LIMITS.maxBytes) return { ok: false, reason: 'too_large' };
  if (!DOCUMENT_START.test(html)) return { ok: false, reason: 'not_html' };
  return { ok: true, bytes, outsideRefs: html.match(OUTSIDE_REF)?.length ?? 0 };
}

export function applyMockEdits(html: string, edits: readonly MockEdit[]): MockEditResult {
  let result = html;
  for (const [index, { oldText, newText }] of edits.entries()) {
    if (oldText === '') return { ok: false, index, reason: 'empty' };
    const at = result.indexOf(oldText);
    if (at === -1) return { ok: false, index, reason: 'not_found' };
    if (result.indexOf(oldText, at + 1) !== -1) return { ok: false, index, reason: 'not_unique' };
    result = result.slice(0, at) + newText + result.slice(at + oldText.length);
  }
  return { ok: true, html: result };
}

/**
 * The versions to expire so that `keep` remain, oldest first. The newest version and the protected ones (those
 * with an open comment, and the approved one) are never chosen, so more than `keep` stay when too few others are left. `unexpired` is newest first.
 */
export function prunableVersions<T extends { version: number }>(
  unexpired: readonly T[],
  keep: number,
  protectedVersions: ReadonlySet<number>,
): T[] {
  const excess = Math.max(unexpired.length - keep, 0);
  return unexpired.slice(1).filter((row) => !protectedVersions.has(row.version)).reverse().slice(0, excess);
}
