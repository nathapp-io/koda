/**
 * Type check of the API's specs (`tsconfig.spec.json`), against a list of the files that do not pass yet.
 *
 * `tsc --noEmit` (the `type-check` script) leaves specs out, so a spec's types rot unseen: a fixture keeps a field
 * the model dropped, a constructor gains an argument. The whole set cannot be fixed in one change, so the files that
 * fail today are listed in `type-check-spec.baseline.txt` and this check holds the line:
 *
 *   - a failing file the list does not have fails the check (fix the file; do not add it to the list);
 *   - a listed file that now passes fails the check too, until it is taken off the list, so the list only shrinks.
 *
 * A listed file may gain or lose errors without notice: the list is by file, not by error.
 *
 * A syntax error, or an error tsc reports without a file, stops tsc before it checks types. The other files then
 * look as if they pass, so such a run is reported on its own and never compared with the list.
 *
 * Usage: bun scripts/type-check-spec.ts            (check)
 *        bun scripts/type-check-spec.ts --update   (take the files that now pass, or are gone, off the list)
 *
 * `--update` never adds a file: with a failing file that is not listed it changes nothing and fails.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export interface Comparison {
  /** Files with errors that the list does not have. */
  unlisted: string[];
  /** Listed files with no error left. */
  cleared: string[];
}

const ERROR_LINE = /^(.+?)\(\d+,\d+\): error TS\d+:/;
const FILELESS_ERROR = /^error TS\d+:/;
/** Stands for an error tsc reports without a file (an unreadable config), so that it is never passed over. */
const NO_FILE = '<no file>';
const BASELINE_HEADER = [
  '# API spec files that do not pass `tsc -p tsconfig.spec.json` yet. Read by scripts/type-check-spec.ts.',
  '# Fix a file, then take it off this list: `bun run type-check:spec --update`. Never add a file by hand.',
];

const fileOf = (line: string): string | null => {
  const match = ERROR_LINE.exec(line);
  if (match) return match[1].replace(/\\/g, '/');
  return FILELESS_ERROR.test(line) ? NO_FILE : null;
};

const sortedUnique = (values: Iterable<string>): string[] => [...new Set(values)].sort();

/** The files tsc reported an error in, each once, sorted. */
export function failingFiles(output: string): string[] {
  return sortedUnique(output.split(/\r?\n/).map(fileOf).filter((file): file is string => file !== null));
}

export function parseBaseline(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
}

export function formatBaseline(files: string[]): string {
  return [...BASELINE_HEADER, ...sortedUnique(files)].join('\n') + '\n';
}

/** The listed files that still fail: what `--update` writes, so the list can only lose files. */
export function shrunkBaseline(failing: string[], baseline: string[]): string[] {
  const broken = new Set(failing);
  return sortedUnique(baseline.filter((file) => broken.has(file)));
}

/** Parser errors are TS1002 to TS1299. Later TS1xxx codes (TS1360, a failed `satisfies`) are ordinary type errors. */
const SYNTAX_ERROR = /^.+?\(\d+,\d+\): error TS1[0-2]\d{2}:/;

/**
 * The error lines of a run that cannot be compared with the list: a syntax error or an error without a file.
 * tsc skips the type errors of every file when it has one of these.
 */
export function blockingErrors(output: string): string[] {
  return output.split(/\r?\n/).filter((line) => FILELESS_ERROR.test(line) || SYNTAX_ERROR.test(line));
}

export function compareWithBaseline(failing: string[], baseline: string[]): Comparison {
  const listed = new Set(baseline);
  const broken = new Set(failing);
  return {
    unlisted: sortedUnique(failing.filter((file) => !listed.has(file))),
    cleared: sortedUnique(baseline.filter((file) => !broken.has(file))),
  };
}

