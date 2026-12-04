import { realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';

const MAX_DIAGNOSTIC = 800;
const TAIL_BYTES = 16_384;
const SECRET_NAME = /token|secret|password|api[_-]?key|authorization/i;

/** The runner machine's own folders, which a diagnostic leaving the machine must not name. */
export interface DiagnosticLocalPaths {
  readonly runnerHome?: string;
  readonly naxHome?: string;
  readonly home: string;
  /** The temp folder, and its resolved form where a symlink leads to it (macOS: /var -> /private/var). */
  readonly tmp: readonly string[];
}

function resolvedOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function osLocalPaths(home?: Pick<DiagnosticLocalPaths, 'runnerHome' | 'naxHome'>): DiagnosticLocalPaths {
  const tmp = tmpdir();
  return { ...home, home: homedir(), tmp: [tmp, resolvedOrSelf(tmp)] };
}

let localPaths: DiagnosticLocalPaths = osLocalPaths();

/**
 * Registers the runner's resolved homes, once at start (`run`). Until then, and after `undefined`, only the OS
 * home and temp folders are redacted.
 */
export function setDiagnosticLocalPaths(paths: DiagnosticLocalPaths | Pick<DiagnosticLocalPaths, 'runnerHome' | 'naxHome'> | undefined): void {
  localPaths = paths === undefined ? osLocalPaths() : 'home' in paths ? paths : osLocalPaths(paths);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The text with each local folder replaced by its placeholder, the longest folder first so the runner home wins
 * over the OS home that contains it. A folder matches only at a path boundary; an empty or root folder is skipped.
 */
export function redactLocalPaths(text: string, paths: DiagnosticLocalPaths = localPaths): string {
  const pairs: Array<readonly [string, string]> = [
    ...(paths.runnerHome === undefined ? [] : [[paths.runnerHome, '<runner-home>'] as const]),
    ...(paths.naxHome === undefined ? [] : [[paths.naxHome, '<nax-home>'] as const]),
    ...paths.tmp.map((dir) => [dir, '<tmp>'] as const),
    [paths.home, '~'] as const,
  ];
  const usable = pairs
    .map(([dir, label]) => [dir.replace(/[\\/]+$/, ''), label] as const)
    .filter(([dir]) => dir.length > 1)
    .sort((a, b) => b[0].length - a[0].length);
  return usable.reduce(
    (clean, [dir, label]) => clean.replace(new RegExp(`${escapeRegExp(dir)}(?=[\\\\/'"\\s:),;.\\]]|$)`, 'g'), label),
    text,
  );
}

/** Free text needs value redaction too: Logger.redact only handles structured field names. */
export function sanitizeDiagnostic(text: string, env: Readonly<Record<string, string | undefined>> = process.env): string {
  let clean = text
    // eslint-disable-next-line no-control-regex -- Normalize terminal formatting before matching secret values.
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex -- Remove controls before matching values split by nonprinting bytes.
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  const secrets = Object.entries(env).filter(([key, value]) => SECRET_NAME.test(key) && value && value.length >= 4)
    .map(([, value]) => value as string).sort((a, b) => b.length - a.length);
  for (const secret of secrets) clean = clean.split(secret).join('[redacted]');
  return redactLocalPaths(clean)
    .replace(/(https?:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, '$1[redacted]@')
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [redacted]')
    .replace(/\b((?:[A-Za-z0-9_-]*(?:token|secret|password|api[_-]?key)[A-Za-z0-9_-]*|authorization)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+|(?:bot)?\d{6,12}:[A-Za-z0-9_-]{20,})\b/g, '[redacted]')
    .trim().slice(0, MAX_DIAGNOSTIC);
}

/** Bounded I/O even for huge stderr files; diagnostic reads must never change a job's verdict. */
export async function readDiagnosticTail(path: string): Promise<string | null> {
  try {
    const file = await open(path, 'r');
    try {
      const info = await file.stat();
      if (!info.isFile()) return null;
      const start = Math.max(0, info.size - TAIL_BYTES);
      const buffer = Buffer.alloc(Math.min(info.size, TAIL_BYTES));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
      const text = buffer.subarray(0, bytesRead).toString('utf8');
      const complete = start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
      const lines = complete.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-5);
      return sanitizeDiagnostic(lines.join('\n')) || null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}
