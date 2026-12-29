import type { Ref } from 'vue'

/**
 * The most repository pages the mission pages walk: 20 pages of `FLEET_LIST_SIZE` (100 each, the
 * API's maximum), so the loop below always ends, even if a page wrongly reports another one.
 */
export const MAX_REPO_PAGES = 20

/** The paging `useProjectRepos` exposes: the first page, the next one, and whether one exists. */
export interface RepoPaging {
  hasMore: Ref<boolean>
  load: () => Promise<void>
  loadMore: () => Promise<void>
}

/**
 * Reads a project's repositories to the end of the list, so that a mission can target a repository
 * that is not on the first page — a thread's worktree may name one of them, and a repository that
 * was never read would be wrongly called unavailable. `load()` reads page one and each `loadMore()`
 * appends the next one while the API reports one. A page that fails throws to the caller, which then
 * presents the read as unavailable rather than as a shorter list. Past `MAX_REPO_PAGES` the rest stay
 * unread.
 */
export async function loadAllRepoPages(paging: RepoPaging): Promise<void> {
  await paging.load()
  for (let page = 1; page < MAX_REPO_PAGES && paging.hasMore.value; page += 1) {
    await paging.loadMore()
  }
}
