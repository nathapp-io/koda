/**
 * mock-publish: the approved mocks a thread publish writes into the repository. Pure (no I/O). The runner checks the
 * set and writes the files with these rules; the API imports the types only and mirrors the rules it needs.
 */
import { THREAD_DOC_LIMITS, isBadThreadPathSegment } from './thread-doc-paths';

/** One approved mock version. `sha256` and `bytes` describe the HTML file. */
export interface ThreadMockRef { id: string; slug: string; version: number; sha256: string; bytes: number }

/** The mocks of one publish. `sha256` identifies the set. */
export interface ThreadMockSet { sha256: string; mocks: ThreadMockRef[] }

export const THREAD_MOCK_LIMITS = { maxMocks: 200, maxFileBytes: 524_288, slugMaxChars: 60 } as const;

/** Why a publish left the mocks out. */
export type ThreadMockSkipReason = 'unsupported' | 'fetch_failed' | 'checksum_mismatch' | 'unsafe_path' | 'not_committed' | 'too_many_paths' | 'write_failed';

/** What the API's `mockSlug` and its `-2`, `-3` suffixes can produce: runs of a-z and 0-9 joined by single hyphens. */
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REF_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_VERSION = 2_147_483_647;

export function isThreadMockSlug(value: unknown): value is string {
  return typeof value === 'string' && value.length <= THREAD_MOCK_LIMITS.slugMaxChars && SLUG_RE.test(value);
}

/** Where a mock is written. It validates nothing: check the result with `isThreadMockPath`. */
export function threadMockPath(feature: string, slug: string): string {
  return `.nax/features/${feature}/mocks/${slug}.html`;
}

/** True when `path` is exactly `.nax/features/<feature>/mocks/<slug>.html` for the thread's `feature`. */
export function isThreadMockPath(path: string, feature: string): boolean {
  if (typeof path !== 'string' || path.length > THREAD_DOC_LIMITS.maxPathChars || isBadThreadPathSegment(feature)) return false;
  const parts = path.split('/');
  if (parts.length !== 5) return false;
  const [root, features, owner, mocks, file] = parts;
  if (root !== '.nax' || features !== 'features' || owner !== feature || mocks !== 'mocks') return false;
  return file.endsWith('.html') && isThreadMockSlug(file.slice(0, -'.html'.length));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_RE.test(value);
}

function isIntegerIn(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;
}

function parseRef(value: unknown): ThreadMockRef | null {
  if (!isRecord(value)) return null;
  const { id, slug, version, sha256, bytes } = value;
  if (typeof id !== 'string' || !REF_ID_RE.test(id) || !isThreadMockSlug(slug)) return null;
  if (!isIntegerIn(version, MAX_VERSION) || !isSha256(sha256) || !isIntegerIn(bytes, THREAD_MOCK_LIMITS.maxFileBytes)) return null;
  return { id, slug, version, sha256, bytes };
}

/** The set as received over the wire, without unknown keys, or null when any part of it is not valid. */
export function parseThreadMockSet(value: unknown): ThreadMockSet | null {
  if (!isRecord(value)) return null;
  const { sha256, mocks } = value;
  if (!isSha256(sha256) || !Array.isArray(mocks) || mocks.length > THREAD_MOCK_LIMITS.maxMocks) return null;
  const refs = Array.from(mocks, parseRef);
  if (!refs.every((ref): ref is ThreadMockRef => ref !== null)) return null;
  const unique = (key: 'id' | 'slug') => new Set(refs.map((ref) => ref[key])).size === refs.length;
  return unique('id') && unique('slug') ? { sha256, mocks: refs } : null;
}
