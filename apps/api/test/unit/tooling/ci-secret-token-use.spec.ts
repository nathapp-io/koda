/**
 * The GitHub token that may write CI secrets is minted for CI sync only. Nothing else in the API may
 * reference the mint: not a job, a review or a listing.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SRC = join(__dirname, '../../../src');
const OWN_FILE = 'fleet/git-broker/github-app-client.ts';
const CI_SYNC = 'fleet/ci-sync/';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'generated' ? [] : sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('mintCiSecretToken', () => {
  const users = sourceFiles(SRC)
    .filter((path) => readFileSync(path, 'utf8').includes('mintCiSecretToken'))
    .map((path) => relative(SRC, path).split(sep).join('/'));

  it('is referenced by its own file and by CI sync', () => {
    expect(users).toContain(OWN_FILE);
    expect(users.some((path) => path.startsWith(CI_SYNC))).toBe(true);
  });

  it('is referenced nowhere else', () => {
    expect(users.filter((path) => path !== OWN_FILE && !path.startsWith(CI_SYNC))).toEqual([]);
  });
});
