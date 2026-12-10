import { describe, expect, it } from 'vitest';
import { parsePrCommand } from './pr-command';

describe('parsePrCommand', () => {
  it('AC-1: parses the exact review command', () => {
    expect(parsePrCommand('/koda review')).toBe('review');
  });

  it('AC-2: trims and compares case-insensitively with flexible internal spaces', () => {
    expect(parsePrCommand('  /KODA   Fix  \nmore text')).toBe('fix');
  });

  it('AC-3: skips blank leading lines', () => {
    expect(parsePrCommand('\n\n/koda review')).toBe('review');
  });

  it('AC-4: rejects trailing command text', () => {
    expect(parsePrCommand('/koda review now')).toBeNull();
  });

  it('AC-5: rejects commands that are not the first nonblank line', () => {
    expect(parsePrCommand('please /koda review')).toBeNull();
  });

  it('AC-6: rejects koda-generated reply text', () => {
    expect(parsePrCommand('koda: review started (job j1).')).toBeNull();
  });

  it('AC-7: rejects an overlong first nonblank line', () => {
    expect(parsePrCommand(`${'x'.repeat(201)}\n/koda review`)).toBeNull();
  });
});
