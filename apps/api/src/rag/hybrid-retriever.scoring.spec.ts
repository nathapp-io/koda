import type { IRagConfig } from '../config/rag.config';
import { HybridRetrieverService } from './hybrid-retriever.service';
import type { LanceRecord, LanceTableManager } from './lance-table-manager';
import type { EntityStore } from './entity-store';
import type { PrismaRagRepository } from './prisma-rag.repository';

const ragConfig = {
  lancedbPath: './unused',
  inMemoryOnly: false,
  ftsIndexMode: 'simple',
  similarityHigh: 0.85,
  similarityMedium: 0.7,
  similarityLow: 0.5,
  graphifyEnabledCacheTtlSec: 60,
} as IRagConfig;

export function row(id: string, content: string, extra: Partial<LanceRecord> = {}): LanceRecord {
  return {
    id,
    source: 'doc',
    source_id: `src-${id}`,
    content,
    vector: Array(8).fill(0),
    metadata: '{}',
    created_at: '2026-09-01T00:00:00.000Z',
    provider: 'fake',
    model: 'fake-v1',
    ...extra,
  };
}

/** A LanceDB table stub: `scanned` is what query().limit() returns (the first 500 rows). */
export function stubTable(opts: { scanned: LanceRecord[]; fts: LanceRecord[]; vector: LanceRecord[] }): unknown {
  return {
    countRows: vi.fn().mockResolvedValue(opts.scanned.length + 1000),
    query: vi.fn().mockReturnValue({
      limit: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue(opts.scanned) }),
    }),
    search: vi.fn().mockResolvedValue(opts.fts),
    vectorSearch: vi.fn().mockReturnValue({
      distanceType: vi.fn().mockReturnValue({
        limit: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue(opts.vector) }),
      }),
    }),
  };
}

export function stubManager(table: unknown): LanceTableManager {
  return {
    available: true,
    ensureStorage: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
    getOrCreateTable: vi.fn().mockResolvedValue(table),
    addRecord: vi.fn().mockResolvedValue(undefined),
  } as unknown as LanceTableManager;
}

export function buildRetriever(table: unknown): HybridRetrieverService {
  const embedding = { embed: vi.fn().mockResolvedValue(Array(8).fill(0.1)), dimensions: 8, providerName: 'fake', modelName: 'fake-v1' };
  const entityStore = { searchEntities: vi.fn().mockReturnValue([]), computeEntityScore: vi.fn().mockReturnValue(0) };
  const ragRepo = { findProjectGraphifyEnabled: vi.fn().mockResolvedValue({ graphifyEnabled: false }) };
  return new HybridRetrieverService(
    ragConfig,
    embedding as never,
    entityStore as unknown as EntityStore,
    ragRepo as unknown as PrismaRagRepository,
    stubManager(table),
  );
}

describe('HybridRetrieverService scoring (M16)', () => {
  it('a row with an unparseable created_at does not turn scores into NaN', async () => {
    const good = row('good', 'alpha beta', { _distance: 0.1 });
    const bad = row('bad', 'alpha gamma', { _distance: 0.2, created_at: 'not-a-date' });
    const retriever = buildRetriever(stubTable({ scanned: [], fts: [], vector: [good, bad] }));

    const result = await retriever.search({ projectId: 'p', query: 'alpha' });

    expect(result.scores.every((s) => Number.isFinite(s.finalScore))).toBe(true);
    expect(result.scores.every((s) => Number.isFinite(s.recencyScore))).toBe(true);
    expect(result.results[0].id).toBe('good');
  });

  it('a timeWindow excludes a row whose created_at does not parse', async () => {
    const inWindow = row('in', 'alpha', { _distance: 0.1, created_at: '2026-09-10T00:00:00.000Z' });
    const unparseable = row('bad', 'alpha', { _distance: 0.1, created_at: 'not-a-date' });
    const retriever = buildRetriever(stubTable({ scanned: [], fts: [], vector: [inWindow, unparseable] }));

    const result = await retriever.search({
      projectId: 'p',
      query: 'alpha',
      timeWindow: { from: '2026-09-01T00:00:00.000Z', to: '2026-09-30T00:00:00.000Z' },
    });

    expect(result.results.map((r) => r.id)).toEqual(['in']);
  });
});

describe('HybridRetrieverService FTS-only hits (M17)', () => {
  it('returns a native-FTS hit that is outside the first 500 scanned rows', async () => {
    const scanned = Array.from({ length: 500 }, (_, i) => row(`scan-${i}`, 'unrelated filler'));
    const deep = row('deep-fts', 'rare keyword match');
    const retriever = buildRetriever(stubTable({ scanned, fts: [deep], vector: [] }));

    const result = await retriever.search({ projectId: 'p', query: 'rare keyword' });

    expect(result.results.map((r) => r.id)).toContain('deep-fts');
  });
});

/**
 * 1c-c-R6 / 3c-2-D6: repository knowledge chunks and run-outcome chunks share the project's table with tickets,
 * so every retrieval leg of ticket search excludes both sources *before* its candidate limit. The real-LanceDB
 * outcome (a matching ticket returned although 120 repository chunks and 120 outcome chunks fill both legs) is
 * in test/integration/fleet/knowledge-store.integration.spec.ts.
 */
