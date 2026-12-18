import type { EmbedderTool } from '@nathapp/nax-agent';
import { constants } from 'node:fs';
import { open, lstat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { Git, GitOptions } from '../../executor/git';
import { runGitRecords } from '../../executor/git-records';
import { firstLine } from '../../errors';
import { assertRelativePath } from '../../paths/safe-segment';
import type { ProjectWorktreeEntry, ProjectWorktreeSet } from '../project-worktrees';
import { CappedLines, checkGlob, fieldOf, FileListing, InvalidToolInput, joinCapped, refused, refuseInvalidInput, symlinkOnPath } from '../tools/shared';
import { checkFixed, checkMax, checkPattern, collectGrep, GREP_ARGS, SEARCH_MAX_BYTES } from '../tools/grep-output';
import type { ThreadToolResult } from '../tools/types';

/** A repository readable through one of its pinned commits, held in a bare mirror at `gitDir`. */
export interface ProjectCodePin {
  /** `owner/name`, as the agent names it. */
  readonly repo: string;
  readonly sha: string;
  readonly gitDir: string;
}

export interface ProjectCodeToolContext {
  readonly pins: readonly ProjectCodePin[];
  readonly unavailable: readonly { readonly repo: string; readonly reason: string }[];
  /** US-011: project worktrees this session could not prepare, each reported by `list_repos` with its reason. */
  readonly worktreeUnavailable?: readonly { readonly repo: string; readonly reason: string }[];
  /**
   * US-012: the session's worktrees. A repository that has one is read from that checkout's live files instead of its
   * pinned mirror; a repository with none keeps reading the mirror.
   */
  readonly worktrees?: ProjectWorktreeSet;
  readonly git: Git;
  readonly searchTimeoutMs: number;
  readonly nowMs: () => number;
}

/** R-L6: the most bytes of one worktree file a read scans; the rest is not read and the answer is marked cut. */
export const WORKTREE_READ_MAX_BYTES = 8 * 1024 * 1024;
const LIST_MAX_ENTRIES = 2_000;
const LIST_MAX_BYTES = 262_144;
/** A NUL in this many leading characters marks the content binary. */
const BINARY_SCAN_CHARS = 8_000;
const SYMLINK_MODE = '120000';
/** Bytes a worktree file is read in: the file is streamed, never loaded whole. */
const WORKTREE_READ_CHUNK = 64 * 1024;

/** Where one repository is read from: its worktree when the session has one, else its pinned mirror. */
type CodeTarget =
  | { readonly kind: 'worktree'; readonly entry: ProjectWorktreeEntry }
  | { readonly kind: 'pin'; readonly pin: ProjectCodePin };

function targetFor(ctx: ProjectCodeToolContext, repo: unknown): CodeTarget | undefined {
  if (typeof repo !== 'string') return undefined;
  const entry = ctx.worktrees?.find(repo);
  if (entry !== undefined) return { kind: 'worktree', entry };
  const pin = pinFor(ctx, repo);
  return pin === undefined ? undefined : { kind: 'pin', pin };
}

function pinFor(ctx: ProjectCodeToolContext, repo: unknown): ProjectCodePin | undefined {
  return ctx.pins.find((pin) => pin.repo === repo);
}

/** Every git call reads a pin: the mirror as cwd, no system config, and the search timeout. */
function gitOptions(ctx: ProjectCodeToolContext, pin: ProjectCodePin): GitOptions {
  return { cwd: pin.gitDir, env: { GIT_CONFIG_NOSYSTEM: '1' }, timeoutMs: ctx.searchTimeoutMs };
}

/** A git call inside a worktree: the checkout as cwd, the same isolated config and the same timeout. */
function worktreeGitOptions(ctx: ProjectCodeToolContext, entry: ProjectWorktreeEntry): GitOptions {
  return { cwd: entry.dir, env: { GIT_CONFIG_NOSYSTEM: '1' }, timeoutMs: ctx.searchTimeoutMs };
}

async function listRepos(ctx: ProjectCodeToolContext): Promise<ThreadToolResult> {
  const lines = [
    ...ctx.pins.map((pin) => `${pin.repo} @ ${pin.sha.slice(0, 7)}`),
    ...ctx.unavailable.map((entry) => `${entry.repo} unavailable (${entry.reason})`),
    // US-011: a project repository whose worktree could not be prepared is named with what went wrong, so the agent
    // does not offer to write into a checkout that is not there.
    ...(ctx.worktreeUnavailable ?? []).map((entry) => `${entry.repo}: worktree unavailable: ${entry.reason}`),
    // US-012: the checkouts the session can read and write, so the agent knows which repositories it may name.
    ...(ctx.worktrees?.entries() ?? []).map((entry) => `${entry.repo}: worktree on feat/${entry.feature}`),
  ];
  return { content: lines.length > 0 ? lines.join('\n') : 'no repositories' };
}

async function listFiles(ctx: ProjectCodeToolContext, input: unknown): Promise<ThreadToolResult> {
  const rawDir = fieldOf(input, 'dir');
  const dir = rawDir === undefined ? undefined : assertRelativePath('dir', rawDir);
  const rawGlob = fieldOf(input, 'glob');
  const glob = rawGlob === undefined ? undefined : checkGlob(rawGlob);
  const target = targetFor(ctx, fieldOf(input, 'repo'));
  if (target === undefined) return refused('unknown repo');

  const matcher = glob === undefined ? undefined : new Bun.Glob(glob);
  const listing = new FileListing(LIST_MAX_ENTRIES, LIST_MAX_BYTES);
  const keep = (path: string | null): boolean => {
    if (path === null || (path.length > 0 && (dir === undefined || path.startsWith(`${dir}/`))
      && (matcher === undefined || matcher.match(path)))) listing.add(path);
    return true;
  };
  const result = target.kind === 'worktree'
    // US-012: the live files of the checkout — what the pinned commit holds plus what the agent (or the branch) wrote
    // there — never the mirror's pinned tree.
    ? await runGitRecords(ctx.git, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      worktreeGitOptions(ctx, target.entry), { delimiter: '\0', maxRecordBytes: LIST_MAX_BYTES, onRecord: keep })
    : await runGitRecords(ctx.git, ['ls-tree', '-r', '-z', '--name-only', target.pin.sha], gitOptions(ctx, target.pin),
      { delimiter: '\0', maxRecordBytes: LIST_MAX_BYTES, onRecord: keep });
  const command = target.kind === 'worktree' ? 'git ls-files' : 'git ls-tree';
  if (result.code !== 0) return refused(firstLine(result.stderr) || `${command} exited ${result.code}`);
  return { content: listing.content() };
}

async function search(ctx: ProjectCodeToolContext, input: unknown): Promise<ThreadToolResult> {
  const pattern = checkPattern(fieldOf(input, 'pattern'));
  const rawGlob = fieldOf(input, 'glob');
  const glob = rawGlob === undefined ? undefined : checkGlob(rawGlob);
  const max = checkMax(fieldOf(input, 'max'));
  const fixed = checkFixed(fieldOf(input, 'fixed'));
  const rawRepo = fieldOf(input, 'repo');
  const named = rawRepo === undefined ? undefined : targetFor(ctx, rawRepo);
  if (rawRepo !== undefined && named === undefined) return refused('unknown repo');
  const held = ctx.worktrees?.entries() ?? [];
  // An unnamed search covers every repository once: a repository with a worktree is searched there, not in its mirror.
  const targets: readonly CodeTarget[] = named === undefined
    ? [
      ...ctx.pins.filter((pin) => held.every((entry) => entry.repo !== pin.repo))
        .map((pin): CodeTarget => ({ kind: 'pin', pin })),
      ...held.map((entry): CodeTarget => ({ kind: 'worktree', entry })),
    ]
    : [named];

  const startedAt = ctx.nowMs();
  const hits = new CappedLines(SEARCH_MAX_BYTES, max);
  for (const target of targets) {
    // A worktree is searched on disk (its live files, tracked and untracked alike); a mirror at its pinned sha.
    const args = target.kind === 'worktree'
      ? [...GREP_ARGS, '--untracked', fixed ? '-F' : '-E', '-e', pattern]
      : [...GREP_ARGS, fixed ? '-F' : '-E', '-e', pattern, target.pin.sha];
    if (glob !== undefined) args.push('--', `:(glob)${glob}`);
    const failed = await collectGrep(ctx.git, args,
      target.kind === 'worktree' ? worktreeGitOptions(ctx, target.entry) : gitOptions(ctx, target.pin),
      () => ctx.nowMs() - startedAt >= ctx.searchTimeoutMs, hits,
      // A pin's hits carry its sha, which is replaced by the repository name; a worktree's hits carry only the path.
      target.kind === 'worktree' ? undefined : { from: `${target.pin.sha}:`, to: `${target.pin.repo}:` },
      target.kind === 'worktree' ? `${target.entry.repo}:` : undefined);
    if (failed !== undefined) return failed;
    if (hits.cut) break;
  }
  return { content: hits.lines.length === 0 && !hits.cut ? 'no matches' : hits.content() };
}

function checkStartLine(value: unknown): number {
  if (value === undefined) return 1;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new InvalidToolInput('invalid lines');
  return value;
}

function checkEndLine(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new InvalidToolInput('invalid lines');
  return value;
}

/** The header and the requested line window of a file: `repo:path@<sha|worktree> lines a-b of n`. */
function fileWindow(
  repo: string, path: string, at: string, lines: readonly string[], total: number, cut: boolean,
  startLine: number, endLine: number | undefined,
): ThreadToolResult {
  // An empty file has no line 1: only the default start defaults to its 0-0 window.
  if (total === 0 ? startLine > 1 : startLine > total) return refused('invalid lines');
  const first = total === 0 ? 0 : startLine;
  const last = total === 0 ? 0 : Math.min(endLine ?? total, total);
  const header = `${repo}:${path}@${at} lines ${first}-${last} of ${total}`;
  return { content: joinCapped([header, ...lines], SEARCH_MAX_BYTES, cut) };
}

type DiskRead = { readonly ok: true; readonly lines: readonly string[]; readonly total: number; readonly cut: boolean };

/**
 * US-012: the live content of one worktree file, read the way `git cat-file` reads a blob of the mirror. A missing
 * file, a directory and a symlink are refused as before, a NUL in the first characters marks binary content, and the
 * requested window is kept under the same byte cap while the rest of the file is only counted.
 */
async function readWorktreeFile(
  root: string, path: string, startLine: number, endLine: number | undefined,
): Promise<DiskRead | { readonly ok: false; readonly reason: string }> {
  // Every component of the path is checked: a symlinked directory in the middle of it leaves the worktree just as a
  // symlinked file does, and neither is a file of this checkout (the mirror's tree answers `not a file` for both).
  if (await symlinkOnPath(root, path) !== null) return { ok: false, reason: 'not a file' };
  const full = join(root, path);
  const info = await lstat(full).catch(() => null);
  if (info === null) return { ok: false, reason: 'not found' };
  if (!info.isFile()) return { ok: false, reason: 'not a file' };

  const lines: string[] = [];
  let bytes = 0;
  let cut = false;
  let total = 0;
  const take = (line: string | null): void => {
    total++;
    if (cut || total < startLine || (endLine !== undefined && total > endLine)) return;
    if (line === null) { cut = true; return; }
    const next = bytes + (lines.length > 0 ? 1 : 0) + Buffer.byteLength(line, 'utf8');
    if (next > SEARCH_MAX_BYTES) {
      cut = true;
      return;
    }
    lines.push(line);
    bytes = next;
  };

  // R-L6: `O_NONBLOCK` keeps a FIFO swapped in after the `lstat` from parking the open, `O_NOFOLLOW` refuses a symlink
  // swapped in at the last component, and the opened handle (not the path) is what is checked and read.
  let handle: FileHandle;
  try {
    handle = await open(full, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not found' : 'not a file' };
  }
  try {
    if (!(await handle.stat()).isFile()) return { ok: false, reason: 'not a file' };
    const decoder = new StringDecoder('utf8');
    const buffer = new Uint8Array(WORKTREE_READ_CHUNK);
    let scanned = '';
    let pending = '';
    let pendingBytes = 0;
    let oversized = false;
    // Scan each chunk once. An oversized record is discarded through its delimiter, even outside the window.
    const consume = (text: string): void => {
      let offset = 0;
      while (offset < text.length) {
        const newline = text.indexOf('\n', offset);
        const end = newline === -1 ? text.length : newline;
        if (!oversized) {
          const part = text.slice(offset, end);
          pendingBytes += Buffer.byteLength(part, 'utf8');
          if (pendingBytes > SEARCH_MAX_BYTES) {
            pending = '';
            oversized = true;
          } else pending += part;
        }
        if (newline === -1) break;
        take(oversized ? null : pending);
        pending = '';
        pendingBytes = 0;
        oversized = false;
        offset = end + 1;
      }
    };
    let readBytes = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      readBytes += bytesRead;
      // R-L6: a file past the cap is read no further; the window so far is returned as cut.
      if (readBytes > WORKTREE_READ_MAX_BYTES) { cut = true; break; }
      const text = decoder.write(Buffer.from(buffer.buffer, buffer.byteOffset, bytesRead));
      if (scanned.length < BINARY_SCAN_CHARS) {
        scanned += text.slice(0, BINARY_SCAN_CHARS - scanned.length);
        if (scanned.slice(0, BINARY_SCAN_CHARS).includes('\0')) return { ok: false, reason: 'binary file' };
      }
      consume(text);
    }
    consume(decoder.end());
    if (oversized || pending.length > 0) take(oversized ? null : pending);
  } finally {
    await handle.close();
  }
  return { ok: true, lines, total, cut };
}

async function readFile(ctx: ProjectCodeToolContext, input: unknown): Promise<ThreadToolResult> {
  const path = assertRelativePath('path', fieldOf(input, 'path'));
  const startLine = checkStartLine(fieldOf(input, 'startLine'));
  const endLine = checkEndLine(fieldOf(input, 'endLine'));
  if (endLine !== undefined && endLine < startLine) throw new InvalidToolInput('invalid lines');
  const target = targetFor(ctx, fieldOf(input, 'repo'));
  if (target === undefined) return refused('unknown repo');
  if (target.kind === 'worktree') {
    const read = await readWorktreeFile(target.entry.dir, path, startLine, endLine);
    if (!read.ok) return refused(read.reason);
    return fileWindow(target.entry.repo, path, 'worktree', read.lines, read.total, read.cut, startLine, endLine);
  }
  const pin = target.pin;

  const options = gitOptions(ctx, pin);
  const treeEntry: { line: string | null } = { line: null };
  const tree = await runGitRecords(ctx.git, ['ls-tree', '-z', pin.sha, '--', path], options, {
    delimiter: '\0',
    maxRecordBytes: LIST_MAX_BYTES,
    onRecord(line) {
      treeEntry.line = line;
      return false;
    },
  });
  if (tree.code !== 0) return refused(firstLine(tree.stderr) || `git ls-tree exited ${tree.code}`);
  if (!treeEntry.line) return refused('not found');
  const [meta] = treeEntry.line.split('\t');
  const [mode, type] = meta.split(' ');
  // A symlink is a blob whose content is a path, not a file of the pinned commit.
  if (type !== 'blob' || mode === SYMLINK_MODE) return refused('not a file');

  const selected = new CappedLines(SEARCH_MAX_BYTES);
  // UTF-8 needs at most three bytes per UTF-16 code unit, plus a possible BOM.
  const sample = new Uint8Array(BINARY_SCAN_CHARS * 3 + 3);
  let sampleLength = 0;
  let binary = false;
  let total = 0;
  const isBinary = () => new TextDecoder().decode(sample.subarray(0, sampleLength)).slice(0, BINARY_SCAN_CHARS).includes('\0');
  const blob = await runGitRecords(ctx.git, ['cat-file', 'blob', `${pin.sha}:${path}`], options, {
    delimiter: '\n',
    maxRecordBytes: SEARCH_MAX_BYTES,
    onChunk(chunk) {
      if (sampleLength < sample.length) {
        const take = chunk.subarray(0, sample.length - sampleLength);
        sample.set(take, sampleLength);
        sampleLength += take.length;
        if (sampleLength === sample.length) binary = isBinary();
      }
      return !binary;
    },
    onRecord(line) {
      total++;
      if (total >= startLine && (endLine === undefined || total <= endLine) && !selected.cut) selected.add(line);
      return true;
    },
  });
  if (blob.code !== 0) return refused(firstLine(blob.stderr) || `git cat-file exited ${blob.code}`);
  if (binary || (sampleLength < sample.length && isBinary())) return refused('binary file');

  return fileWindow(pin.repo, path, pin.sha.slice(0, 7), selected.lines, total, selected.cut, startLine, endLine);
}

function listReposTool(ctx: ProjectCodeToolContext): EmbedderTool {
  return {
    name: 'list_repos',
    description: 'List the project repositories this session can read, each with the pinned commit sha it reads, plus every project repository that is unavailable and why.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    approval: 'never',
    run: () => refuseInvalidInput(() => listRepos(ctx)),
  };
}

function listFilesTool(ctx: ProjectCodeToolContext): EmbedderTool {
  return {
    name: 'list_files',
    description: 'List the file paths of a project repository — its worktree\'s live files when the session has a checkout of it, else its pinned commit — optionally under a directory or matching a glob.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository as owner/name, from list_repos.' },
        dir: { type: 'string', description: 'Repository-relative directory to list under.' },
        glob: { type: 'string', description: 'Glob pattern for file paths, for example **/*.md.' },
      },
      required: ['repo'],
      additionalProperties: false,
    },
    approval: 'never',
    run: (input) => refuseInvalidInput(() => listFiles(ctx, input)),
  };
}

