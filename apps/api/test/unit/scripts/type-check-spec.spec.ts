import { describe, expect, it } from 'vitest';
import { blockingErrors, compareWithBaseline, failingFiles, formatBaseline, parseBaseline, report, shrunkBaseline } from '../../../scripts/type-check-spec';

const output = [
  "test/unit/a.spec.ts(12,3): error TS2322: Type 'string' is not assignable to type 'number'.",
  "  Type 'string' is not assignable to type 'number'.",
  "src/b/c.spec.ts(4,10): error TS2554: Expected 2 arguments, but got 1.",
  "test/unit/a.spec.ts(40,1): error TS2304: Cannot find name 'x'.",
  "../runner/src/d.ts(9,9): error TS2339: Property 'detail' does not exist on type '{ ok: true; }'.",
  '',
].join('\n');

describe('failingFiles', () => {
  it('names each file once, sorted, and skips the continuation lines of a message', () => {
    expect(failingFiles(output)).toEqual(['../runner/src/d.ts', 'src/b/c.spec.ts', 'test/unit/a.spec.ts']);
  });

  it('finds none in a clean run', () => {
    expect(failingFiles('')).toEqual([]);
  });

  it('reads Windows separators as the same file', () => {
    expect(failingFiles("src\\b\\c.spec.ts(4,10): error TS2554: Expected 2 arguments, but got 1.")).toEqual(['src/b/c.spec.ts']);
  });

  it('reports an error that names no file, so it cannot pass unseen', () => {
    expect(failingFiles("error TS5083: Cannot read file 'tsconfig.spec.json'.")).toEqual(['<no file>']);
  });
});

describe('the baseline file', () => {
  it('ignores comments and blank lines', () => {
    expect(parseBaseline('# a note\n\nsrc/b/c.spec.ts\n  test/unit/a.spec.ts  \n')).toEqual(['src/b/c.spec.ts', 'test/unit/a.spec.ts']);
  });

  it('writes what it reads', () => {
    const files = ['src/b/c.spec.ts', 'test/unit/a.spec.ts'];
    expect(parseBaseline(formatBaseline(files))).toEqual(files);
  });

  it('writes the files sorted, one per line, under a header', () => {
    const text = formatBaseline(['test/unit/a.spec.ts', 'src/b/c.spec.ts']);
    expect(text.startsWith('#')).toBe(true);
    expect(text.endsWith('src/b/c.spec.ts\ntest/unit/a.spec.ts\n')).toBe(true);
  });
});

describe('compareWithBaseline', () => {
  it('passes when the failing files are exactly the listed ones', () => {
    expect(compareWithBaseline(['a', 'b'], ['b', 'a'])).toEqual({ unlisted: [], cleared: [] });
  });

  it('names a failing file the list does not have', () => {
    expect(compareWithBaseline(['a', 'b', 'c'], ['a', 'b'])).toEqual({ unlisted: ['c'], cleared: [] });
  });

  it('names a listed file that now passes, so the list only ever shrinks', () => {
    expect(compareWithBaseline(['a'], ['a', 'b'])).toEqual({ unlisted: [], cleared: ['b'] });
  });
});

describe('report', () => {
  it('says nothing is wrong when the two lists agree', () => {
    const result = report({ unlisted: [], cleared: [] }, output, 3);
    expect(result.ok).toBe(true);
    expect(result.text).toContain('3');
  });

  it('fails on an unlisted file and prints only that file\'s errors', () => {
    const result = report({ unlisted: ['src/b/c.spec.ts'], cleared: [] }, output, 3);
    expect(result.ok).toBe(false);
    expect(result.text).toContain('src/b/c.spec.ts(4,10): error TS2554');
    expect(result.text).not.toContain('test/unit/a.spec.ts(12,3)');
  });

  it('keeps the continuation lines of an unlisted file\'s error', () => {
    const result = report({ unlisted: ['test/unit/a.spec.ts'], cleared: [] }, output, 3);
    expect(result.text).toContain("  Type 'string' is not assignable to type 'number'.");
    expect(result.text).not.toContain('TS2554');
  });

  it('fails on a cleared file and says how to drop it from the list', () => {
    const result = report({ unlisted: [], cleared: ['test/unit/a.spec.ts'] }, output, 3);
    expect(result.ok).toBe(false);
    expect(result.text).toContain('test/unit/a.spec.ts');
    expect(result.text).toContain('--update');
  });
});

describe('shrunkBaseline', () => {
  it('keeps the listed files that still fail', () => {
    expect(shrunkBaseline(['a', 'c'], ['a', 'b', 'c'])).toEqual(['a', 'c']);
  });

  it('never adds a failing file the list does not have', () => {
    expect(shrunkBaseline(['a', 'new'], ['a', 'b'])).toEqual(['a']);
  });
});

describe('blockingErrors', () => {
  it('finds none among type errors', () => {
    expect(blockingErrors(output)).toEqual([]);
  });

  it('finds a syntax error, after which tsc checks no types', () => {
    const line = "src/b/c.spec.ts(4,10): error TS1005: ';' expected.";
    expect(blockingErrors(`${output}${line}\n`)).toEqual([line]);
  });

  it('finds an error that names no file', () => {
    const line = "error TS5083: Cannot read file 'tsconfig.spec.json'.";
    expect(blockingErrors(line)).toEqual([line]);
  });

  it('does not take a failed `satisfies` (TS1360), a type error, for a syntax error', () => {
    expect(blockingErrors("src/b/c.spec.ts(4,10): error TS1360: Type '{}' does not satisfy the expected type 'A'.")).toEqual([]);
  });

  it('does not take a five-digit code that starts with 1 for a syntax error', () => {
    expect(blockingErrors("src/b/c.spec.ts(4,10): error TS18048: 'event' is possibly 'undefined'.")).toEqual([]);
  });
});

describe('report, for a listed file that is gone', () => {
  const gone = (file: string): boolean => file !== 'src/old.spec.ts';

  it('says the file no longer exists instead of that it passes', () => {
    const result = report({ unlisted: [], cleared: ['src/old.spec.ts', 'src/fixed.spec.ts'] }, output, 3, gone);
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/1 listed file\(s\) no longer exist[\s\S]*src\/old\.spec\.ts/);
    expect(result.text).toMatch(/1 listed file\(s\) now pass[\s\S]*src\/fixed\.spec\.ts/);
  });

  it('says that the list cannot be updated while an unlisted file fails', () => {
    const result = report({ unlisted: ['src/b/c.spec.ts'], cleared: ['src/old.spec.ts'] }, output, 3, gone);
    expect(result.text).toContain('`--update` changes nothing until');
    expect(result.text).toContain('renamed');
  });
});
