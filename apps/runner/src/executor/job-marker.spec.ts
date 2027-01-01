// apps/runner/src/executor/job-marker.spec.ts
import { describe, expect, test } from 'bun:test';
import { delimiter } from 'node:path';
import { PathError } from '../paths/safe-segment';
import { inheritedJobIds, jobIdsInText, jobMarker, withJobMarker, withoutJobMarkers } from './job-marker';

const WS = '/ws';
const OTHER = '/other';

describe('jobMarker', () => {
  test('AC-11: a job id with a segment that escapes its folder is refused, as jobDirFor refuses it', () => {
    expect(() => jobMarker(WS, '../other')).toThrow(PathError);
    expect(() => jobMarker(WS, '../other')).toThrow(new Error('invalid jobId'));
    expect(() => jobMarker(WS, '')).toThrow(new Error('invalid jobId'));
    expect(() => jobMarker(WS, 'a/b')).toThrow(new Error('invalid jobId'));
  });

  test('is the file that never exists, in the job folder under the workspace root', () => {
    expect(jobMarker(WS, 'job-1')).toBe('/ws/.jobs/job-1/koda-job');
  });
});

describe('withJobMarker', () => {
  test('AC-1: appends the marker of the job as the last entry', () => {
    expect(withJobMarker('/usr/bin:/bin', WS, 'job-1')).toBe('/usr/bin:/bin:/ws/.jobs/job-1/koda-job');
  });

  test('AC-6: the marker of another job that stood in the given value is gone', () => {
    const marked = withJobMarker(`/usr/bin:/bin${delimiter}${jobMarker(WS, 'job-old')}`, WS, 'job-1');
    expect(marked).toBe('/usr/bin:/bin:/ws/.jobs/job-1/koda-job');
    expect(marked.split(delimiter)).not.toContain(jobMarker(WS, 'job-old'));
  });

  test('a value that already holds this job\'s marker leaves one, at the end', () => {
    const once = withJobMarker('/usr/bin:/bin', WS, 'job-1');
    expect(withJobMarker(once, WS, 'job-1')).toBe(once);
    expect(withJobMarker(`${jobMarker(WS, 'job-1')}:/usr/bin:/bin:${jobMarker(WS, 'job-1')}`, WS, 'job-1'))
      .toBe('/usr/bin:/bin:/ws/.jobs/job-1/koda-job');
  });

  test('a marker under another workspace root is kept, and the job\'s own still goes last', () => {
    const foreign = jobMarker(OTHER, 'job-9');
    expect(withJobMarker(`/usr/bin:/bin${delimiter}${foreign}`, WS, 'job-1'))
      .toBe(`/usr/bin:/bin${delimiter}${foreign}${delimiter}/ws/.jobs/job-1/koda-job`);
  });

  test('an empty value takes the marker alone, with no leading separator', () => {
    expect(withJobMarker('', WS, 'job-1')).toBe('/ws/.jobs/job-1/koda-job');
  });
});

describe('withoutJobMarkers', () => {
  test('AC-10: a value that holds no marker is answered unchanged, in its order', () => {
    expect(withoutJobMarkers('/usr/bin:/bin', WS)).toBe('/usr/bin:/bin');
    expect(withoutJobMarkers('/usr/local/bin:/usr/bin:/bin:/opt/tools', WS)).toBe('/usr/local/bin:/usr/bin:/bin:/opt/tools');
  });

  test('AC-7: a marker under another workspace root is kept', () => {
    const foreign = jobMarker(OTHER, 'job-1');
    expect(withoutJobMarkers(`/usr/bin${delimiter}${foreign}${delimiter}/bin`, WS)).toBe(`/usr/bin${delimiter}${foreign}${delimiter}/bin`);
  });

  test('every marker under this workspace root goes, and nothing else', () => {
    const value = [jobMarker(WS, 'job-1'), '/usr/bin', jobMarker(WS, 'job-2'), '/bin', jobMarker(WS, 'job-1')].join(delimiter);
    expect(withoutJobMarkers(value, WS)).toBe('/usr/bin:/bin');
  });

  test('a folder that is not a job marker stays: the job folder itself, a file beside it, a longer name', () => {
    const kept = ['/ws/.jobs/job-1', '/ws/.jobs/job-1/koda-job/x', '/ws/.jobs/job-1/koda-job-2', '/ws/.jobs/koda-job', '/usr/bin'];
    expect(withoutJobMarkers(kept.join(delimiter), WS)).toBe(kept.join(delimiter));
  });

  test('empty entries of the value are entries of their own and stay where they were', () => {
    // `:marker:/usr/bin:` is the four entries `''`, the marker, `/usr/bin` and `''`: the two empty ones stay.
    expect(withoutJobMarkers(`:${jobMarker(WS, 'job-1')}:/usr/bin:`, WS)).toBe(':/usr/bin:');
  });

  test('a relative workspace root is resolved the way jobMarker resolves it', () => {
    expect(withoutJobMarkers(`/usr/bin${delimiter}${jobMarker(WS, 'job-1')}`, `${WS}/./`)).toBe('/usr/bin');
  });
});

