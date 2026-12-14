import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Inject, Optional } from '@nestjs/common';
import { RAG_CFG, IRagConfig } from '../config/rag.config';
import { PrismaRagRepository } from './prisma-rag.repository';
import { EmbeddingService } from './embedding.service';
import { EntityStore } from './entity-store';
import {
  LanceTableManager,
  EXCLUDE_KNOWLEDGE_ROWS_PREDICATE,
  isKnowledgeRow,
  whereIfSupported,
} from './lance-table-manager';
import { resolveCreatedAt } from './created-at-override';
import type { LanceRecord, LanceTable } from './lance-table-manager';
import {
  HybridSearchQuery,
  HybridSearchResult,
  HybridSearchResultItem,
  ScoreBreakdown,
} from './dto/hybrid-search.dto';
import { simpleFtsScore } from './rag-scoring';

const ANSWER_WEIGHTS = {
  vectorScore: 0.4,
  lexicalScore: 0.3,
  entityScore: 0.2,
  recencyScore: 0.1,
};

const INTENT_WEIGHTS: Record<string, typeof ANSWER_WEIGHTS> = {
  answer:   { vectorScore: 0.4, lexicalScore: 0.3, entityScore: 0.2, recencyScore: 0.1 },
  diagnose: { vectorScore: 0.2, lexicalScore: 0.2, entityScore: 0.4, recencyScore: 0.2 },
  plan:     { vectorScore: 0.3, lexicalScore: 0.3, entityScore: 0.2, recencyScore: 0.2 },
  update:   { vectorScore: 0.2, lexicalScore: 0.4, entityScore: 0.2, recencyScore: 0.2 },
  search:   { vectorScore: 0.3, lexicalScore: 0.4, entityScore: 0.1, recencyScore: 0.2 },
};

