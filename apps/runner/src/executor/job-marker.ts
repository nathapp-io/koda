// apps/runner/src/executor/job-marker.ts
import { delimiter, resolve, sep } from 'node:path';
import { jobDirFor } from '../paths/safe-segment';

/**
 * operator-leftovers US-002: the mark of a job's processes. A job's nax start carries the marker of its job as the
 * last PATH entry, and every process it starts inherits that entry, so a process found on the host later can be
 * traced back to the job that started it. The file itself never exists: a name that is never a command and never a
 * lookup hit, only a value handed on from parent to child.
 */
const MARKER_FILE = 'koda-job';

/** `<workspace>/.jobs/<jobId>/koda-job`. Nothing ever exists at this path. */
export function jobMarker(workspaceRoot: string, jobId: string): string {
  return `${jobDirFor(workspaceRoot, jobId)}${sep}${MARKER_FILE}`;
}

/** `<resolved workspace root>/.jobs/`: the folder every marker of this workspace root stands under. */
function markersRoot(workspaceRoot: string): string {
  return `${resolve(workspaceRoot)}${sep}.jobs${sep}`;
}

/**
 * The job whose marker one entry is, or null. Only an entry `jobMarker` itself would build for this workspace root
 * counts: a folder named like a marker, a longer path or a segment `jobDirFor` refuses marks no job of this runner.
 */
function jobIdOfEntry(entry: string, workspaceRoot: string, root: string): string | null {
  if (!entry.startsWith(root) || !entry.endsWith(`${sep}${MARKER_FILE}`)) return null;
  const jobId = entry.slice(root.length, entry.length - MARKER_FILE.length - 1);
  try {
    return jobMarker(workspaceRoot, jobId) === entry ? jobId : null;
  } catch {
    return null;
  }
}

/** The PATH value without any entry that is a marker under this workspace root. */
export function withoutJobMarkers(path: string, workspaceRoot: string): string {
  if (path === '') return '';
  const root = markersRoot(workspaceRoot);
  return path.split(delimiter).filter((entry) => jobIdOfEntry(entry, workspaceRoot, root) === null).join(delimiter);
}

/** `withoutJobMarkers`, and then the marker of the job as the last entry. */
export function withJobMarker(path: string, workspaceRoot: string, jobId: string): string {
  const without = withoutJobMarkers(path, workspaceRoot);
  const marker = jobMarker(workspaceRoot, jobId);
  return without === '' ? marker : `${without}${delimiter}${marker}`;
}

/**
 * The ids of the jobs whose marker under this workspace root stands in any value of the environment. A runner started
 * from inside a job, or from a service file written there, carries the marker of that job in its own environment;
 * every process it starts would count as a leftover of it, live jobs included. Each value is read as a list of
 * entries, the way PATH and every variable that holds a copy of it are written.
 */
export function inheritedJobIds(env: Readonly<Record<string, string | undefined>>, workspaceRoot: string): Set<string> {
  const root = markersRoot(workspaceRoot);
  const found = new Set<string>();
  for (const value of Object.values(env)) {
    if (typeof value !== 'string' || value === '') continue;
    for (const entry of value.split(delimiter)) {
      const jobId = jobIdOfEntry(entry, workspaceRoot, root);
      if (jobId !== null) found.add(jobId);
    }
  }
  return found;
}

/**
 * Review B3: the characters an entry of a block of text can start after and end before. A marker stands as an
 * entry of its own: after the start of the text, a `:`, an `=` or a NUL — and, since a listing of `ps -E`
 * separates its variables by spaces and escapes nothing inside a value, beside a space.
 */
const isEntryStart = (character: string | undefined): boolean =>
  character === undefined || character === delimiter || character === '=' || character === '\0' || /\s/.test(character);
const isEntryEnd = (character: string | undefined): boolean =>
  character === undefined || character === delimiter || character === '\0' || /\s/.test(character);

/**
 * The ids of the jobs whose marker under this workspace root stands in one block of text, such as the environment
 * a listing of `ps -E` prints. `inheritedJobIds` reads a whole environment and splits each value at the path
 * delimiter, which loses a marker whose workspace root holds a space: the root is part of the marker, while `ps`
 * separates its variables by spaces and does not quote a space inside a value. So the marker is looked for whole
 * here, and the characters around it only say whether it stands as an entry of its own.
 */
export function jobIdsInText(text: string, workspaceRoot: string): Set<string> {
  const root = markersRoot(workspaceRoot);
  const found = new Set<string>();
  for (let at = text.indexOf(root); at >= 0; at = text.indexOf(root, at + root.length)) {
    if (!isEntryStart(text[at - 1])) continue;
    const rest = text.slice(at + root.length);
    const slash = rest.indexOf(sep);
    // Nothing before the first separator: the text ends inside the marker, or holds no job id at all.
    if (slash <= 0) continue;
    const jobId = rest.slice(0, slash);
    const marker = `${root}${jobId}${sep}${MARKER_FILE}`;
    if (text.slice(at, at + marker.length) !== marker || !isEntryEnd(text[at + marker.length])) continue;
    try {
      // Only what `jobMarker` itself would build for this workspace root counts, as for a whole PATH entry.
      if (jobMarker(workspaceRoot, jobId) !== marker) continue;
    } catch {
      continue;
    }
    found.add(jobId);
  }
  return found;
}
