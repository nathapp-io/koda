import { THREAD_PR_LIMITS } from '../common/thread-jobs';

export interface BuildThreadPrBodyInput {
  title: string;
  publisherName: string;
  slug: string;
  threadId: string;
  webPublicUrl: string | null;
  /**
   * US-011 PUBLISH-ENH-1: whether the body carries the koda thread link. koda stores no repository visibility, so
   * this is the project's own switch (`Project.threadPrKodaLink`) rather than a guess about the repo.
   */
  linkKoda: boolean;
}

const neutralize = (text: string): string => text.replace(/@/g, '@\u200B').replace(/#(?=\d)/g, '#\u200B');

/**
 * US-011: the closing keywords GitHub and GitLab act on when a following URL (or `#` reference) names an issue. A URL
 * right after one of them closes that issue when the pull request merges, which is never what a thread's title meant.
 */
const CLOSING_KEYWORDS = 'close[sd]?|fix(?:e[sd])?|resolve[sd]?';

/** `Fixes https://…`, `resolves: https://…` — the URL is the trailing token, punctuation and all. */
const CLOSING_URL_RE = new RegExp(`\\b(?:${CLOSING_KEYWORDS})\\b\\s*:?\\s*https?://\\S+`, 'gi');

/** A sentence's punctuation after the URL belongs to the sentence, not to the code span. */
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

/**
 * US-011: wraps a URL that follows a closing keyword in backticks, so the forge renders it as text instead of reading
 * it as a closing reference. Every other URL — and a keyword inside a longer word — is left alone.
 */
export function wrapClosingKeywordUrls(text: string): string {
  return text.replace(CLOSING_URL_RE, (matched) => matched.replace(/https?:\/\/\S+/, (url) => {
    const trailing = TRAILING_PUNCTUATION.exec(url)?.[0] ?? '';
    const bare = trailing ? url.slice(0, -trailing.length) : url;
    return `\`${bare}\`${trailing}`;
  }));
}

/**
 * A cut inside a wrapped URL would leave one backtick open and swallow the rest of the body as code, so the last
 * backtick of an odd pair is dropped (the truncated URL then reads as plain text).
 */
const closeOpenCodeSpan = (text: string): string => {
  const last = text.lastIndexOf('`');
  if ((text.match(/`/g) ?? []).length % 2 === 0 || last < 0) return text;
  return `${text.slice(0, last)}${text.slice(last + 1)}`;
};

export function buildThreadPrBody({ title, publisherName, slug, threadId, webPublicUrl, linkKoda }: BuildThreadPrBodyInput): string {
  const safeTitle = wrapClosingKeywordUrls(neutralize(title));
  const details = [
    `Published by ${neutralize(publisherName)}`,
    'Opened as a draft by koda from a thread.',
    ...(linkKoda && webPublicUrl ? [`${webPublicUrl}/${slug}/threads/${threadId}`] : []),
  ];
  const suffix = details.join('\n');
  const availableTitle = Math.max(0, THREAD_PR_LIMITS.maxBodyChars - suffix.length - details.length);
  return `${closeOpenCodeSpan(safeTitle.slice(0, availableTitle))}\n${suffix}`;
}