function generateId(): string {
  return `doc_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

@Injectable()
export class HybridRetrieverService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(HybridRetrieverService.name);
  /**
   * Shared LanceDB connection/table/mutex owner. In production, RagModule
   * provides ONE LanceTableManager instance that is injected into both
   * VectorStore and HybridRetrieverService, so HybridRetriever reads the same
   * table the controller's single write path (VectorStore.indexDocument) wrote,
   * and all writes share one per-table mutex (H7). When not injected (direct
   * construction in tests), a private manager is created for this service.
   */
  private readonly lanceTable: LanceTableManager;
  private readonly graphifyEnabledCache = new Map<string, { value: boolean; expiresAt: number }>();
  private readonly similarityHigh: number;
  private readonly similarityMedium: number;
  private readonly similarityLow: number;
  private readonly graphifyEnabledCacheTtlMs: number;

  constructor(
    @Inject(RAG_CFG) ragConfig: IRagConfig,
    private readonly embeddingService: EmbeddingService,
    private readonly entityStore: EntityStore,
    private readonly ragRepository: PrismaRagRepository,
    @Optional() lanceTableManager?: LanceTableManager,
  ) {
    this.lanceTable = lanceTableManager ?? new LanceTableManager(ragConfig, embeddingService);
    this.similarityHigh = ragConfig.similarityHigh;
    this.similarityMedium = ragConfig.similarityMedium;
    this.similarityLow = ragConfig.similarityLow;
    this.graphifyEnabledCacheTtlMs = ragConfig.graphifyEnabledCacheTtlSec * 1000;

    if (ragConfig.inMemoryOnly) {
      this.logger.log({ storyId: 'US-004', msg: 'HybridRetriever is running in in-memory mode' });
    }
  }

  onModuleInit(): void {
    this.lanceTable.ensureStorage();
  }

  async onModuleDestroy(): Promise<void> {
    this.graphifyEnabledCache.clear();
    await this.lanceTable.close();
  }

  /**
   * Indexes a document for a project.
   *
   * H7: the controller's addDocument no longer calls this — RagService
   * (VectorStore.indexDocument) is the single KB write path. This method is
   * kept for existing callers and goes through the same shared manager write
   * path (one connection, one per-table mutex, replace-by-source_id), so it
   * can no longer create a duplicate row or race VectorStore's writes.
   */
  async indexDocument(
    projectId: string,
    doc: { source: string; sourceId: string; content: string; metadata: Record<string, unknown> },
  ): Promise<void> {
    const tableName = `project_${projectId}`;
    let vector: number[];
    try {
      vector = await this.embeddingService.embed(doc.content);
    } catch (err) {
      this.logger.warn({ storyId: 'US-004', msg: `Embedding failed: ${(err as Error).message}` });
      const dims = this.embeddingService.dimensions ?? 768;
      vector = Array(dims).fill(0) as number[];
    }

    const { createdAt, rejectedOverride } = resolveCreatedAt(doc.metadata);
    if (rejectedOverride !== undefined) {
      this.logger.warn({ storyId: 'US-004', msg: `Ignoring unparseable createdAtOverride for ${doc.sourceId}` });
    }

    const record: LanceRecord = {
      id: generateId(),
      source: doc.source,
      source_id: doc.sourceId,
      content: doc.content,
      vector,
      metadata: JSON.stringify(doc.metadata ?? {}),
      created_at: createdAt,
      provider: this.embeddingService.providerName,
      model: this.embeddingService.modelName,
    };

    const table = await this.lanceTable.getOrCreateTable(tableName);
    await this.lanceTable.addRecord(tableName, table, record);
  }

  private async getOrCreateTable(projectId: string): Promise<LanceTable> {
    return this.lanceTable.getOrCreateTable(`project_${projectId}`);
  }

  async search(query: HybridSearchQuery & { includeTickets?: boolean }): Promise<HybridSearchResult> {
    const retrievedAt = new Date().toISOString();
    const projectId = query.projectId;
    const limit = Math.min(query.limit ?? 20, 50);

    const weights = INTENT_WEIGHTS[query.intent ?? 'answer'] ?? ANSWER_WEIGHTS;

    const effectiveGraphifyEnabled = await this.resolveGraphifyEnabled(projectId, query.graphifyEnabled);

    // Fixed predicates work in both LanceDB and the in-memory AND-clause parser.
    const includeTickets = query.includeTickets !== false;
    const predicate = [
      EXCLUDE_KNOWLEDGE_ROWS_PREDICATE,
      ...(!includeTickets ? ["source != 'ticket'"] : []),
      ...(!effectiveGraphifyEnabled ? ["source != 'code'"] : []),
    ].join(' AND ');
    const visible = (row: LanceRecord): boolean => !isKnowledgeRow(row)
      && (includeTickets || row.source !== 'ticket')
      && (effectiveGraphifyEnabled || row.source !== 'code');

    const table = await this.getOrCreateTable(projectId);
    const rowCount: number = await table.countRows();
    if (rowCount === 0) {
      return { results: [], scores: [], retrievedAt };
    }

    const candidatePoolSize = Math.max(100, limit * 5);
    // 1c-c-R6 / 3c-2-D6: repository knowledge chunks and run-outcome chunks share the table with tickets but
    // belong to the knowledge search path. Every leg below drops both sources *before* its candidate limit, so
    // an indexed corpus (or a project's run outcomes) can never crowd ticket results out of a bounded pool.
    const allRows: LanceRecord[] = await whereIfSupported(table.query(), predicate)
      .limit(Math.min(rowCount, 500)).toArray();

    let ftsRanked: { id: string; score: number }[] = [];
    // M17: rows returned by native FTS may lie outside the scanned `allRows`
    // window; keep them so they can resolve in recordMap.
    let nativeFtsRows: LanceRecord[] = [];
    const inMemoryFts = (): { id: string; score: number }[] =>
      allRows
        .filter(visible)
        .map((r) => ({ id: r.id as string, score: simpleFtsScore(r.content as string, query.query) }))
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, candidatePoolSize);
    if (this.lanceTable.available) {
      try {
        const nativeFtsResult = await whereIfSupported(
          table.search(query.query, 'fts', 'content'),
          predicate,
        );
        if (Array.isArray(nativeFtsResult)) {
          nativeFtsRows = nativeFtsResult as LanceRecord[];
        } else if (nativeFtsResult && typeof nativeFtsResult === 'object' && 'toArray' in nativeFtsResult) {
          nativeFtsRows = await (nativeFtsResult as { toArray: () => Promise<LanceRecord[]> }).toArray();
        }
        nativeFtsRows = nativeFtsRows.filter(visible);
        ftsRanked = nativeFtsRows.map((r, i) => ({ id: r.id as string, score: 1 / (i + 1) }));
      } catch {
        nativeFtsRows = [];
        ftsRanked = inMemoryFts();
      }
    } else {
      ftsRanked = inMemoryFts();
    }

    const ftsScoreMap = new Map<string, number>(ftsRanked.map((r) => [r.id, r.score]));

    let vectorRows: LanceRecord[] = [];
    if (this.lanceTable.available) {
      try {
        const queryVector = await this.embeddingService.embed(query.query);
        vectorRows = await whereIfSupported(table
          .vectorSearch(queryVector)
          .distanceType('cosine'), predicate)
          .limit(candidatePoolSize)
          .toArray();
        vectorRows = vectorRows.filter(visible);
      } catch (err) {
        this.logger.warn({ storyId: 'US-004', msg: `Vector search failed: ${(err as Error).message}` });
      }
    }

    if (vectorRows.length === 0) {
      try {
        const queryVector = await this.embeddingService.embed(query.query);
        const dims = this.embeddingService.dimensions ?? 8;
        const allWithVectors = allRows
          .filter(visible)
          .map((r) => {
            const docVec = (r.vector as number[]) ?? Array(dims).fill(0);
            const dot = queryVector.reduce((sum, qv, i) => sum + qv * docVec[i], 0);
            const qMag = Math.sqrt(queryVector.reduce((s, v) => s + v * v, 0));
            const dMag = Math.sqrt(docVec.reduce((s, v) => s + v * v, 0));
            const cosineSim = qMag > 0 && dMag > 0 ? dot / (qMag * dMag) : 0;
            return { ...r, _distance: 1 - cosineSim };
          });
        vectorRows = allWithVectors
          .filter((r) => (r._distance as number) < 1)
          .sort((a, b) => (a._distance as number) - (b._distance as number))
          .slice(0, candidatePoolSize);
      } catch (err) {
        this.logger.warn({ storyId: 'US-004', msg: `Embedding failed during fallback search: ${(err as Error).message}` });
      }
    }

    const halfPool = Math.floor(candidatePoolSize / 2);

    const vectorTopIds = new Set<string>();
    for (let i = 0; i < Math.min(vectorRows.length, halfPool); i++) {
      vectorTopIds.add(vectorRows[i].id as string);
    }

    const lexicalTopIds = new Set<string>();
    for (let i = 0; i < Math.min(ftsRanked.length, halfPool); i++) {
      lexicalTopIds.add(ftsRanked[i].id);
    }

    const splitCandidates = [...new Set([...vectorTopIds, ...lexicalTopIds])];
    const candidates = splitCandidates.slice(0, candidatePoolSize);

    const recordMap = new Map<string, LanceRecord>();
    allRows.forEach((r) => recordMap.set(r.id as string, r));
    nativeFtsRows.forEach((r) => recordMap.set(r.id as string, r));
    vectorRows.forEach((r) => recordMap.set(r.id as string, r));

    const simMap = new Map<string, number>();
    vectorRows.forEach((r) => {
      const dist = typeof r._distance === 'number' ? r._distance : 1;
      simMap.set(r.id as string, Math.max(0, 1 - dist));
    });

    const rawScoreMap: Map<string, { vector: number; lexical: number; entity: number; recency: number; hasVector: boolean; hasLexical: boolean }> = new Map();

    const matchedEntities = this.entityStore.searchEntities(projectId, query.query);

    for (const id of candidates) {
      const record = recordMap.get(id);
      if (!record) continue;

      if (record.source !== 'ticket' && record.source !== 'doc' && record.source !== 'manual' && record.source !== 'code') continue;

      if (!visible(record)) continue;

      if (query.timeWindow?.from || query.timeWindow?.to) {
        const docTime = Date.parse(record.created_at);
        if (!Number.isFinite(docTime)) continue;
        if (query.timeWindow.from && docTime < new Date(query.timeWindow.from).getTime()) continue;
        if (query.timeWindow.to && docTime > new Date(query.timeWindow.to).getTime()) continue;
      }

      const hasVector = simMap.has(id);
      const vectorScore = hasVector ? Math.max(0, 1 - (vectorRows.find((r) => r.id === id)?._distance ?? 1)) : 0;
      const hasLexical = ftsScoreMap.has(id);
      const lexicalScore = hasLexical ? ftsScoreMap.get(id) ?? 0 : 0;

      const entitySource = record.source === 'code' ? 'code_module' : record.source;
      const docEntity = matchedEntities.find((e) => e.source === entitySource && e.sourceId === record.source_id);
      const entityScore = docEntity ? this.entityStore.computeEntityScore(query.query, docEntity.tags) : 0;

      const rawRecencyScore = this.calcRawRecencyScore(record.created_at);

      rawScoreMap.set(id, { vector: vectorScore, lexical: lexicalScore, entity: entityScore, recency: rawRecencyScore, hasVector, hasLexical });
    }

    const rawScores = Array.from(rawScoreMap.values());
    const rawScoreIds = Array.from(rawScoreMap.keys());
    const vectorScores = rawScores.map((s) => s.vector);
    const lexicalScores = rawScores.map((s) => s.lexical);
    const entityScores = rawScores.map((s) => s.entity);
    const recencyScores = rawScores.map((s) => s.recency);

    if (rawScores.length === 0) {
      return { results: [], scores: [], retrievedAt };
    }

    const normalizeMinMax = (rawScores: number[], hasPresence: boolean[]): number[] => {
      if (rawScores.length === 0) return [];
      // M16: a non-finite input (e.g. recency from an unparseable created_at) counts as 0
      const scores = rawScores.map((s) => (Number.isFinite(s) ? s : 0));
      const min = Math.min(...scores);
      const max = Math.max(...scores);
      const range = max - min;
      if (range < 1e-9) {
        return scores.map((s, i) => (s > 0 && hasPresence[i] ? 1 : 0));
      }
      return scores.map((s, i) => (hasPresence[i] ? (s - min) / range : 0));
    };

    const hasVectorArr = rawScores.map((s) => s.hasVector);
    const hasLexicalArr = rawScores.map((s) => s.hasLexical);

    const normVector = normalizeMinMax(vectorScores, hasVectorArr);
    const normLexical = normalizeMinMax(lexicalScores, hasLexicalArr);
    const normEntity = normalizeMinMax(entityScores, entityScores.map(() => true));
    const normRecency = normalizeMinMax(recencyScores, recencyScores.map(() => true));

    const scoredCandidates: { id: string; finalScore: number; normVector: number; normLexical: number; normEntity: number; normRecency: number; record: LanceRecord }[] = [];

    for (let i = 0; i < rawScoreIds.length; i++) {
      const id = rawScoreIds[i];
      const record = recordMap.get(id);
      if (!record) continue;
      const normVectorScore = normVector[i];
      const normLexicalScore = normLexical[i];
      const normEntityScore = normEntity[i];
      const normRecencyScore = normRecency[i];
      const finalScore =
        normVectorScore * weights.vectorScore +
        normLexicalScore * weights.lexicalScore +
        normEntityScore * weights.entityScore +
        normRecencyScore * weights.recencyScore;
      scoredCandidates.push({ id, finalScore, normVector: normVectorScore, normLexical: normLexicalScore, normEntity: normEntityScore, normRecency: normRecencyScore, record });
    }

    scoredCandidates.sort((a, b) => b.finalScore - a.finalScore);

    const finalCandidates = scoredCandidates.slice(0, limit);

    const results: HybridSearchResultItem[] = [];
    const scores: ScoreBreakdown[] = [];

    for (let rank = 0; rank < finalCandidates.length; rank++) {
      const { id, finalScore, normVector: vectorScore, normLexical: lexicalScore, normEntity: entityScore, normRecency: recencyScore, record } = finalCandidates[rank];

      const meta = (() => {
        try {
          return JSON.parse(record.metadata as string) as Record<string, unknown>;
        } catch {
          return {};
        }
      })();

      results.push({
        id,
        source: record.source as 'ticket' | 'doc' | 'manual' | 'code',
        sourceId: record.source_id as string,
        content: record.content as string,
        score: finalScore,
        similarity: this.tierFor(id, simMap),
        metadata: meta,
        createdAt: record.created_at as string,
        provenance: {
          indexedAt: record.created_at as string,
          sourceProjectId: projectId,
        },
        rank: rank + 1,
      });

      scores.push({
        vectorScore,
        lexicalScore,
        entityScore,
        recencyScore,
        finalScore,
      });
    }

    const limitedResults = results.slice(0, limit);
    const limitedScores = scores.slice(0, limit);

    return {
      results: limitedResults,
      scores: limitedScores,
      retrievedAt,
    };
  }

  private async resolveGraphifyEnabled(projectId: string, explicitValue?: boolean): Promise<boolean> {
    if (typeof explicitValue === 'boolean') {
      return explicitValue;
    }

    const cacheKey = `graphifyEnabled:${projectId}`;
    const cached = this.graphifyEnabledCache.get(cacheKey);

    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    if (cached) {
      this.graphifyEnabledCache.delete(cacheKey);
    }

    const project = await this.ragRepository.findProjectGraphifyEnabled(projectId);

    const enabled = project?.graphifyEnabled ?? false;

    this.graphifyEnabledCache.set(cacheKey, {
      value: enabled,
      expiresAt: Date.now() + this.graphifyEnabledCacheTtlMs,
    });

    return enabled;
  }

  invalidateGraphifyEnabledCache(projectId: string): void {
    const cacheKey = `graphifyEnabled:${projectId}`;
    this.graphifyEnabledCache.delete(cacheKey);
  }

  private calcRawRecencyScore(createdAt: string): number {
    const docDate = Date.parse(createdAt);
    if (!Number.isFinite(docDate)) return 0;
    const ageDays = (Date.now() - docDate) / (1000 * 60 * 60 * 24);
    const score = Math.pow(0.5, ageDays / 30);
    return Number.isFinite(score) ? score : 0;
  }

  /**
   * M18: tier on the raw cosine similarity of the vector hit (the per-query
   * min-max-normalised finalScore is only for ranking). A hit with no vector
   * similarity matched lexically only and is capped at 'low'.
   */
  private tierFor(id: string, simMap: Map<string, number>): 'high' | 'medium' | 'low' | 'none' {
    const cosine = simMap.get(id);
    if (cosine === undefined) return 'low';
    if (cosine >= this.similarityHigh) return 'high';
    if (cosine >= this.similarityMedium) return 'medium';
    if (cosine >= this.similarityLow) return 'low';
    return 'none';
  }
}
