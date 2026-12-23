/**
 * mock-publish: the set of approved mocks one worktree of a thread gets (`mocksForWorktree`) and its digest. Pure (no I/O). The protocol package ships the
 * shape only to the API (`import type`), so the digest is computed here.
 */
import { createHash } from 'node:crypto';
import type { ThreadMockRef, ThreadMockSet } from '@nathapp/fleet-protocol';

/** sha256 of the UTF-8 text of one `<slug> TAB <sha256> LF` line per mock. */
function digestOf(mocks: readonly ThreadMockRef[]): string {
  const text = mocks.map((mock) => `${mock.slug}\t${mock.sha256}\n`).join('');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The digest of the set with no mocks: the digest of the empty text. */
export const EMPTY_MOCK_SET_SHA256 = digestOf([]);

/** The mocks sorted by slug (code-unit order), with the digest that identifies the set. */
export function mockSetOf(mocks: readonly ThreadMockRef[]): ThreadMockSet {
  const refs = mocks
    .map(({ id, slug, version, sha256, bytes }) => ({ id, slug, version, sha256, bytes }))
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return { sha256: digestOf(refs), mocks: refs };
}

/**
 * Whether the `current` set still has to reach a worktree: it is neither the set the worktree's last publish wrote
 * (none yet reads as the empty set) nor the set a publish chose to leave out.
 */
export function mocksAhead(
  current: string,
  worktree: { publishedMockSetSha256: string | null; mockSkipSetSha256: string | null },
): boolean {
  return current !== (worktree.publishedMockSetSha256 ?? EMPTY_MOCK_SET_SHA256) && current !== worktree.mockSkipSetSha256;
}
