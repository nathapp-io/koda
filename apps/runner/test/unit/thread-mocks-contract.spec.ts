import { describe, expect, test } from 'bun:test';
import { THREAD_MOCK_LIMITS, isThreadMockPath, isThreadMockSlug, parseThreadMockSet, threadMockPath } from '@nathapp/fleet-protocol';

const SHA = 'a'.repeat(64);
const ref = (over: Record<string, unknown> = {}) => ({ id: 'mock_1', slug: 'inbox-row', version: 1, sha256: SHA, bytes: 10, ...over });
const set = (mocks: unknown[] = [ref()]) => ({ sha256: SHA, mocks });
const refs = (count: number) => Array.from({ length: count }, (_, i) => ref({ id: `m${i}`, slug: `s-${i}` }));

test('the limits', () => {
  expect(THREAD_MOCK_LIMITS).toEqual({ maxMocks: 200, maxFileBytes: 524_288, slugMaxChars: 60 });
});

describe('isThreadMockSlug', () => {
  test.each(['a', 'a-b', 'mock', 'inbox-row-2', 'a'.repeat(60)])('accepts %s', (slug) => {
    expect(isThreadMockSlug(slug)).toBe(true);
  });

  test.each(['', 'A', 'a--b', '-a', 'a-', 'a.', 'a_b', 'a b', 'a\n', 'a'.repeat(61), '../x', 'x/y'])('refuses %j', (slug) => {
    expect(isThreadMockSlug(slug)).toBe(false);
  });

  test.each([undefined, null, 1, { slug: 'a' }])('refuses the non-string %p', (value) => {
    expect(isThreadMockSlug(value)).toBe(false);
  });
});

describe('thread mock paths', () => {
  test('a mock is written under its feature', () => {
    expect(threadMockPath('f', 'inbox-row')).toBe('.nax/features/f/mocks/inbox-row.html');
  });

  test('its path is accepted', () => {
    expect(isThreadMockPath('.nax/features/f/mocks/inbox-row.html', 'f')).toBe(true);
  });

  test.each([
    '.nax/features/f/mocks/sub/inbox-row.html',
    '.nax/features/other/mocks/inbox-row.html',
    '.nax/features/f/mocks/inbox-row.htm',
    '.nax/features/f/mocks/inbox-row',
    '.nax/features/f/mocks/.html',
    '.nax/features/f/mocks/Inbox.html',
    '.nax/features/f/notes/inbox-row.html',
    '.nax/features/f/inbox-row.html',
    'docs/mocks/x.html',
    'docs/features/f/mocks/x.html',
    '/.nax/features/f/mocks/x.html',
    '.nax\\features\\f\\mocks\\x.html',
  ])('refuses %s', (path) => {
    expect(isThreadMockPath(path, 'f')).toBe(false);
  });

  test.each(['..', '.', '', '.git', 'a b', 'a/b', '../x'])('refuses the unsafe feature %j', (feature) => {
    expect(isThreadMockPath(`.nax/features/${feature}/mocks/x.html`, feature)).toBe(false);
  });

  test('a path over the thread doc path limit is refused', () => {
    const feature = 'f'.repeat(512);
    expect(isThreadMockPath(threadMockPath(feature, 'x'), feature)).toBe(false);
  });
});

describe('parseThreadMockSet', () => {
  test('reads a good set', () => {
    expect<unknown>(parseThreadMockSet(set())).toEqual(set());
  });

  test('reads an empty set and one at every limit', () => {
    expect<unknown>(parseThreadMockSet(set([]))).toEqual(set([]));
    expect(parseThreadMockSet(set(refs(200)))?.mocks).toHaveLength(200);
    const edge = ref({ id: 'A_-9'.repeat(16), version: 2_147_483_647, bytes: 524_288 });
    expect<unknown>(parseThreadMockSet(set([edge]))).toEqual(set([edge]));
  });

  test('drops unknown keys without touching the input', () => {
    const input = { ...set([ref({ extra: 1 })]), extra: 2 };
    expect<unknown>(parseThreadMockSet(input)).toStrictEqual(set());
    expect(input.mocks[0]).toHaveProperty('extra', 1);
  });

  test.each<[string, unknown]>([
    ['null', null],
    ['an array', []],
    ['a string', 'x'],
    ['no hash', { mocks: [] }],
    ['a bad set hash', { sha256: 'x', mocks: [] }],
    ['mocks that are not a list', { sha256: SHA, mocks: {} }],
    ['201 refs', set(refs(201))],
    ['a ref that is not an object', set([null])],
    ['a duplicate slug', set([ref(), ref({ id: 'mock_2' })])],
    ['a duplicate id', set([ref(), ref({ slug: 'other' })])],
    ['an empty id', set([ref({ id: '' })])],
    ['a long id', set([ref({ id: 'a'.repeat(65) })])],
    ['a dotted id', set([ref({ id: 'a.b' })])],
    ['a bad slug', set([ref({ slug: '../x' })])],
    ['version 0', set([ref({ version: 0 })])],
    ['a non-integer version', set([ref({ version: 1.5 })])],
    ['a version over the limit', set([ref({ version: 2_147_483_648 })])],
    ['a string version', set([ref({ version: '1' })])],
    ['a bad ref hash', set([ref({ sha256: 'a'.repeat(63) })])],
    ['an upper-case hash', set([ref({ sha256: 'A'.repeat(64) })])],
    ['zero bytes', set([ref({ bytes: 0 })])],
    ['too many bytes', set([ref({ bytes: 524_289 })])],
    ['non-integer bytes', set([ref({ bytes: 1.5 })])],
  ])('refuses %s', (_name, value) => {
    expect(parseThreadMockSet(value)).toBeNull();
  });
});
