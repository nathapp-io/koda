import { THREAD_PR_LIMITS, THREAD_PUBLICATION_LIMITS, THREAD_STREAM_LIMITS, type ThreadPublishedPr } from '@nathapp/fleet-protocol';

/**
 * Whether a `published` result line for these paths is guaranteed to fit the thread stream's line limit,
 * reserving worst-case timestamp and SHA space. A publisher calls this BEFORE it commits or moves the
 * feature ref: the event writer's own size guard runs after the commit, and can only report
 * `publish_failed` for a commit that already exists.
 */
export function publishedLineFits(
  paths: readonly string[], ignored: readonly string[], pr?: ThreadPublishedPr, repoId?: string, mocks?: boolean,
): boolean {
  const { maxPaths, maxPathChars } = THREAD_PUBLICATION_LIMITS;
  if (paths.length > maxPaths || ignored.length > maxPaths ||
    [...paths, ...ignored].some((path) => path.length < 1 || path.length > maxPathChars)) return false;
  if (pr !== undefined) {
    if (typeof pr !== 'object' || pr === null || Array.isArray(pr)) return false;
    if ('url' in pr) {
      if (Object.keys(pr).length !== 3 || typeof pr.url !== 'string' || Buffer.byteLength(pr.url, 'utf8') > THREAD_PR_LIMITS.maxUrlChars ||
        !Number.isInteger(pr.number) || pr.number < 1 || pr.number > THREAD_PR_LIMITS.maxNumber || typeof pr.created !== 'boolean') return false;
    } else {
      if (!['no_credentials', 'push_rejected', 'push_failed', 'pr_failed'].includes(pr.error) ||
        Object.keys(pr).some((key) => key !== 'error' && key !== 'detail') ||
        (pr.detail !== undefined && (typeof pr.detail !== 'string' || [...pr.detail].length < 1 || [...pr.detail].length > THREAD_PR_LIMITS.maxDetailChars))) return false;
    }
  }
  const worstCase = {
    type: 'published', at: '9999-12-31T23:59:59.999Z', sha: 'f'.repeat(64), paths, ignored, specPresent: true,
    // US-004: a spec the commit carries rides on the line as a 64-character hash, so it is reserved before the commit.
    specSha256: 'f'.repeat(64),
    ...(pr === undefined ? {} : { pr }),
    ...(repoId === undefined ? {} : { repoId }),
    // mock-publish: a sent set is echoed on the line, with the longest skip reason reserved.
    ...(mocks === true ? { mockSetSha256: 'f'.repeat(64), mockSkip: 'checksum_mismatch' } : {}),
  };
  return Buffer.byteLength(`${JSON.stringify(worstCase)}\n`, 'utf8') <= THREAD_STREAM_LIMITS.lineMaxBytes;
}

export function worstCaseThreadPr(): ThreadPublishedPr {
  const success: ThreadPublishedPr = { url: 'u'.repeat(THREAD_PR_LIMITS.maxUrlChars), number: THREAD_PR_LIMITS.maxNumber, created: true };
  const failure: ThreadPublishedPr = { error: 'pr_failed', detail: '\u0000'.repeat(THREAD_PR_LIMITS.maxDetailChars) };
  return Buffer.byteLength(JSON.stringify(success), 'utf8') >= Buffer.byteLength(JSON.stringify(failure), 'utf8') ? success : failure;
}
