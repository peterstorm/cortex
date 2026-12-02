/**
 * Tests for recall command
 * Uses in-memory SQLite and a mocked local embedder
 */


import { Database } from 'bun:sqlite';
import fc from 'fast-check';
import {
  buildQueryEmbeddingText,
  executeRecall,
  formatRecallResult,
  formatRecallError,
  type RecallOptions,
  type RecallError,
} from './recall.js';
import { openDatabase, insertMemory, insertEdge } from '../infra/db.js';
import { createMemory, createEdge } from '../core/types.js';
import * as localEmbed from '../infra/local-embed.js';
import type { MockInstance } from 'vitest';

// Setup test databases
function setupTestDbs(): { projectDb: Database; globalDb: Database } {
  const projectDb = openDatabase(':memory:');
  const globalDb = openDatabase(':memory:');
  return { projectDb, globalDb };
}

// Helper: Create test memory
function createTestMemory(overrides: Partial<Parameters<typeof createMemory>[0]> = {}) {
  const now = new Date().toISOString();
  return createMemory({
    id: overrides.id ?? `mem-${Math.random().toString(36).slice(2, 9)}`,
    content: overrides.content ?? 'Test content',
    summary: overrides.summary ?? 'Test summary',
    memory_type: overrides.memory_type ?? 'decision',
    scope: overrides.scope ?? 'project',
    local_embedding: overrides.local_embedding ?? new Float32Array(512).fill(0.5),
    confidence: overrides.confidence ?? 0.8,
    priority: overrides.priority ?? 5,
    pinned: overrides.pinned ?? false,
    source_type: overrides.source_type ?? 'extraction',
    source_session: overrides.source_session ?? 'session-1',
    source_context: overrides.source_context ?? JSON.stringify({ branch: 'main' }),
    tags: overrides.tags ?? [],
    access_count: overrides.access_count ?? 0,
    last_accessed_at: overrides.last_accessed_at ?? now,
    created_at: overrides.created_at ?? now,
    updated_at: overrides.updated_at ?? now,
    status: overrides.status ?? 'active',
  });
}

