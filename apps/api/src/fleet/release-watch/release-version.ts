/**
 * Version numbers of the release watch (US-002). Pure functions: the poller and the readers of the dashboard,
 * the digest and the environment watch all compare releases through these three, so one rule holds everywhere.
 */

/** A version as `parseVersion` reads it: three numbers, and the two texts that may follow them. */
export interface ReleaseVersion {
  major: number;
  minor: number;
  patch: number;
  /** The text after `-`, or null. A version with one is not a stable release. */
  prerelease: string | null;
  /** The text after `+`, or null. It never takes part in a comparison. */
  build: string | null;
}

/** An optional `v`, three numbers of at most nine digits, then `-<prerelease>` and `+<build>` of at most 60. */
const VERSION_TEXT = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([A-Za-z0-9.-]{1,60}))?(?:\+([A-Za-z0-9.-]{1,60}))?$/;

/** The three numbers of a version compared as numbers; anything else about it is not the number's business. */
function compareNumbers(a: ReleaseVersion, b: ReleaseVersion): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return 0;
}

/**
 * Reads a tag name or a version text. Surrounding spaces are dropped first; everything that is not an optional
 * `v`, three numbers of at most nine digits and an optional prerelease and build is null.
 */
export function parseVersion(text: string): ReleaseVersion | null {
  const match = VERSION_TEXT.exec(text.trim());
  if (match === null) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
    build: match[5] ?? null,
  };
}

/**
 * The tag name with the highest stable version, or null when no name is one. A name with a prerelease is never a
 * release, and the name is answered as it was given, so the caller can use it as GitHub spells it.
 */
export function latestStableTag(names: readonly string[]): string | null {
  let best: { name: string; version: ReleaseVersion } | null = null;
  for (const name of names) {
    const version = parseVersion(name);
    if (version === null || version.prerelease !== null) continue;
    if (best === null || compareNumbers(version, best.version) > 0) best = { name, version };
  }
  return best === null ? null : best.name;
}

/**
 * True when `version` is behind `release`: its three numbers are lower, or they are equal and only `version`
 * carries a prerelease. The build part of either is ignored.
 */
export function isBehind(version: ReleaseVersion, release: ReleaseVersion): boolean {
  const order = compareNumbers(version, release);
  if (order !== 0) return order < 0;
  return version.prerelease !== null && release.prerelease === null;
}