describe('inheritedJobIds', () => {
  test('AC-9: a marker in a variable other than PATH is answered, and one under another workspace root is not', () => {
    const env = {
      PATH: '/usr/bin:/bin',
      PATH_COPY: `/usr/local/bin${delimiter}${jobMarker(WS, 'job-1')}`,
      FOREIGN: `/usr/local/bin${delimiter}${jobMarker(OTHER, 'job-2')}`,
      HOME: '/home/runner',
    };
    expect(inheritedJobIds(env, WS)).toEqual(new Set(['job-1']));
  });

  test('every job whose marker stands anywhere in the environment, each once', () => {
    const env = {
      PATH: `${jobMarker(WS, 'job-1')}${delimiter}/usr/bin`,
      PATH_COPY: `${jobMarker(WS, 'job-1')}${delimiter}${jobMarker(WS, 'job-2')}`,
      THIRD: jobMarker(WS, 'job-3'),
      UNSET: undefined,
    };
    expect(inheritedJobIds(env, WS)).toEqual(new Set(['job-1', 'job-2', 'job-3']));
  });

  test('an environment with no marker answers an empty set', () => {
    expect(inheritedJobIds({ PATH: '/usr/bin:/bin', HOME: '/home/runner', EMPTY: '' }, WS)).toEqual(new Set());
    expect(inheritedJobIds({}, WS)).toEqual(new Set());
  });

  test('a value that merely holds the marker as part of another path is not a marker of a job', () => {
    const env = { ODD: `/ws/.jobs/job-1/koda-job/extra${delimiter}/ws/.jobs/job-1/koda-job-2` };
    expect(inheritedJobIds(env, WS)).toEqual(new Set());
  });
});

/** Review B3: the environment of a `ps -E` listing is one block of text, its variables separated by spaces. */
describe('jobIdsInText', () => {
  test('a marker of a workspace root that holds a space is found whole', () => {
    const root = '/Users/user/Build Jobs';
    const text = `HOME=/Users/user PATH=/usr/bin:/bin:${jobMarker(root, 'job-1')} LANG=en_US.UTF-8`;
    expect(jobIdsInText(text, root)).toEqual(new Set(['job-1']));
  });

  test('a marker stands as an entry of its own, after a separator or beside a space', () => {
    const text = `A=${jobMarker(WS, 'job-1')} B=/x:${jobMarker(WS, 'job-2')}:${jobMarker(WS, 'job-3')} C=${jobMarker(WS, 'job-1')}`;
    expect(jobIdsInText(text, WS)).toEqual(new Set(['job-1', 'job-2', 'job-3']));
  });

  test('a marker under another workspace root, a longer path and a folder that is no job segment mark nothing', () => {
    const root = '/Users/user/Build Jobs';
    const text = [
      `PATH=${jobMarker(OTHER, 'job-1')}`,
      `ODD=${jobMarker(root, 'job-1')}/extra`,
      `LONG=/x${jobMarker(root, 'job-1')}`,
      `BAD=${root}/.jobs/../koda-job`,
      `SPACE=${root}/.jobs/bad id/koda-job`,
      `SHORT=${root}/.jobs/job-1`,
    ].join(' ');
    expect(jobIdsInText(text, root)).toEqual(new Set());
  });
});
