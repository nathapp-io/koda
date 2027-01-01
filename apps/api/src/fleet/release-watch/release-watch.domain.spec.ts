import { behindSinceOf, type StoredRelease } from './release-watch.domain';

const NOW = new Date('2027-03-05T12:00:00Z');
const TAGGED = new Date('2027-02-01T12:00:00Z');
const STORED = new Date('2027-01-10T12:00:00Z');
const FUTURE = new Date('2027-04-01T12:00:00Z');

const release = (tag: string | null, taggedAt: Date | null = TAGGED): StoredRelease => ({ tag, taggedAt });

describe('US-007: behindSinceOf', () => {
  it('starts the wait at the tag date for a version that is behind the stable release', () => {
    expect(behindSinceOf('0.6.0', release('v0.7.0'), null, NOW)).toEqual(TAGGED);
  });

  it('keeps the day it fell behind while a newer release leaves it behind', () => {
    expect(behindSinceOf('0.6.0', release('v0.8.0', FUTURE), STORED, NOW)).toEqual(STORED);
  });

  it('clears the day when the version has caught up', () => {
    expect(behindSinceOf('0.7.0', release('v0.7.0'), STORED, NOW)).toBeNull();
    expect(behindSinceOf('1.0.0', release('v0.7.0'), STORED, NOW)).toBeNull();
  });

  it('is behind when the numbers are equal and only the environment carries a prerelease', () => {
    expect(behindSinceOf('0.7.0-rc.1', release('v0.7.0'), null, NOW)).toEqual(TAGGED);
    expect(behindSinceOf('0.7.0+build', release('v0.7.0'), null, NOW)).toBeNull();
  });

  it('has nothing to compare with when there is no stored release or the tag is null', () => {
    expect(behindSinceOf('0.6.0', null, STORED, NOW)).toBeNull();
    expect(behindSinceOf('0.6.0', release(null, null), STORED, NOW)).toBeNull();
  });

  it('treats a version or a tag that does not parse, and a prerelease tag, as nothing to compare', () => {
    expect(behindSinceOf('not a version', release('v0.7.0'), null, NOW)).toBeNull();
    expect(behindSinceOf('0.6.0', release('latest'), null, NOW)).toBeNull();
    expect(behindSinceOf('0.6.0', release('v0.8.0-rc.1'), null, NOW)).toBeNull();
  });

  it('never starts the wait in the future: an undated or later-dated tag uses now', () => {
    expect(behindSinceOf('0.6.0', release('v0.7.0', null), null, NOW)).toEqual(NOW);
    expect(behindSinceOf('0.6.0', release('v0.7.0', FUTURE), null, NOW)).toEqual(NOW);
  });
});
