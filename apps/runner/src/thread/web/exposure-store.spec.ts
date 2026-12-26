import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWebExposure, WEB_READ_CAP, type WebExposureRestore } from '@nathapp/nax-agent/web';
import { threadRecordDir, threadTranscriptDir } from '../thread-paths';
import { createThreadExposureStore } from './exposure-store';

/** A fixed clock: every fail-closed snapshot names the same instant. */
const AT = new Date('2026-12-01T00:00:00.000Z');
const now = (): Date => AT;

let home: string;

const store = (warns: string[] = []) =>
  createThreadExposureStore(home, now, (message) => warns.push(message));

const exposurePath = (threadId: string): string =>
  join(threadTranscriptDir(home, threadId), 'web-exposure.json');

/** The snapshot a stored file holds, as bytes and as JSON. */
const storedFile = async (threadId: string): Promise<{ text: string; json: Record<string, unknown> }> => {
  const text = await readFile(exposurePath(threadId), 'utf8');
  return { text, json: JSON.parse(text) as Record<string, unknown> };
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'koda-exposure-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

test('AC-1: load resolves undefined when the thread has no web-exposure.json', async () => {
  expect(await store().load('t1')).toBeUndefined();
});

test('AC-2: a markExposed change is persisted by flush and read back by load', async () => {
  const state = createWebExposure();
  const persistence = store().persist('t1', state);

  state.markExposed(AT);
  await persistence.flush();

  const loaded = await store().load('t1');
  expect(loaded?.exposedAt).toBe(AT.toISOString());
  await persistence.stop();
});

test('AC-3: a recordUrls change is persisted by flush and read back by load', async () => {
  const state = createWebExposure();
  const persistence = store().persist('t1', state);

  state.recordUrls(['https://example.com/a']);
  await persistence.flush();

  const loaded = await store().load('t1');
  expect(loaded?.seenUrls).toContain('https://example.com/a');
  await persistence.stop();
});

test('AC-4: a change before the transcript directory exists creates it and the file', async () => {
  const state = createWebExposure();
  const persistence = store().persist('t1', state);

  expect(await stat(threadTranscriptDir(home, 't1')).catch(() => null)).toBeNull();
  state.markExposed(AT);
  await persistence.flush();

  const transcriptDir = threadTranscriptDir(home, 't1');
  expect((await stat(exposurePath('t1'))).isFile()).toBe(true);
  // The transcript directory is created privately: it only ever holds this thread's files.
  expect((await stat(transcriptDir)).mode & 0o777).toBe(0o700);
  await persistence.stop();
});

test('AC-5: two changes in a row leave the file holding the later snapshot', async () => {
  const state = createWebExposure();
  const persistence = store().persist('t1', state);

  state.markExposed(AT);
  state.recordUrls(['https://example.com/b']);
  await persistence.flush();

  const { json } = await storedFile('t1');
  expect(json.seenUrls).toContain('https://example.com/b');
  expect(json.exposedAt).toBe(AT.toISOString());
  await persistence.stop();
});

test('AC-6: a truncated file loads as an exposed snapshot', async () => {
  await mkdir(threadTranscriptDir(home, 't1'), { recursive: true });
  await writeFile(exposurePath('t1'), '{"exposedAt":');

  expect(await store().load('t1')).toEqual({ exposedAt: AT.toISOString(), seenUrls: [], searches: 0 });
});

test('AC-7: valid JSON of the wrong shape loads as an exposed snapshot', async () => {
  await mkdir(threadTranscriptDir(home, 't1'), { recursive: true });
  await writeFile(exposurePath('t1'), JSON.stringify({ exposedAt: null, seenUrls: 'x', searches: 0 }));

  expect(await store().load('t1')).toEqual({ exposedAt: AT.toISOString(), seenUrls: [], searches: 0 });
});

test('AC-8: a web-exposure.json that is a directory loads as an exposed snapshot', async () => {
  await mkdir(exposurePath('t1'), { recursive: true });

  expect(await store().load('t1')).toEqual({ exposedAt: AT.toISOString(), seenUrls: [], searches: 0 });
});

test('AC-9: the file persist writes has mode 0o600', async () => {
  const state = createWebExposure();
  const persistence = store().persist('t1', state);

  state.markExposed(AT);
  await persistence.flush();

  expect((await stat(exposurePath('t1'))).mode & 0o777).toBe(0o600);
  await persistence.stop();
});

test('AC-10: after stop, a further change leaves the stored file unchanged', async () => {
  const state = createWebExposure();
  const persistence = store().persist('t1', state);

  state.markExposed(AT);
  await persistence.flush();
  await persistence.stop();
  const before = (await storedFile('t1')).text;

  state.recordUrls(['https://example.com/c']);
  await persistence.flush();

  expect((await storedFile('t1')).text).toBe(before);
});

test('AC-11: a transcript path taken by a regular file warns once and flush still resolves', async () => {
  await mkdir(threadRecordDir(home, 't1'), { recursive: true });
  await writeFile(threadTranscriptDir(home, 't1'), 'not a directory');

  const warns: string[] = [];
  const state = createWebExposure();
  const persistence = store(warns).persist('t1', state);

  state.markExposed(AT);

  expect(await persistence.flush()).toBeUndefined();
  expect(warns).toHaveLength(1);
  expect(warns[0]).toMatch(/web exposure/);
  await persistence.stop();
});

/** Write `value` as the thread's stored exposure, as a file from any runner build would be. */
const storeFile = async (threadId: string, value: unknown): Promise<void> => {
  await mkdir(threadTranscriptDir(home, threadId), { recursive: true });
  await writeFile(exposurePath(threadId), JSON.stringify(value));
};

const FAIL_CLOSED = { exposedAt: AT.toISOString(), seenUrls: [], searches: 0 };

test('AC-12: reads, read count and both grants survive persist and load', async () => {
  const state = createWebExposure();
  const persistence = store().persist('t1', state);

  state.markExposed(AT);
  state.recordRead('web__fetch', [{ title: 'Example', url: 'https://example.com/a' }], AT);
  state.grant('until-next-read', 1);
  state.grant('sandbox-escape');
  await persistence.flush();
  await persistence.stop();

  const loaded = await store().load('t1');
  expect(loaded).toEqual(state.snapshot());

  const restored = createWebExposure(loaded);
  expect(restored.isTrusted()).toBe(true);
  expect(restored.snapshot().sandboxEscapeAllowed).toBe(true);
  expect(restored.unvouchedReads()).toEqual([]);
});

test('AC-13: a file written before the trust fields existed still loads, without them', async () => {
  await storeFile('t1', { exposedAt: AT.toISOString(), seenUrls: ['https://example.com/a'], searches: 2 });

  expect(await store().load('t1')).toEqual({
    exposedAt: AT.toISOString(),
    seenUrls: ['https://example.com/a'],
    searches: 2,
  });
});

const VALID_TRUST: Required<WebExposureRestore> = {
  exposedAt: AT.toISOString(),
  seenUrls: [],
  searches: 0,
  reads: [{ seq: 1, tool: 'web__search', title: 'T', url: 'https://example.com/a', at: AT.toISOString() }],
  readCount: 1,
  trustedThrough: 1,
  sandboxEscapeAllowed: false,
};

test('AC-14: a well-formed trust half loads as written', async () => {
  await storeFile('t1', VALID_TRUST);

  expect(await store().load('t1')).toEqual(VALID_TRUST);
});

const read = VALID_TRUST.reads[0];
const MALFORMED_TRUST: ReadonlyArray<[string, Record<string, unknown>]> = [
  ['reads is not an array', { reads: 'x' }],
  ['a read is not an object', { reads: [null] }],
  ['a read names an unknown tool', { reads: [{ ...read, tool: 'web__shell' }] }],
  ['a read title is not a string', { reads: [{ ...read, title: 1 }] }],
  ['a read url is not a string', { reads: [{ ...read, url: null }] }],
  ['a read time is not a string', { reads: [{ ...read, at: 0 }] }],
  ['a read seq is zero', { reads: [{ ...read, seq: 0 }] }],
  ['a read seq is past the read count', { reads: [{ ...read, seq: 2 }] }],
  ['a read seq is fractional', { reads: [{ ...read, seq: 0.5 }] }],
  ['readCount is negative', { readCount: -1, trustedThrough: null, reads: [] }],
  ['readCount is fractional', { readCount: 1.5 }],
  ['readCount is not a number', { readCount: '1' }],
  ['trustedThrough is past the read count', { trustedThrough: 2 }],
  ['trustedThrough is negative', { trustedThrough: -1 }],
  ['trustedThrough is not a number', { trustedThrough: '1' }],
  ['sandboxEscapeAllowed is not a boolean', { sandboxEscapeAllowed: 'true' }],
  // Review L3: nax keeps at most WEB_READ_CAP reads, oldest first, so seqs never go backwards.
  ['reads holds more than WEB_READ_CAP entries', { readCount: 1, reads: Array.from({ length: WEB_READ_CAP + 1 }, () => read) }],
  ['read seqs go backwards', { readCount: 2, trustedThrough: 2, reads: [{ ...read, seq: 2 }, { ...read, seq: 1 }] }],
];

for (const [name, override] of MALFORMED_TRUST) {
  test(`AC-15: a file where ${name} loads as an exposed snapshot with no grant`, async () => {
    await storeFile('t1', { ...VALID_TRUST, ...override });

    expect(await store().load('t1')).toEqual(FAIL_CLOSED);
  });
}

test('AC-16: a trust half missing its read count loads as an exposed snapshot', async () => {
  const { readCount: _omitted, ...withoutCount } = VALID_TRUST;
  await storeFile('t1', withoutCount);

  expect(await store().load('t1')).toEqual(FAIL_CLOSED);
});

test('review L3: one search\'s results share a seq, and that loads as written', async () => {
  const shared = { ...VALID_TRUST, reads: [read, { ...read, url: 'https://example.com/b' }] };
  await storeFile('t1', shared);

  expect(await store().load('t1')).toEqual(shared);
});
