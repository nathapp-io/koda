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