/** The error lines of the given files, each with the indented lines that continue its message. */
function errorsOf(output: string, files: string[]): string[] {
  const wanted = new Set(files);
  const kept: string[] = [];
  let keeping = false;
  for (const line of output.split(/\r?\n/)) {
    const file = fileOf(line);
    if (file !== null) keeping = wanted.has(file);
    else if (!/^\s/.test(line)) keeping = false;
    if (keeping && line !== '') kept.push(line);
  }
  return kept;
}

export function report(
  comparison: Comparison,
  output: string,
  listedCount: number,
  exists: (file: string) => boolean = () => true,
): { ok: boolean; text: string } {
  const { unlisted } = comparison;
  const cleared = comparison.cleared.filter(exists);
  const gone = comparison.cleared.filter((file) => !exists(file));
  if (unlisted.length === 0 && cleared.length === 0 && gone.length === 0) {
    return { ok: true, text: `type-check:spec: no new failures (${listedCount} files still listed as not passing).\n` };
  }
  const parts: string[] = [];
  if (unlisted.length > 0) {
    parts.push(
      `type-check:spec: ${unlisted.length} file(s) fail the spec type check and are not on the list. Fix them`,
      '(a renamed file counts as a new one: it has to pass under its new name):',
      ...errorsOf(output, unlisted),
    );
  }
  const drop = '`bun run type-check:spec --update` (from apps/api) and commit type-check-spec.baseline.txt';
  if (cleared.length > 0) {
    parts.push(
      `type-check:spec: ${cleared.length} listed file(s) now pass. Take them off the list with`,
      `${drop}:`,
      ...cleared.map((file) => `  ${file}`),
    );
  }
  if (gone.length > 0) {
    parts.push(
      `type-check:spec: ${gone.length} listed file(s) no longer exist. Take them off the list with`,
      `${drop}:`,
      ...gone.map((file) => `  ${file}`),
    );
  }
  if (unlisted.length > 0 && (cleared.length > 0 || gone.length > 0)) {
    parts.push('type-check:spec: `--update` changes nothing until the files that are not on the list pass.');
  }
  return { ok: false, text: parts.join('\n') + '\n' };
}

function main(): void {
  const apiRoot = path.resolve(__dirname, '..');
  const baselinePath = path.join(apiRoot, 'type-check-spec.baseline.txt');
  const run = spawnSync('bunx', ['tsc', '-p', 'tsconfig.spec.json', '--pretty', 'false'], {
    cwd: apiRoot,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (run.error) {
    process.stderr.write(`type-check:spec: could not run tsc: ${run.error.message}\n`);
    process.exit(1);
  }
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  const failing = failingFiles(output);
  if (run.status !== 0 && failing.length === 0) {
    process.stderr.write(`type-check:spec: tsc failed without naming an error:\n${output}\n`);
    process.exit(1);
  }

  const blocking = blockingErrors(output);
  if (blocking.length > 0) {
    process.stderr.write(
      'type-check:spec: tsc stopped before it checked types, so this run says nothing about the list. Fix first:\n' +
        `${blocking.join('\n')}\n`,
    );
    process.exit(1);
  }

  const baseline = fs.existsSync(baselinePath) ? parseBaseline(fs.readFileSync(baselinePath, 'utf8')) : [];
  const comparison = compareWithBaseline(failing, baseline);
  const exists = (file: string): boolean => fs.existsSync(path.join(apiRoot, file));

  if (process.argv.includes('--update')) {
    if (comparison.unlisted.length > 0) {
      process.stderr.write(report(comparison, output, baseline.length, exists).text);
      process.exit(1);
    }
    const kept = shrunkBaseline(failing, baseline);
    fs.writeFileSync(baselinePath, formatBaseline(kept));
    process.stdout.write(
      `type-check:spec: took ${baseline.length - kept.length} file(s) off the list; ${kept.length} still listed.\n`,
    );
    return;
  }

  const result = report(comparison, output, baseline.length, exists);
  (result.ok ? process.stdout : process.stderr).write(result.text);
  if (!result.ok) process.exit(1);
}

if (require.main === module) {
  main();
}
