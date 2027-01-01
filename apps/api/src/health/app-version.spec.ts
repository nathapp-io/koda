import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readAppVersion } from './app-version';

const directories: string[] = [];
function packageDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'koda-app-version-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('readAppVersion', () => {
  it('AC-3: returns null when package.json is absent', () => {
    expect(readAppVersion(packageDirectory())).toBeNull();
  });

  it('AC-4: returns null when package.json is invalid JSON', () => {
    const directory = packageDirectory();
    writeFileSync(join(directory, 'package.json'), '{ invalid');
    expect(readAppVersion(directory)).toBeNull();
  });

  it('reads the version text from package.json', () => {
    const directory = packageDirectory();
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ version: '1.2.3' }));
    expect(readAppVersion(directory)).toBe('1.2.3');
  });

  it('returns null when the version is missing or empty', () => {
    const directory = packageDirectory();
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ version: '  ' }));
    expect(readAppVersion(directory)).toBeNull();
  });
});
