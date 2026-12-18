// @vitest-isolate: loads the TypeScript compiler in-process to type-check a `ThreadSession` literal, which is too much
// module graph to leave cached in a shared worker
/**
 * thread-grow-in-place US-016: the eleven per-worktree `ChatThread` columns are dropped, their fields leave
 * `ChatThreadRecord` and `ThreadDto`, and `ThreadSession` loses its `stale` flag. Every write state a thread reads or
 * writes now lives on its `ThreadWorktree` rows (US-002/US-003), so the thread row carries none of it any more.
 *
 * The story is a deletion, so each AC is pinned to the file that decides it: the Prisma schema, the migration that
 * drops the columns in production, the domain types and the published OpenAPI contract.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const API_ROOT = join(__dirname, '../../..');
const schemaPrisma = readFileSync(join(API_ROOT, 'prisma/schema.prisma'), 'utf8');
const migrationSql = (): string => readFileSync(
  join(API_ROOT, 'prisma/migrations/20270121090000_drop_thread_worktree_columns/migration.sql'),
  'utf8',
);
const domainSource = readFileSync(join(__dirname, 'domain/chat-thread.domain.ts'), 'utf8');
const openapi = JSON.parse(readFileSync(join(API_ROOT, '../../openapi.json'), 'utf8')) as {
  components: { schemas: Record<string, { properties?: Record<string, unknown> }> };
};

/** The eleven per-worktree columns, in the order the terminal migration drops them. */
const COLUMNS = [
  'writtenPaths', 'publishedSha', 'specPublished', 'lastWrite', 'prUrl', 'prNumber', 'prError',
  'prRequestedById', 'prRequestedByType', 'prReviewJobId', 'prReviewError',
] as const;

/** The brace-balanced block of `header` in a source text, comments left in place. */
function blockOf(source: string, header: string): string {
  const start = source.indexOf(header);
  if (start === -1) throw new Error(`no declaration: ${header}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, index);
    }
  }
  throw new Error(`unterminated declaration: ${header}`);
}

/** The field names a Prisma model block declares, one per field line. */
function modelFieldNames(body: string): string[] {
  return body
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('//') && !line.startsWith('@@'))
    .map((line) => /^([A-Za-z_]\w*)\s+\S/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined);
}

/** The block's declared member names, in source order — comments and nested object braces dropped. */
function declaredNames(body: string): string[] {
  const withoutComments = body.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
  const names: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of withoutComments) {
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    if (depth > 0) continue;
    if (char === ';' || char === ',') {
      const name = /^\s*([A-Za-z_$][\w$]*)\??\s*:/.exec(current);
      if (name) names.push(name[1]);
      current = '';
      continue;
    }
    current += char;
  }
  return names;
}

/** The type-checker's diagnostics for one `ThreadSession` literal, appended to the domain source itself. */
function diagnosticsOf(literal: string): ts.Diagnostic[] {
  const probeFile = '/virtual/chat-thread.domain.ts';
  const probe = `\nconst __probeSession: ThreadSession = ${literal};\n`;
  const text = `${domainSource}${probe}`;
  const options: ts.CompilerOptions = {
    strict: true, noEmit: true, skipLibCheck: true, types: [],
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const host = ts.createCompilerHost(options);
  const base = { getSourceFile: host.getSourceFile.bind(host), fileExists: host.fileExists.bind(host), readFile: host.readFile.bind(host) };
  host.getSourceFile = (name, languageVersion) =>
    name === probeFile ? ts.createSourceFile(name, text, languageVersion, true) : base.getSourceFile(name, languageVersion);
  host.fileExists = (name) => name === probeFile || base.fileExists(name);
  host.readFile = (name) => (name === probeFile ? text : base.readFile(name));
  const program = ts.createProgram([probeFile], options, host);
  return ts.getPreEmitDiagnostics(program)
    .filter((diagnostic) => diagnostic.file?.fileName === probeFile && diagnostic.start >= domainSource.length);
}

const SESSION = `jobId: 'J', state: 'live', resumed: false, contextReset: false, reason: null, at: 'A'`;

describe('thread worktree columns dropped (US-016)', () => {
  it('AC-1: the ChatThread model declares none of the eleven per-worktree columns', () => {
    const names = modelFieldNames(blockOf(schemaPrisma, 'model ChatThread {'));
    expect(names).toEqual(expect.arrayContaining(['id', 'projectId', 'mode', 'session']));
    for (const column of COLUMNS) expect(names).not.toContain(column);
  });

  it('AC-2: the terminal migration drops all eleven ChatThread columns', () => {
    for (const column of COLUMNS) {
      expect(migrationSql()).toMatch(new RegExp(`ALTER TABLE "ChatThread" DROP COLUMN "${column}";`));
    }
  });

  it('AC-3: ChatThreadRecord declares none of the eleven fields', () => {
    const names = declaredNames(blockOf(domainSource, 'export interface ChatThreadRecord {'));
    expect(names).toEqual(expect.arrayContaining(['id', 'worktrees', 'session']));
    for (const column of COLUMNS) expect(names).not.toContain(column);
  });

  it('AC-3: ThreadSession declares no stale field', () => {
    const names = declaredNames(blockOf(domainSource, 'export interface ThreadSession {'));
    expect(names).toEqual(expect.arrayContaining(['jobId', 'state', 'at']));
    expect(names).not.toContain('stale');
  });

  it('AC-4: the ThreadDto schema publishes none of the eleven properties', () => {
    const properties = Object.keys(openapi.components.schemas['ThreadDto']?.properties ?? {});
    expect(properties).toEqual(expect.arrayContaining(['id', 'session', 'worktrees']));
    for (const column of COLUMNS) expect(properties).not.toContain(column);
  });

  it('AC-4: the ThreadDto session schema publishes no stale property', () => {
    const session = openapi.components.schemas['ThreadDto']?.properties?.['session'] as
      { properties?: Record<string, unknown>; allOf?: Array<{ $ref?: string }> } | undefined;
    const referenced = session?.allOf?.[0]?.$ref;
    const properties = referenced
      ? openapi.components.schemas[referenced.split('/').pop() as string]?.properties ?? {}
      : session?.properties ?? {};
    expect(Object.keys(properties)).toEqual(expect.arrayContaining(['jobId', 'state', 'at']));
    expect(Object.keys(properties)).not.toContain('stale');
  });

  it('AC-5: an otherwise-complete ThreadSession literal carrying stale: true is an excess property', () => {
    expect(diagnosticsOf(`{ ${SESSION} }`)).toEqual([]);

    const withStale = diagnosticsOf(`{ ${SESSION}, stale: true }`);
    // 2353 (excess property) with no near-name suggestion, 2561 when TypeScript offers one ("Did you mean 'state'?").
    expect(withStale.map((diagnostic) => diagnostic.code)).toHaveLength(1);
    expect([2353, 2561]).toContain(withStale[0].code);
    const message = ts.flattenDiagnosticMessageText(withStale[0].messageText, ' ');
    expect(message).toContain("'stale'");
    expect(message).toContain('ThreadSession');
  });
});