describe('HybridRetrieverService knowledge-row isolation (1c-c-R6)', () => {
  const EXCLUDE_KNOWLEDGE_ROWS = "source != 'repo' AND source != 'outcome'";

  /**
   * A table stub that supports both the filtered and the unfiltered query chain, recording every `where`
   * predicate the retriever asks for.
   */
  function recordingTable(opts: { scanned: LanceRecord[]; fts: LanceRecord[]; vector: LanceRecord[] }) {
    const predicates: string[] = [];
    const record = (predicate: string) => { predicates.push(predicate); return predicate; };
    const scanResult = { toArray: vi.fn().mockResolvedValue(opts.scanned) };
    const scan = { limit: vi.fn(() => scanResult) };
    const ftsResult = { toArray: vi.fn().mockResolvedValue(opts.fts) };
    const nearest = { limit: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue(opts.vector) })) };
    const table = {
      countRows: vi.fn().mockResolvedValue(opts.scanned.length + 1000),
      query: vi.fn(() => ({ ...scan, where: vi.fn((predicate: string) => { record(predicate); return scan; }) })),
      search: vi.fn(() => ({ ...ftsResult, where: vi.fn((predicate: string) => { record(predicate); return ftsResult; }) })),
      vectorSearch: vi.fn(() => ({
        distanceType: vi.fn(() => ({ ...nearest, where: vi.fn((predicate: string) => { record(predicate); return nearest; }) })),
      })),
    };
    return { table, predicates };
  }

  it('excludes repository and outcome rows in the scan, the full-text leg and the vector leg', async () => {
    const { table, predicates } = recordingTable({ scanned: [], fts: [], vector: [] });
    const retriever = buildRetriever(table);

    await retriever.search({ projectId: 'p', query: 'alpha' });

    // One predicate per leg: the table scan, the native full-text query and the vector query.
    expect(predicates).toEqual(Array(3).fill(EXCLUDE_KNOWLEDGE_ROWS + " AND source != 'code'"));
  });

  it('restricts all three legs to documents and drops unexpected ticket and code rows', async () => {
    const mixed = [row('t', 'alpha', { source: 'ticket' }), row('c', 'alpha', { source: 'code' }), row('d', 'alpha', { source: 'doc' })];
    const { table, predicates } = recordingTable({ scanned: mixed, fts: mixed, vector: mixed });
    const result = await buildRetriever(table).search({
      projectId: 'p', query: 'alpha', includeTickets: false, graphifyEnabled: false,
    });
    expect(predicates).toEqual(Array(3).fill(EXCLUDE_KNOWLEDGE_ROWS + " AND source != 'ticket' AND source != 'code'"));
    expect(result.results.map(hit => hit.id)).toEqual(['d']);
  });

  it('never lets a repository or outcome row a leg answered anyway reach the results', async () => {
    const repoRow = row('repo:r1:docs/a.md#0', 'alpha broker', { source: 'repo', source_id: 'repo:r1:docs/a.md' });
    const outcomeRow = row('outcome:r1:j1:report#0', 'alpha broker', {
      source: 'outcome', source_id: 'outcome:r1:j1:report', provider: 'none',
    });
    const ticket = row('t1', 'alpha broker');
    const { table } = recordingTable({ scanned: [repoRow, outcomeRow], fts: [repoRow, outcomeRow], vector: [repoRow, outcomeRow, ticket] });
    const retriever = buildRetriever(table);

    const result = await retriever.search({ projectId: 'p', query: 'alpha broker', limit: 20 });

    expect(result.results.map((r) => r.id)).toEqual(['t1']);
  });
});

describe('HybridRetrieverService similarity tiers (M18)', () => {
  it('tiers every strong vector hit by its raw cosine, not by a min-max-normalised score', async () => {
    const first = row('a', 'alpha', { _distance: 0.05 }); // cosine 0.95
    const second = row('b', 'alpha', { _distance: 0.1 }); // cosine 0.90
    const retriever = buildRetriever(stubTable({ scanned: [], fts: [], vector: [first, second] }));

    const result = await retriever.search({ projectId: 'p', query: 'alpha' });

    expect(result.results.map((r) => [r.id, r.similarity])).toEqual([
      ['a', 'high'],
      ['b', 'high'],
    ]);
  });

  it('labels a single weak vector hit by its raw cosine', async () => {
    const weak = row('weak', 'alpha', { _distance: 0.6 }); // cosine 0.40 < similarityLow 0.5
    const retriever = buildRetriever(stubTable({ scanned: [], fts: [], vector: [weak] }));

    const result = await retriever.search({ projectId: 'p', query: 'alpha' });

    expect(result.results[0].similarity).toBe('none');
  });

  it('caps an FTS-only hit at low', async () => {
    const lexical = row('lex', 'rare keyword match');
    const retriever = buildRetriever(stubTable({ scanned: [lexical], fts: [lexical], vector: [] }));

    const result = await retriever.search({ projectId: 'p', query: 'rare keyword' });

    expect(result.results.map((r) => [r.id, r.similarity])).toEqual([['lex', 'low']]);
  });

  it('leaves the ranking unchanged', async () => {
    const a = row('a', 'alpha', { _distance: 0.3 });
    const b = row('b', 'alpha', { _distance: 0.1 });
    const retriever = buildRetriever(stubTable({ scanned: [], fts: [], vector: [b, a] }));

    const result = await retriever.search({ projectId: 'p', query: 'alpha' });

    expect(result.results.map((r) => r.id)).toEqual(['b', 'a']);
    expect(result.scores[0].finalScore).toBeGreaterThan(result.scores[1].finalScore);
  });
});
