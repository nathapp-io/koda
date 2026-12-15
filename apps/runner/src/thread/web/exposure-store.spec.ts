import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWebExposure } from '@nathapp/nax-agent/web';
import { threadDirFor, threadTranscriptDir } from '../thread-paths';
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

  expect(await store().load('t1')).toEqual({ exposedAt: AT.toISOString(), seenUrls: [], searches: 0, reads: [], readCount: 0, trustedThrough: null, sandboxEscapeAllowed: false });
});

test('AC-7: valid JSON of the wrong shape loads as an exposed snapshot', async () => {
  await mkdir(threadTranscriptDir(home, 't1'), { recursive: true });
  await writeFile(exposurePath('t1'), JSON.stringify({ exposedAt: null, seenUrls: 'x', searches: 0 }));

  expect(await store().load('t1')).toEqual({ exposedAt: AT.toISOString(), seenUrls: [], searches: 0, reads: [], readCount: 0, trustedThrough: null, sandboxEscapeAllowed: false });
});

test('legacy snapshots load with safe defaults and current trust fields are preserved', async () => {
  await mkdir(threadTranscriptDir(home, 't1'), { recursive: true });
  await writeFile(exposurePath('t1'), JSON.stringify({ exposedAt: AT.toISOString(), seenUrls: ['https://example.com'], searches: 2 }));
  expect(await store().load('t1')).toEqual({
    exposedAt: AT.toISOString(), seenUrls: ['https://example.com'], searches: 2,
    reads: [], readCount: 0, trustedThrough: null, sandboxEscapeAllowed: false,
  });

  const current = {
    exposedAt: AT.toISOString(), seenUrls: [], searches: 1,
    reads: [{ seq: 1, tool: 'web__fetch' as const, title: 'Example', url: 'https://example.com', at: AT.toISOString() }],
    readCount: 1, trustedThrough: 1, sandboxEscapeAllowed: true,
  };
  await writeFile(exposurePath('t1'), JSON.stringify(current));
  expect(await store().load('t1')).toEqual(current);
});

test('AC-8: a web-exposure.json that is a directory loads as an exposed snapshot', async () => {
  await mkdir(exposurePath('t1'), { recursive: true });

  expect(await store().load('t1')).toEqual({ exposedAt: AT.toISOString(), seenUrls: [], searches: 0, reads: [], readCount: 0, trustedThrough: null, sandboxEscapeAllowed: false });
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
  await mkdir(threadDirFor(home, 't1'), { recursive: true });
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
