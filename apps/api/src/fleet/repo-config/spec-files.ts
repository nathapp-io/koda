import type { ForgeTreeEntry } from '../git-broker/forge-tree';

export interface SpecFileEntry {
  path: string;
  feature: string | null;
}

export interface SpecFileList {
  ref: string;
  files: SpecFileEntry[];
  truncated: boolean;
}

export const MAX_SPEC_FILES = 200;

const FEATURE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const FEATURE_SPEC_PATH_RE = /^\.nax\/features\/([^/]+)\/spec\.md$/;
const ROOT_SPEC_PATH_RE = /^\.nax\/specs\/[^/]+\.md$/;

export function selectSpecFiles(entries: readonly ForgeTreeEntry[]): { files: SpecFileEntry[]; truncated: boolean } {
  const featureSpecs: SpecFileEntry[] = [];
  const rootSpecs: SpecFileEntry[] = [];

  for (const entry of entries) {
    if (entry.type !== 'blob') continue;

    const featureMatch = FEATURE_SPEC_PATH_RE.exec(entry.path);
    if (featureMatch) {
      const feature = featureMatch[1];
      if (FEATURE_NAME_RE.test(feature) && !feature.includes('..')) {
        featureSpecs.push({ path: entry.path, feature });
      }
      continue;
    }

    if (ROOT_SPEC_PATH_RE.test(entry.path)
      && entry.path.length <= 512
      && !/[\\\0]/.test(entry.path)) {
      rootSpecs.push({ path: entry.path, feature: null });
    }
  }

  featureSpecs.sort((left, right) => left.path.localeCompare(right.path));
  rootSpecs.sort((left, right) => left.path.localeCompare(right.path));
  const matches = [...featureSpecs, ...rootSpecs];
  return {
    files: matches.slice(0, MAX_SPEC_FILES),
    truncated: matches.length > MAX_SPEC_FILES,
  };
}
