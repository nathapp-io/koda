import { afterAll, describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeTempDirs } from '../test/helpers/tmp';
import { readDiagnosticTail, redactLocalPaths, sanitizeDiagnostic, setDiagnosticLocalPaths } from './diagnostics';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());

describe('diagnostics', () => {
  test('normalizes terminal formatting before masking known environment secrets', () => {
    const env = { API_KEY: 'private-service-token' };
    expect(sanitizeDiagnostic('plugin rejected credential: private-\u001b[31mservice\u001b[0m-token', env))
      .toBe('plugin rejected credential: [redacted]');
    expect(sanitizeDiagnostic('plugin rejected credential: private-\u0000service-token', env))
      .toBe('plugin rejected credential: [redacted]');
  });
  test('masks HTTP Basic credentials in diagnostics', () => {
    expect(sanitizeDiagnostic('Authorization: Basic dXNlcjpwYXNz')).not.toContain('dXNlcjpwYXNz');
  });
  test('masks Telegram tokens embedded in bot URLs even when absent from the daemon environment', () => {
    const token = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const clean = sanitizeDiagnostic(`https://api.telegram.org/bot${token}/getMe`, {});
    expect(clean).not.toContain(token);
    expect(clean).toContain('/getMe');
  });
  test('masks environment secrets, URL credentials, bearer tokens and secret assignments before truncating', () => {
    const raw = 'disk full https://user:pass@example.test/x Authorization: Bearer abc.def token="quoted secret" NAX_TELEGRAM_TOKEN=123:bot-secret ambient-secret';
    const clean = sanitizeDiagnostic(raw, { NAX_TELEGRAM_TOKEN: '123:bot-secret', API_KEY: 'ambient-secret' });
    expect(clean).toContain('disk full');
    expect(clean).toContain('example.test/x');
    for (const secret of ['user:pass', 'abc.def', 'quoted secret', '123:bot-secret', 'ambient-secret']) expect(clean).not.toContain(secret);
    expect(sanitizeDiagnostic('x'.repeat(10_000))).toHaveLength(800);
  });

  test('reads only the last non-empty lines, strips ANSI escapes, and tolerates missing or unreadable files', async () => {
    const dir = await tmp.make('diagnostic');
    const file = join(dir, 'nax.stderr');
    await writeFile(file, `${'old output\n'.repeat(5_000)}\nline1\nline2\nline3\nline4\nline5\n\u001b[31mplugin init failed\u001b[0m\n\n`);
    const tail = await readDiagnosticTail(file);
    expect(tail).toBe('line2\nline3\nline4\nline5\nplugin init failed');
    expect(await readDiagnosticTail(join(dir, 'missing'))).toBeNull();
    expect(await readDiagnosticTail(dir)).toBeNull();
    await writeFile(file, '\n \n');
    expect(await readDiagnosticTail(file)).toBeNull();
  });

  // A diagnostic leaves the runner (thread events, job reasons) and is read by people on other machines: the runner
  // machine's own folders, and the OS user name inside them, are replaced by placeholders.
  describe('local paths', () => {
    const paths = {
      runnerHome: '/Users/alice/.koda-runner',
      naxHome: '/Users/alice/.nax',
      home: '/Users/alice',
      tmp: ['/var/folders/xy/T', '/private/var/folders/xy/T'],
    };

    test('replaces the runner home, nax home, OS home and temp folders, the most specific first', () => {
      const text = [
        'open /Users/alice/.koda-runner/threads/t1/scratch/x failed',
        'memory /Users/alice/.nax/memory/p',
        'clone /Users/alice/work/repo',
        'tmp /private/var/folders/xy/T/nax-1 and /var/folders/xy/T/nax-2',
      ].join('\n');
      expect(redactLocalPaths(text, paths)).toBe([
        'open <runner-home>/threads/t1/scratch/x failed',
        'memory <nax-home>/memory/p',
        'clone ~/work/repo',
        'tmp <tmp>/nax-1 and <tmp>/nax-2',
      ].join('\n'));
    });

    test('replaces a folder only at a path boundary', () => {
      expect(redactLocalPaths('/Users/alicey/x and /Users/alice', paths)).toBe('/Users/alicey/x and ~');
      expect(redactLocalPaths('/Users/alice/.koda-runner-old/x', paths)).toBe('~/.koda-runner-old/x');
    });

    test('ignores a missing or root folder rather than redacting every slash', () => {
      expect(redactLocalPaths('/etc/hosts', { home: '/', tmp: [] })).toBe('/etc/hosts');
      expect(redactLocalPaths('/etc/hosts', { home: '', tmp: [''] })).toBe('/etc/hosts');
    });

    test('sanitizeDiagnostic applies the registered paths', () => {
      setDiagnosticLocalPaths(paths);
      try {
        expect(sanitizeDiagnostic('EACCES: open \'/Users/alice/.koda-runner/threads/t1/events\'', {}))
          .toBe('EACCES: open \'<runner-home>/threads/t1/events\'');
      } finally {
        setDiagnosticLocalPaths(undefined);
      }
    });
  });
});
