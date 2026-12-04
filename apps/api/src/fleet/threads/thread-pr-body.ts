import { THREAD_PR_LIMITS } from '../common/thread-jobs';

export interface BuildThreadPrBodyInput {
  title: string;
  publisherName: string;
  slug: string;
  threadId: string;
  webPublicUrl: string | null;
}

const neutralize = (text: string): string => text.replace(/@/g, '@\u200B').replace(/#(?=\d)/g, '#\u200B');

export function buildThreadPrBody({ title, publisherName, slug, threadId, webPublicUrl }: BuildThreadPrBodyInput): string {
  const safeTitle = neutralize(title);
  const details = [
    `Published by ${neutralize(publisherName)}`,
    'Opened as a draft by koda from a thread.',
    ...(webPublicUrl ? [`${webPublicUrl}/${slug}/threads/${threadId}`] : []),
  ];
  const suffix = details.join('\n');
  const availableTitle = Math.max(0, THREAD_PR_LIMITS.maxBodyChars - suffix.length - details.length);
  return `${safeTitle.slice(0, availableTitle)}\n${suffix}`;
}
