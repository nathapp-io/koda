import { isBehind, latestStableTag, parseVersion, type ReleaseVersion } from './release-version';

const version = (
  major: number,
  minor: number,
  patch: number,
  prerelease: string | null = null,
  build: string | null = null,
): ReleaseVersion => ({ major, minor, patch, prerelease, build });

/** A parsed fixture, or a thrown error: every text used here is one `parseVersion` must take. */
const parsed = (text: string): ReleaseVersion => {
  const result = parseVersion(text);
  if (result === null) throw new Error(`fixture does not parse: ${text}`);
  return result;
};

describe('parseVersion', () => {
  it('AC-1: takes v1.2.3, 1.2.3, 1.2.3-rc.1 and 1.2.3+build.5', () => {
    expect(parseVersion('v1.2.3')).toEqual(version(1, 2, 3));
    expect(parseVersion('1.2.3')).toEqual(version(1, 2, 3));
    expect(parseVersion('1.2.3-rc.1')).toEqual(version(1, 2, 3, 'rc.1'));
    expect(parseVersion('1.2.3+build.5')).toEqual(version(1, 2, 3, null, 'build.5'));
  });

  it('AC-2: answers null for 1.2, v1.2.3.4, web@1.2.3, latest and an empty text', () => {
    for (const text of ['1.2', 'v1.2.3.4', 'web@1.2.3', 'latest', '']) {
      expect(parseVersion(text)).toBeNull();
    }
  });

  it('takes a prerelease and a build together, in that order', () => {
    expect(parseVersion('v1.2.3-rc.1+build.5')).toEqual(version(1, 2, 3, 'rc.1', 'build.5'));
  });

  it('drops surrounding spaces before parsing', () => {
    expect(parseVersion('  v1.2.3  ')).toEqual(version(1, 2, 3));
    expect(parseVersion('\t1.2.3-rc.1\n')).toEqual(version(1, 2, 3, 'rc.1'));
  });

  it('reads the three numbers as numbers', () => {
    expect(parseVersion('v0.96.28')).toEqual(version(0, 96, 28));
    expect(parseVersion('1.02.3')).toEqual(version(1, 2, 3));
  });

  it('takes a nine digit number and sixty character prerelease or build, and refuses one character more', () => {
    expect(parseVersion('1.2.123456789')).toEqual(version(1, 2, 123456789));
    expect(parseVersion(`1.2.3-${'a'.repeat(60)}`)).toEqual(version(1, 2, 3, 'a'.repeat(60)));
    expect(parseVersion(`1.2.3+${'b'.repeat(60)}`)).toEqual(version(1, 2, 3, null, 'b'.repeat(60)));

    expect(parseVersion('1.2.1234567890')).toBeNull();
    expect(parseVersion(`1.2.3-${'a'.repeat(61)}`)).toBeNull();
    expect(parseVersion(`1.2.3+${'b'.repeat(61)}`)).toBeNull();
  });

  it('refuses an empty prerelease or build, a second build and characters outside the allowed set', () => {
    for (const text of ['1.2.3-', '1.2.3+', '1.2.3+a+b', '1.2.3-rc_1', '1.2.3 rc', '1.2.3+bu ild', 'V1.2.3', 'v1.2.3v']) {
      expect(parseVersion(text)).toBeNull();
    }
  });
});

describe('latestStableTag', () => {
  it('AC-3: answers v0.10.0 for v0.9.0, v0.10.0 and v0.2.0', () => {
    expect(latestStableTag(['v0.9.0', 'v0.10.0', 'v0.2.0'])).toBe('v0.10.0');
  });

  it('AC-4: answers v0.96.28 for v0.96.29-canary.6 and v0.96.28', () => {
    expect(latestStableTag(['v0.96.29-canary.6', 'v0.96.28'])).toBe('v0.96.28');
  });

  it('AC-5: answers null when every name has a prerelease or does not parse', () => {
    expect(latestStableTag(['v0.96.29-canary.6', 'v1.0.0-rc.1', 'latest', 'web@1.2.3'])).toBeNull();
    expect(latestStableTag([])).toBeNull();
  });

  it('compares the three numbers as numbers and answers the name as it was given', () => {
    expect(latestStableTag(['0.9.0', 'v0.10.0'])).toBe('v0.10.0');
    expect(latestStableTag(['v1.2.9', 'v1.2.10', 'v1.10.0', 'v2.0.0'])).toBe('v2.0.0');
    expect(latestStableTag(['v0.6.0', 'v0.7.0', 'v0.6.9'])).toBe('v0.7.0');
  });

  it('counts a name with a build and no prerelease as stable', () => {
    expect(latestStableTag(['v1.2.3', 'v1.2.4+build.5'])).toBe('v1.2.4+build.5');
  });

  it('answers the first of two names with the same version', () => {
    expect(latestStableTag(['v1.2.3', '1.2.3'])).toBe('v1.2.3');
  });
});

describe('isBehind', () => {
  it('AC-6: is true for 0.6.0 against v0.7.0, and false for 0.7.0 and 0.8.0', () => {
    expect(isBehind(parsed('0.6.0'), parsed('v0.7.0'))).toBe(true);
    expect(isBehind(parsed('0.7.0'), parsed('v0.7.0'))).toBe(false);
    expect(isBehind(parsed('0.8.0'), parsed('v0.7.0'))).toBe(false);
  });

  it('AC-7: is true for 0.7.0-rc.1 against v0.7.0, and false for 0.7.0+build.5', () => {
    expect(isBehind(parsed('0.7.0-rc.1'), parsed('v0.7.0'))).toBe(true);
    expect(isBehind(parsed('0.7.0+build.5'), parsed('v0.7.0'))).toBe(false);
  });

  it('ignores the build part on both sides', () => {
    expect(isBehind(parsed('0.6.0+build.5'), parsed('v0.7.0+build.9'))).toBe(true);
    expect(isBehind(parsed('0.7.0+other'), parsed('v0.7.0+another'))).toBe(false);
  });

  it('compares the numbers one after the other', () => {
    expect(isBehind(parsed('0.9.0'), parsed('0.10.0'))).toBe(true);
    expect(isBehind(parsed('1.0.0'), parsed('0.99.99'))).toBe(false);
    expect(isBehind(parsed('0.1.2'), parsed('0.1.10'))).toBe(true);
  });

  it('is false when both have the same numbers and a prerelease, or only the release has one', () => {
    expect(isBehind(parsed('0.7.0-rc.1'), parsed('0.7.0-rc.2'))).toBe(false);
    expect(isBehind(parsed('0.7.0'), parsed('0.7.0-rc.1'))).toBe(false);
  });
});
