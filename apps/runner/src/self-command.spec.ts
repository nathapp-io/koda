import { describe, expect, test } from 'bun:test';
import { helperCommand, selfCommand } from './self-command';

const BUN = '/home/u/.bun/bin/bun';
const MAIN = '/repo/apps/runner/src/main.ts';

describe('selfCommand (D84)', () => {
  test('a compiled binary runs itself', () => {
    expect(selfCommand('/usr/local/bin/koda-runner', '/$bunfs/root/koda-runner')).toEqual(['/usr/local/bin/koda-runner']);
  });
  test('from source it is bun plus the entry file', () => {
    expect(selfCommand(BUN, MAIN)).toEqual([BUN, MAIN]);
  });
});

describe('helperCommand', () => {
  test('from source, bun is told to read no bunfig.toml and no .env', () => {
    expect(helperCommand(BUN, MAIN)).toEqual([BUN, '--config=/dev/null', '--no-env-file', MAIN]);
  });
  test('a compiled binary runs itself', () => {
    expect(helperCommand('/usr/local/bin/koda-runner', '/$bunfs/root/koda-runner')).toEqual(['/usr/local/bin/koda-runner']);
  });
});