describe('recall command', () => {
  let embedLocalSpy: MockInstance<typeof localEmbed.embedLocal>;

  beforeEach(() => {
    // Reset and recreate mocks for each test
    embedLocalSpy = vi.spyOn(localEmbed, 'embedLocal').mockImplementation(async () => {
      return new Float32Array(512).fill(0.5);
    });

  });

  afterEach(() => {
    // Restore original implementations
    embedLocalSpy?.mockRestore();
  });

  test('semantic search (project + global merge)', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    // Insert test memories
    const projectMem = createTestMemory({ scope: 'project', summary: 'Project decision' });
    const globalMem = createTestMemory({ scope: 'global', summary: 'Global pattern' });

    insertMemory(projectDb, projectMem);
    insertMemory(globalDb, globalMem);

    const options: RecallOptions = {
      query: 'test query',
      limit: 10,
    };

    const result = await executeRecall(projectDb, globalDb, options);

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(result.result.method).toBe('semantic');
    expect(result.result.results.length).toBeGreaterThan(0);

    // Should have embedded the query
    expect(localEmbed.embedLocal).toHaveBeenCalledTimes(1);
  });

  test('embeds the bare query, with no metadata prefix', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    const mem = createTestMemory({ summary: 'Test memory' });
    insertMemory(projectDb, mem);

    await executeRecall(projectDb, globalDb, { query: '  test query  ' });

    // A prefix shared with every stored memory ([project:<name>]) scored any
    // query, even an empty one, against every memory: see buildQueryEmbeddingText.
    expect(localEmbed.embedLocal).toHaveBeenCalledWith('test query');
  });

  test('keyword search fallback when forced', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    // Insert test memories
    const projectMem = createTestMemory({ content: 'Important decision about API design' });
    insertMemory(projectDb, projectMem);

    const options: RecallOptions = {
      query: 'API design',
      limit: 10,
      keyword: true, // semantic is always available; force the keyword path
    };

    const result = await executeRecall(projectDb, globalDb, options);

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(result.result.method).toBe('keyword');
    expect(result.result.results.length).toBeGreaterThan(0);

    // Should NOT have embedded anything
    expect(localEmbed.embedLocal).not.toHaveBeenCalled();
  });

  test('keyword search with --keyword flag', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    const mem = createTestMemory({ content: 'Keyword search test' });
    insertMemory(projectDb, mem);

    const options: RecallOptions = {
      query: 'keyword',
      keyword: true, // Force keyword search
    };

    const result = await executeRecall(projectDb, globalDb, options);

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(result.result.method).toBe('keyword');
    expect(localEmbed.embedLocal).not.toHaveBeenCalled();
  });

  test('keyword search finds raw code content via FTS5 (US3-2)', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    // Insert code memory with JWT content but summary that doesn't mention jwt
    const codeMem = createTestMemory({
      memory_type: 'code',
      content: 'export function verifyAuth(token: string) {\n  return jwt.verify(token, secret);\n}',
      summary: 'Authentication verification function',
      local_embedding: null,
    });
    insertMemory(projectDb, codeMem);

    const options: RecallOptions = {
      query: 'jwt',
      keyword: true, // force the keyword path
    };

    const result = await executeRecall(projectDb, globalDb, options);

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(result.result.method).toBe('keyword');
    expect(result.result.results.length).toBeGreaterThan(0);

    const found = result.result.results.find((r) => r.memory.id === codeMem.id);
    expect(found).toBeDefined();
  });

  test('branch filter', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    // Insert memories on different branches
    const mainMem = createTestMemory({
      summary: 'Main branch memory',
      source_context: JSON.stringify({ branch: 'main' }),
    });
    const featureMem = createTestMemory({
      summary: 'Feature branch memory',
      source_context: JSON.stringify({ branch: 'feature/new' }),
    });

    insertMemory(projectDb, mainMem);
    insertMemory(projectDb, featureMem);

    const options: RecallOptions = {
      query: 'test',
      branch: 'main', // Filter for main branch
    };

    const result = await executeRecall(projectDb, globalDb, options);

    expect(result.success).toBe(true);
    if (!result.success) return;

    // Should only return main branch memory
    for (const searchResult of result.result.results) {
      const context = JSON.parse(searchResult.memory.source_context);
      expect(context.branch).toBe('main');
    }
  });

  test('follows source_of edges to get code blocks', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    // Create prose description and linked code block
    const proseMem = createTestMemory({
      memory_type: 'code_description',
      summary: 'Prose explanation',
    });
    const codeMem = createTestMemory({
      memory_type: 'code',
      summary: 'Raw code',
    });

    insertMemory(projectDb, proseMem);
    insertMemory(projectDb, codeMem);

    // Create source_of edge: prose -> code
    const edge = createEdge({
      id: 'edge-1',
      source_id: proseMem.id,
      target_id: codeMem.id,
      relation_type: 'source_of',
      strength: 1.0,
      bidirectional: false,
      status: 'active',
      created_at: new Date().toISOString(),
    });
    insertEdge(projectDb, edge);

    const options: RecallOptions = {
      query: 'prose',
    };

    const result = await executeRecall(projectDb, globalDb, options);

    expect(result.success).toBe(true);
    if (!result.success) return;

    // Find the prose memory in results
    const proseResult = result.result.results.find(
      (r) => r.memory.id === proseMem.id
    );

    expect(proseResult).toBeDefined();
    if (!proseResult) return;

    // Should have related code block
    expect(proseResult.related.length).toBeGreaterThan(0);
    const relatedCode = proseResult.related.find((m) => m.id === codeMem.id);
    expect(relatedCode).toBeDefined();
  });

  test('follows graph edges for related memories (depth 2)', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    // Create chain: mem1 -> mem2 -> mem3
    const mem1 = createTestMemory({ summary: 'Memory 1' });
    const mem2 = createTestMemory({ summary: 'Memory 2' });
    const mem3 = createTestMemory({ summary: 'Memory 3' });

    insertMemory(projectDb, mem1);
    insertMemory(projectDb, mem2);
    insertMemory(projectDb, mem3);

    // Create edges
    insertEdge(projectDb, {
      source_id: mem1.id,
      target_id: mem2.id,
      relation_type: 'relates_to',
      strength: 0.8,
      bidirectional: true,
      status: 'active',
    });

    insertEdge(projectDb, {
      source_id: mem2.id,
      target_id: mem3.id,
      relation_type: 'relates_to',
      strength: 0.8,
      bidirectional: true,
      status: 'active',
    });

    const options: RecallOptions = {
      query: 'test',
    };

    const result = await executeRecall(projectDb, globalDb, options);

    expect(result.success).toBe(true);
    if (!result.success) return;

    // Find mem1 in results
    const mem1Result = result.result.results.find((r) => r.memory.id === mem1.id);
    expect(mem1Result).toBeDefined();

    if (!mem1Result) return;

    // Should have mem2 and mem3 in related (depth 2)
    const relatedIds = mem1Result.related.map((m) => m.id);
    expect(relatedIds).toContain(mem2.id);
    expect(relatedIds).toContain(mem3.id);
  });

  test('updates access stats (FR-037)', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    const mem = createTestMemory({ access_count: 0 });
    insertMemory(projectDb, mem);

    const options: RecallOptions = {
      query: 'test',
    };

    await executeRecall(projectDb, globalDb, options);

    // Verify access_count incremented
    const stmt = projectDb.prepare<{ access_count: number }, [string]>(
      'SELECT access_count FROM memories WHERE id = ?'
    );
    const row = stmt.get(mem.id);

    expect(row?.access_count).toBe(1);
  });

  test('empty query error', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    const options: RecallOptions = {
      query: '', // Empty query
    };

    const result = await executeRecall(projectDb, globalDb, options);

    expect(result.success).toBe(false);
    if (result.success) return;

    expect(result.error.type).toBe('empty_query');
  });

  test('merges and deduplicates project + global results', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    // Insert same memory in both DBs (simulates sync scenario)
    const mem = createTestMemory({ id: 'shared-mem', summary: 'Shared memory' });
    insertMemory(projectDb, mem);
    insertMemory(globalDb, mem);

    const options: RecallOptions = {
      query: 'shared',
    };

    const result = await executeRecall(projectDb, globalDb, options);

    expect(result.success).toBe(true);
    if (!result.success) return;

    // Should deduplicate - only one instance of shared-mem
    const sharedResults = result.result.results.filter(
      (r) => r.memory.id === 'shared-mem'
    );
    expect(sharedResults.length).toBe(1);
  });

  test('respects limit parameter', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    // Insert many memories
    for (let i = 0; i < 20; i++) {
      const mem = createTestMemory({ summary: `Memory ${i}` });
      insertMemory(projectDb, mem);
    }

    const options: RecallOptions = {
      query: 'memory',
      limit: 5, // Limit to 5 results
    };

    const result = await executeRecall(projectDb, globalDb, options);

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(result.result.results.length).toBeLessThanOrEqual(5);
  });

  test('format recall result', () => {
    const mem = createTestMemory();
    const formatted = formatRecallResult({
      success: true,
      result: {
        results: [
          {
            memory: mem,
            score: 0.95,
            source: 'project',
            related: [],
          },
        ],
        method: 'semantic',
      },
    });

    expect(formatted).toContain('semantic');
    expect(formatted).toContain('project');
    expect(typeof formatted).toBe('string');
  });

  test('format recall errors', () => {
    const errors: RecallError[] = [
      { type: 'empty_query' },
      { type: 'embedding_failed', message: 'Network error' },
      { type: 'search_failed', message: 'DB error' },
    ];

    for (const error of errors) {
      const formatted = formatRecallError(error);
      expect(typeof formatted).toBe('string');
      expect(formatted.length).toBeGreaterThan(0);
    }
  });
});
// ============================================================================
// Regression tests: findings 10, 11, 13 — tiered keyword search,
// active-only enrichment, top-3 access-stat updates
// ============================================================================

