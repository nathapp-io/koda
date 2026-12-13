import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeTempDirs } from '../../test/helpers/tmp';
import { readProfileDescription } from './profile-description';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

async function profileHome(content: string): Promise<string> {
  const home = await tmp.make('profile-description');
  await mkdir(join(home, 'profiles'), { recursive: true });
  await writeFile(join(home, 'profiles', 'native.json'), content);
  return home;
}

async function withDescription(description: unknown): Promise<string> {
  return profileHome(JSON.stringify({ description }));
}

describe('readProfileDescription (dispatch-form US-002)', () => {
  test('AC-1: collapses whitespace and trims the description', async () => {
    const home = await withDescription('  Native   Opus\nhigh  ');
    expect(await readProfileDescription(home, 'native')).toBe('Native Opus high');
  });

  test('AC-2: truncates ASCII descriptions to 200 code units', async () => {
    const home = await withDescription('a'.repeat(250));
    expect((await readProfileDescription(home, 'native'))?.length).toBe(200);
  });

  test('AC-3: truncation never leaves half of an emoji surrogate pair', async () => {
    const home = await withDescription(`${'a'.repeat(199)}${'😀'.repeat(10)}`);
    const result = await readProfileDescription(home, 'native');
    expect(result?.length).toBeLessThanOrEqual(200);
    const last = result?.charCodeAt((result.length ?? 0) - 1);
    expect(last === undefined || last < 0xd800 || last > 0xdbff).toBe(true);
  });

  test('AC-4: whitespace-only descriptions are omitted', async () => {
    const home = await withDescription('   ');
    expect(await readProfileDescription(home, 'native')).toBeUndefined();
  });

  test('AC-5: replaces a lone surrogate with U+FFFD', async () => {
    const home = await profileHome('{"description":"ok\\ud83d"}');
    expect(await readProfileDescription(home, 'native')).toBe('ok�');
  });

  test('AC-6: non-string descriptions are omitted', async () => {
    const home = await withDescription(7);
    expect(await readProfileDescription(home, 'native')).toBeUndefined();
  });

  test('AC-7: invalid JSON is omitted without throwing', async () => {
    const home = await profileHome('{ invalid');
    await expect(readProfileDescription(home, 'native')).resolves.toBeUndefined();
  });

  test('AC-8: missing files are omitted without throwing', async () => {
    const home = await tmp.make('missing-profile-description');
    await expect(readProfileDescription(home, 'missing')).resolves.toBeUndefined();
  });

  /**
   * Branch review B2: `Runner.capabilities` is jsonb on the API, and Postgres refuses `\u0000` there. The
   * runner normalizes one as whitespace, so the report it sends is always storable.
   */
  test('B2: a NUL becomes a space instead of reaching the report', async () => {
    const home = await profileHome('{"description":"ok\\u0000bad"}');
    expect(await readProfileDescription(home, 'native')).toBe('ok bad');
  });

  test('B2: a description that is only NULs is omitted', async () => {
    const home = await profileHome('{"description":"\\u0000\\u0000"}');
    expect(await readProfileDescription(home, 'native')).toBeUndefined();
  });
});
