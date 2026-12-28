import { DEFAULT_PROTECTED_PATHS, isProtectedPattern, matchesProtected, mergeProtectedPaths } from './protected-paths';

describe('mission protected paths', () => {
  it('holds exactly the default patterns', () => {
    expect(DEFAULT_PROTECTED_PATHS).toEqual([
      '.github/workflows/**', '.github/actions/**', '.gitlab-ci.yml', '.gitlab/**', '.nax/config.json',
      '.nax/config.local.json', '.nax/mono/**/config.json', '.nax/mono/**/config.local.json', '.nax/hooks.json',
      '.nax/plugins/**',
    ]);
    expect(DEFAULT_PROTECTED_PATHS.every(isProtectedPattern)).toBe(true);
  });

  // The runner's assign parser has the same rule, tested with the same cases (assign-parser-phase.spec.ts).
  it.each([
    ['an empty pattern', ''],
    ['a pattern that starts with a wildcard', '**/config.json'],
    ['a first segment that holds a wildcard', '.nax*/config.json'],
    ['a leading slash', '/ci.yml'],
    ['a parent segment', 'deploy/../ci.yml'],
    ['a parent segment first', '../ci.yml'],
    ['a backslash', 'deploy\\ci.yml'],
    ['a control character', 'deploy/ci\n.yml'],
    ['pathspec magic', ':(exclude)deploy'],
  ])('refuses %s', (_label, pattern) => {
    expect(isProtectedPattern(pattern)).toBe(false);
  });

  it.each(['deploy', 'deploy/', 'deploy/**', 'infra/*.tf', 'a..b/c'])('accepts %s', (pattern) => {
    expect(isProtectedPattern(pattern)).toBe(true);
  });

  it('adds to the defaults and never replaces one', () => {
    expect(mergeProtectedPaths(['deploy/**', '.gitlab-ci.yml', 'deploy/**']))
      .toEqual([...DEFAULT_PROTECTED_PATHS, 'deploy/**']);
    expect(mergeProtectedPaths([])).toEqual([...DEFAULT_PROTECTED_PATHS]);
  });

  it.each([
    ['.github/workflows/ci.yml', true],
    ['.github/workflows/nested/ci.yml', true],
    ['.GitHub/Workflows/ci.yml', true],
    ['.gitlab-ci.yml', true],
    ['.nax/mono/config.json', true],
    ['.nax/mono/apps/api/config.json', true],
    ['.nax/plugins/a/index.ts', true],
    ['.github/dependabot.yml', false],
    ['.github/workflows', false],
    ['docs/plan.md', false],
    ['.nax/mono/apps/api/context.md', false],
  ])('%s is protected by the defaults: %s', (path, expected) => {
    expect(matchesProtected(path, DEFAULT_PROTECTED_PATHS)).toBe(expected);
  });

  it.each([
    ['deploy/prod.md', 'deploy', true],
    ['deploy/prod.md', 'deploy/', true],
    ['deployment.md', 'deploy', false],
    ['infra/main.tf', 'infra/*.tf', true],
    ['infra/mod/main.tf', 'infra/*.tf', false],
    ['docs/a1.md', 'docs/a?.md', true],
    ['docs/a1.md', 'docs/a[0-9].md', true],
    ['docs/ab.md', 'docs/a[!0-9].md', true],
    ['docs/a1.md', 'docs/a[!0-9].md', false],
  ])('%s against %s: %s', (path, pattern, expected) => {
    expect(matchesProtected(path, [pattern])).toBe(expected);
  });

  it('answers at once for a pattern made of many stars', () => {
    const started = Date.now();
    expect(matchesProtected(`d/${'a'.repeat(500)}`, [`d/${'a*'.repeat(90)}b`])).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