import { getMemory as getMemoryById } from '../infra/db.js';

describe('tiered keyword search (finding 10)', () => {
  test('stopword-heavy natural-language query finds the memory via OR fallback', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    insertMemory(projectDb, createTestMemory({
      id: 'pool-mem',
      content: 'We use pgbouncer for connection pooling in production',
      summary: 'pgbouncer connection pooling',
      embedding: null,
    }));

    // Raw implicit-AND over all tokens ("how" AND "should" AND ... AND
    // "pooling") returned 0 results before the tiered fix.
    const result = await executeRecall(projectDb, globalDb, {
      query: 'how should we be handling the connection pooling here',
      keyword: true,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.result.method).toBe('keyword');
    expect(result.result.results.some(r => r.memory.id === 'pool-mem')).toBe(true);
  });

  test('precision preserved: AND hits rank ahead of OR-only hits', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    insertMemory(projectDb, createTestMemory({
      id: 'both-tokens',
      content: 'embedding backfill strategy for the queue',
      summary: 'embedding backfill strategy',
      embedding: null,
    }));
    insertMemory(projectDb, createTestMemory({
      id: 'one-token',
      content: 'embedding dimensions mismatch bug',
      summary: 'embedding dimensions',
      embedding: null,
    }));

    const result = await executeRecall(projectDb, globalDb, {
      query: 'embedding backfill',
      keyword: true,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    // AND match (contains both tokens) comes first
    expect(result.result.results[0].memory.id).toBe('both-tokens');
  });
});

describe('active-only related enrichment (finding 11)', () => {
  test('superseded memories no longer resurface under Related', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    const merged = createTestMemory({
      id: 'merged-mem',
      content: 'merged knowledge about caching layers',
      summary: 'merged caching knowledge',
      embedding: null,
    });
    const ancestor = createTestMemory({
      id: 'ancestor-mem',
      content: 'old superseded caching memory',
      summary: 'old caching memory',
      status: 'superseded',
      embedding: null,
    });
    insertMemory(projectDb, merged);
    insertMemory(projectDb, ancestor);
    insertEdge(projectDb, {
      source_id: 'merged-mem',
      target_id: 'ancestor-mem',
      relation_type: 'supersedes',
      strength: 1.0,
      bidirectional: false,
      status: 'active',
    });

    const result = await executeRecall(projectDb, globalDb, {
      query: 'caching layers',
      keyword: true,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    const hit = result.result.results.find(r => r.memory.id === 'merged-mem');
    expect(hit).toBeDefined();
    expect(hit!.related.some(m => m.id === 'ancestor-mem')).toBe(false);
  });
});

describe('access stats limited to top results (finding 13)', () => {
  test('4th+ results keep their access stats untouched', async () => {
    const { projectDb, globalDb } = setupTestDbs();

    const oldTimestamp = '2020-01-01T00:00:00.000Z';
    for (let i = 0; i < 5; i++) {
      // Orthogonal vectors: five distinct facts, none a restatement of another.
      const oneHot = new Float32Array(512);
      oneHot[i] = 1;
      insertMemory(projectDb, createTestMemory({
        id: `hit-${i}`,
        content: `frobnicator subsystem detail number ${i}`,
        summary: `frobnicator detail ${i}`,
        embedding: null,
        local_embedding: oneHot,
        access_count: 0,
        last_accessed_at: oldTimestamp,
      }));
    }

    const result = await executeRecall(projectDb, globalDb, {
      query: 'frobnicator',
      keyword: true,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.result.results.length).toBe(5);

    // Exactly the top 3 got their stats bumped
    const topIds = result.result.results.slice(0, 3).map(r => r.memory.id);
    const tailIds = result.result.results.slice(3).map(r => r.memory.id);

    for (const id of topIds) {
      const mem = getMemoryById(projectDb, id)!;
      expect(mem.access_count).toBe(1);
      expect(mem.last_accessed_at).not.toBe(oldTimestamp);
    }
    for (const id of tailIds) {
      const mem = getMemoryById(projectDb, id)!;
      expect(mem.access_count).toBe(0);
      expect(mem.last_accessed_at).toBe(oldTimestamp);
    }
  });
});

describe('buildQueryEmbeddingText', () => {
  test('adds nothing to the query: every token it embeds came from the user', () => {
    fc.assert(
      fc.property(fc.string(), (query) => {
        const text = buildQueryEmbeddingText(query);
        expect(query.includes(text)).toBe(true);
        expect(text).toBe(text.trim());
      })
    );
  });

  test('is idempotent', () => {
    fc.assert(
      fc.property(fc.string(), (query) => {
        const once = buildQueryEmbeddingText(query);
        expect(buildQueryEmbeddingText(once)).toBe(once);
      })
    );
  });
});

describe('distinct facts (restatements do not take result slots)', () => {
  // Query along axis 0; a memory's remainder on `axis`, so same-axis memories
  // restate each other and different-axis memories are distinct facts.
  const vec = (score: number, axis: number): Float32Array => {
    const v = new Float32Array(512);
    v[0] = score;
    v[axis] = Math.sqrt(1 - score * score);
    return v;
  };
  let spy: MockInstance<typeof localEmbed.embedLocal>;

  beforeEach(() => {
    spy = vi.spyOn(localEmbed, 'embedLocal').mockImplementation(async () => vec(1, 1));
  });

  afterEach(() => {
    spy.mockRestore();
  });

  test('REGRESSION: a memory that shares no word with the query is still ranked', async () => {
    // The ranking used to see only the memories a keyword OR search returned,
    // whenever that search found any: one sharing a generic word with the
    // query shut out a paraphrase that matched it in meaning.
    const { projectDb, globalDb } = setupTestDbs();
    insertMemory(projectDb, createTestMemory({
      id: 'paraphrase',
      content: 'pgbouncer sits in front of postgres in production',
      summary: 'pgbouncer in front of postgres',
      local_embedding: vec(0.8, 1),
    }));
    insertMemory(projectDb, createTestMemory({
      id: 'shares-a-word',
      content: 'flaky connection to the CI runner',
      summary: 'flaky CI connection',
      local_embedding: vec(0.1, 2),
    }));

    const result = await executeRecall(projectDb, globalDb, { query: 'how is connection pooling set up' });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.result.results.map((r) => r.memory.id)).toEqual(['paraphrase']);
  });

  test('a restatement in either database gives its slot to the next distinct fact', async () => {
    const { projectDb, globalDb } = setupTestDbs();
    const seed = (db: Database, id: string, score: number, axis: number, scope: 'project' | 'global' = 'project') =>
      insertMemory(db, createTestMemory({ id, scope, content: `zz ${id}`, summary: `zz ${id}`, local_embedding: vec(score, axis) }));
    seed(projectDb, 'fact', 0.8, 1);
    seed(projectDb, 'fact-reworded', 0.79, 1);
    seed(globalDb, 'fact-in-global', 0.78, 1, 'global');
    seed(projectDb, 'other-fact', 0.6, 2);

    const result = await executeRecall(projectDb, globalDb, { query: 'unrelated words', limit: 2 });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.result.results.map((r) => r.memory.id)).toEqual(['fact', 'other-fact']);
  });
});