function searchRepoTool(ctx: ProjectCodeToolContext): EmbedderTool {
  return {
    name: 'search_repo',
    description: 'Search one or every project repository for a pattern: a repository with a worktree is searched through its live files, the others at their pinned commit. Returns owner/name:path:line:text hits.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository as owner/name, from list_repos. Absent: search every project repository.' },
        pattern: { type: 'string', description: 'Pattern to search for (extended regex unless fixed is true).' },
        glob: { type: 'string', description: 'Restrict the search to paths matching this glob.' },
        max: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum hit lines to return; default 200.' },
        fixed: { type: 'boolean', description: 'Treat pattern as a fixed string.' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    approval: 'never',
    run: (input) => refuseInvalidInput(() => search(ctx, input)),
  };
}

function readFileTool(ctx: ProjectCodeToolContext): EmbedderTool {
  return {
    name: 'read_file',
    description: 'Read a line range of a file of a project repository — from its worktree\'s live files when the session has a checkout of it, else at its pinned commit.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository as owner/name, from list_repos.' },
        path: { type: 'string', description: 'Repository-relative file path.' },
        startLine: { type: 'integer', minimum: 1, description: 'First line to return; default 1.' },
        endLine: { type: 'integer', minimum: 1, description: 'Last line to return; default the end of the file.' },
      },
      required: ['repo', 'path'],
      additionalProperties: false,
    },
    approval: 'never',
    run: (input) => refuseInvalidInput(() => readFile(ctx, input)),
  };
}

/**
 * The read-only code tools of a PROJECT session: a repository the session has a worktree of is read from that
 * checkout's live files, and every other one at the pinned sha of its bare mirror, so no credential is involved
 * either way. A repository the session could not prepare is listed, not read.
 */
export function buildProjectCodeTools(ctx: ProjectCodeToolContext): EmbedderTool[] {
  return [listReposTool(ctx), listFilesTool(ctx), searchRepoTool(ctx), readFileTool(ctx)];
}
