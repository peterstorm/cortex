/**
 * Tests for extract command
 * Simplified tests for bun test runner
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import type { HookInput, MemoryCandidate, Memory } from '../core/types.js';
import { createMemory } from '../core/types.js';
import {
  openDatabase,
  insertMemory,
  getMemory,
  getActiveMemories,
  getExtractionCheckpoint,
  saveExtractionCheckpoint,
  getAllEntities,
  getCurrentFacts,
  insertFact,
  upsertEntity,
} from '../infra/db.js';
import { createFact, type EntityType } from '../core/entities.js';
import { truncateTranscript, buildExtractionPrompt, parseExtractionResponse } from '../core/extraction.js';
import { tokenize, jaccardSimilarity, classifySimilarity } from '../core/similarity.js';
import {
  deduplicateCandidates,
  applyDedupMerges,
  executeExtract as extractForProject,
  computeEdgeCandidates,
  computeEdgeCandidatesForBatch,
  computeSimilarityAndCreateEdges,
} from './extract.js';
import { locateProject } from '../core/project-location.js';
import { PROJECTION_VERSION } from '../core/transcript-projection.js';
import type { DedupPolicy, DedupThresholds } from '../core/calibration.js';
import type { CandidateVectors } from '../core/cross-database.js';
import { MAX_EDGES_PER_MEMORY, cosineCalibrationFor, dedupPolicyFor } from '../config.js';
import { LlmProviderRefusedError } from '../infra/llm-failure.js';

/** Extract for a session whose directory is its own project: it is in no repository. */
const executeExtract = (input: HookInput, projectDb: Database, globalDb: Database | null = null) =>
  extractForProject(
    input,
    projectDb,
    globalDb,
    locateProject(input.cwd, { kind: 'not-a-repository' }, new Set()),
  );

// Mock the LLM boundary so executeExtract tests never shell out to `claude`,
// and the local embedding model so no ONNX weights are loaded. The
// availability flag is a vi.fn so the gate's branches are exercisable.
const mockExtractMemories = vi.fn();
const mockIsClaudeLlmAvailable = vi.fn();
const mockResolveEndpoint = vi.fn();
const mockEnsureModelLoaded = vi.fn();
vi.mock('../infra/claude-llm.js', () => ({
  isClaudeLlmAvailable: () => mockIsClaudeLlmAvailable(),
  extractMemories: (prompt: string) => mockExtractMemories(prompt),
}));
vi.mock('../infra/llm-client.js', () => ({
  resolveOpenAiCompatEndpoint: () => mockResolveEndpoint(),
}));
const mockEmbedLocal = vi.fn();
vi.mock('../infra/local-embed.js', () => ({
  ensureModelLoaded: () => mockEnsureModelLoaded(),
  embedLocal: (text: string) => mockEmbedLocal(text),
}));

beforeEach(() => {
  mockEnsureModelLoaded.mockReset().mockResolvedValue(false);
  mockEmbedLocal.mockReset().mockRejectedValue(new Error('local embedding model disabled in tests'));
});

describe('extract command - core logic', () => {
  let db: Database;
  let input: HookInput;
  const projectDirs: string[] = [];

  beforeEach(() => {
    // Setup in-memory database
    db = openDatabase(':memory:');

    mockIsClaudeLlmAvailable.mockReset().mockReturnValue(true);
    mockResolveEndpoint.mockReset().mockReturnValue(null);

    // A real, writable project directory: executeExtract takes its per-project
    // lock under `<cwd>/.memory/locks` before the LLM gate, so a cwd that
    // cannot be created (e.g. /home/user/project) defers on `lock io-error`
    // and never reaches the branch under test. The transcript is deliberately
    // absent, so a run that passes the gate ends there with nothing to extract.
    const cwd = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'cortex-extract-gate-'));
    projectDirs.push(cwd);
    input = {
      session_id: 'test-session-123',
      transcript_path: nodePath.join(cwd, 'missing-transcript.jsonl'),
      cwd,
    };
  });

  afterAll(() => {
    for (const dir of projectDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('LLM availability gate', () => {
    it('proceeds when the direct endpoint is configured and no CLI is available', async () => {
      // The A01 fix: the gate accepts either transport, so a direct-endpoint
      // user without the CLI binary is NOT skipped. The run then reaches the
      // missing transcript and succeeds with nothing to extract, which only a
      // run past the gate can do.
      mockIsClaudeLlmAvailable.mockReturnValue(false);
      mockResolveEndpoint.mockReturnValue({ baseUrl: 'http://llm.example/v1', apiKey: 'k', model: 'm' });

      const result = await executeExtract(input, db);

      expect(result).toMatchObject({ kind: 'succeeded', extracted_count: 0 });
    });

    it('skips extraction when no transport is available at all', async () => {
      mockIsClaudeLlmAvailable.mockReturnValue(false);
      mockResolveEndpoint.mockReturnValue(null);

      const result = await executeExtract(input, db);

      expect(result.kind).toBe('failed');
      if (result.kind === 'failed') expect(result.error).toMatch(/no LLM available/i);
    });
  });

  describe('transcript truncation', () => {
    it('truncates transcript larger than maxBytes', () => {
      const longTranscript = 'a'.repeat(150_000);
      const result = truncateTranscript(longTranscript, 100_000, 0);

      expect(result.newCursor).toBeLessThan(longTranscript.length);
      expect(result.truncated.length).toBeLessThanOrEqual(100_000);
    });

    it('returns full transcript if within maxBytes', () => {
      const shortTranscript = 'short';
      const result = truncateTranscript(shortTranscript, 100_000, 0);

      expect(result.truncated).toBe(shortTranscript);
      expect(result.newCursor).toBe(shortTranscript.length);
    });

    it('resumes from cursor position', () => {
      const transcript = 'line1\nline2\nline3\n';
      const result = truncateTranscript(transcript, 100_000, 6);

      expect(result.truncated).toBe('line2\nline3\n');
      expect(result.newCursor).toBe(transcript.length);
    });
  });

  describe('extraction prompt building', () => {
    it('includes git context in prompt', () => {
      const transcript = 'test transcript';
      const gitContext = {
        branch: 'feature/test',
        recent_commits: ['commit1', 'commit2'],
        changed_files: ['file1.ts', 'file2.ts'],
      };

      const prompt = buildExtractionPrompt(transcript, gitContext, 'test-project');

      expect(prompt).toContain('feature/test');
      expect(prompt).toContain('commit1');
      expect(prompt).toContain('file1.ts');
      expect(prompt).toContain('test transcript');
    });

    it('includes memory type instructions', () => {
      const transcript = 'test';
      const gitContext = {
        branch: 'main',
        recent_commits: [],
        changed_files: [],
      };

      const prompt = buildExtractionPrompt(transcript, gitContext, 'proj');

      expect(prompt).toContain('architecture');
      expect(prompt).toContain('decision');
      expect(prompt).toContain('pattern');
      expect(prompt).toContain('gotcha');
    });
  });

  describe('extraction response parsing', () => {
    it('parses valid JSON response', () => {
      const response = JSON.stringify([
        {
          content: 'Test content',
          summary: 'Test summary',
          memory_type: 'decision',
          scope: 'project',
          confidence: 0.9,
          priority: 8,
          tags: ['test'],
        },
      ]);

      const result = parseExtractionResponse(response);

      expect(result.kind).toBe('ok');
      if (result.kind !== 'ok') throw new Error('expected ok');
      expect(result.memories.length).toBe(1);
      expect(result.memories[0].content).toBe('Test content');
      expect(result.memories[0].memory_type).toBe('decision');
    });

    it('handles markdown code blocks', () => {
      const response = '```json\n[{"content":"test","summary":"test","memory_type":"context","scope":"project","confidence":0.5,"priority":5,"tags":[]}]\n```';

      const result = parseExtractionResponse(response);

      expect(result.kind).toBe('ok');
      if (result.kind !== 'ok') throw new Error('expected ok');
      expect(result.memories.length).toBe(1);
    });

    it('returns parse_error for invalid JSON', () => {
      const response = 'not json';

      const result = parseExtractionResponse(response);

      expect(result.kind).toBe('parse_error');
    });

    it('returns parse_error when a non-empty candidate array is entirely invalid', () => {
      const response = JSON.stringify({
        memories: [{ content: 'missing every required field' }],
        entities: [],
      });

      expect(parseExtractionResponse(response).kind).toBe('parse_error');
    });

    it('returns parse_error when a response mixes valid and invalid candidates', () => {
      const response = JSON.stringify([
        {
          content: 'Valid',
          summary: 'Valid',
          memory_type: 'decision',
          scope: 'project',
          confidence: 0.9,
          priority: 8,
          tags: [],
        },
        {
          content: 'Invalid',
          summary: 'Invalid',
          memory_type: 'invalid_type',
          scope: 'project',
          confidence: 0.9,
          priority: 8,
          tags: [],
        },
        {
          content: 'Invalid2',
          summary: 'Invalid2',
          memory_type: 'decision',
          scope: 'project',
          confidence: 2.0, // Out of range
          priority: 8,
          tags: [],
        },
      ]);

      expect(parseExtractionResponse(response)).toMatchObject({
        kind: 'parse_error',
        raw: response,
        reason: expect.stringContaining('memory candidate'),
      });
    });
  });

  describe('similarity computation', () => {
    it('computes Jaccard similarity correctly', () => {
      const text1 = 'Pattern X involves modular architecture';
      const text2 = 'Modular architecture enables testability';

      const tokens1 = tokenize(text1);
      const tokens2 = tokenize(text2);

      const similarity = jaccardSimilarity(tokens1, tokens2);

      expect(similarity).toBeGreaterThan(0.1); // Some overlap
      expect(similarity).toBeLessThan(1.0);    // Not identical
    });

    it('returns 0 for completely different texts', () => {
      const text1 = 'Python data processing';
      const text2 = 'CSS flexbox layout';

      const tokens1 = tokenize(text1);
      const tokens2 = tokenize(text2);

      const similarity = jaccardSimilarity(tokens1, tokens2);

      expect(similarity).toBe(0);
    });

    it('classifies similarity into actions', () => {
      const ignore = classifySimilarity(0.05);
      expect(ignore.action).toBe('ignore');

      const relate = classifySimilarity(0.25);
      expect(relate.action).toBe('relate');

      const suggest = classifySimilarity(0.45);
      expect(suggest.action).toBe('suggest');

      const consolidate = classifySimilarity(0.6);
      expect(consolidate.action).toBe('consolidate');
    });
  });

  describe('database operations', () => {
    it('saves and retrieves extraction checkpoint', () => {
      saveExtractionCheckpoint(db, {
        session_id: 'test-session',
        cursor_position: 1234,
        extracted_at: new Date().toISOString(),
        transcript_length: 5000,
        projection_version: PROJECTION_VERSION,
      });

      const checkpoint = getExtractionCheckpoint(db, 'test-session');

      expect(checkpoint).not.toBeNull();
      expect(checkpoint!.session_id).toBe('test-session');
      expect(checkpoint!.cursor_position).toBe(1234);
    });

    it('updates existing checkpoint', () => {
      // First save
      saveExtractionCheckpoint(db, {
        session_id: 'test-session',
        cursor_position: 100,
        extracted_at: new Date().toISOString(),
        transcript_length: 5000,
        projection_version: PROJECTION_VERSION,
      });

      // Update
      saveExtractionCheckpoint(db, {
        session_id: 'test-session',
        cursor_position: 200,
        extracted_at: new Date().toISOString(),
        transcript_length: 5000,
        projection_version: PROJECTION_VERSION,
      });

      const checkpoint = getExtractionCheckpoint(db, 'test-session');

      expect(checkpoint!.cursor_position).toBe(200);
    });
  });
});

describe('deduplicateCandidates', () => {
  const now = new Date().toISOString();

  /** One set of merge/skip/intra-batch thresholds for both spaces. */
  const policyAt = (mergeFrom: number, skipFrom = 0.85, intraBatch = 0.75): DedupPolicy => {
    const thresholds: DedupThresholds = {
      existing: { kind: 'merge-then-skip', mergeFrom, skipFrom },
      intraBatch,
    };
    return { jaccard: thresholds, cosine: thresholds };
  };
  const BGE_POLICY = dedupPolicyFor(cosineCalibrationFor('Xenova/bge-small-en-v1.5'));
  const POTION_POLICY = dedupPolicyFor(cosineCalibrationFor('minishlab/potion-retrieval-32M'));

  /** A 512-d unit vector whose cosine to vecAt(1) is `cosine`. */
  function vecAt(cosine: number): Float32Array {
    const v = new Float32Array(512);
    v[0] = cosine;
    v[1] = Math.sqrt(1 - cosine * cosine);
    return v;
  }

  /** Each candidate's own vector, in candidate order, with no other-database vector. */
  const ownVectors = (...own: readonly Float32Array[]): ReadonlyMap<number, CandidateVectors> =>
    new Map(own.map((vector, i) => [i, { own: vector, asOtherDatabase: null }]));

  /** Each candidate's own and other-database vectors, in candidate order. */
  const pairedVectors = (...pairs: readonly (readonly [Float32Array, Float32Array])[]): ReadonlyMap<number, CandidateVectors> =>
    new Map(pairs.map(([own, asOtherDatabase], i) => [i, { own, asOtherDatabase }]));

  function makeMemory(overrides: Partial<Memory>): Memory {
    return createMemory({
      id: 'test-id',
      content: 'default content',
      summary: 'default content',
      memory_type: 'context',
      scope: 'project',
      confidence: 0.9,
      priority: 5,
      pinned: false,
      source_type: 'extraction',
      source_session: 'sess',
      source_context: '{}',
      tags: [],
      embedding: null,
      local_embedding: null,
      access_count: 0,
      last_accessed_at: now,
      created_at: now,
      updated_at: now,
      status: 'active',
      ...overrides,
    });
  }

  function makeCandidate(overrides: Partial<MemoryCandidate>): MemoryCandidate {
    return {
      content: 'default content',
      summary: 'default content',
      memory_type: 'context',
      scope: 'project',
      confidence: 0.8,
      priority: 5,
      tags: [],
      ...overrides,
    };
  }

  it('filters candidates matching existing memories by Jaccard', () => {
    const existing = [makeMemory({
      summary: 'Use functional core imperative shell pattern for commands',
      content: 'Use functional core imperative shell pattern to separate pure logic from IO in all commands',
    })];
    const candidates = [makeCandidate({
      summary: 'Functional core imperative shell pattern for commands',
      content: 'Apply functional core imperative shell pattern to separate pure logic from IO in all services',
    })];

    // High Jaccard overlap (~0.82) + no embeddings → merge (between threshold and ceiling)
    const { kept, merges } = deduplicateCandidates(candidates, existing, new Map(), policyAt(0.75, 0.90));
    expect(merges).toHaveLength(1);
    expect(kept).toHaveLength(0);
  });

  it('keeps candidates that differ from existing memories', () => {
    const existing = [makeMemory({
      summary: 'Database uses PostgreSQL',
      content: 'Database uses PostgreSQL for persistence',
    })];
    const candidates = [makeCandidate({
      summary: 'Frontend uses React hooks',
      content: 'Frontend uses React hooks for state management',
    })];

    const { kept, skipped } = deduplicateCandidates(candidates, existing, new Map(), policyAt(0.45));
    expect(skipped).toBe(0);
    expect(kept).toHaveLength(1);
  });

  it('catches semantic duplicates via cosine when Jaccard is in maybe range', () => {
    // Create an embedding vector — same for both to simulate semantic similarity
    const sharedEmbedding = new Float32Array(384);
    for (let i = 0; i < 384; i++) sharedEmbedding[i] = Math.sin(i * 0.1);

    // Texts with partial word overlap — enough for "maybe" range (Jaccard 0.1-0.6)
    // but not enough for Jaccard alone to exceed 0.45
    const existing = [makeMemory({
      summary: 'Prefer immutable data structures in TypeScript code',
      content: 'Prefer immutable data structures in TypeScript code for safety',
      local_embedding: sharedEmbedding,
    })];

    const candidates = [makeCandidate({
      summary: 'Use readonly data types in TypeScript modules',
      content: 'Use readonly data types in TypeScript modules for correctness',
    })];

    // Candidate embedding is identical to existing → cosine = 1.0
    const { kept, skipped } = deduplicateCandidates(
      candidates, existing, ownVectors(sharedEmbedding), policyAt(0.45)
    );
    // Cosine of identical embeddings = 1.0, well above 0.45
    expect(skipped).toBe(1);
  });

  it('performs intra-batch dedup', () => {
    const candidates = [
      makeCandidate({
        summary: 'Use TypeScript strict mode always',
        content: 'Enable TypeScript strict mode in tsconfig',
      }),
      makeCandidate({
        summary: 'Use TypeScript strict mode always',
        content: 'Enable TypeScript strict mode in tsconfig for safety',
      }),
    ];

    const { kept, skipped } = deduplicateCandidates(candidates, [], new Map(), policyAt(0.45));
    expect(skipped).toBe(1);
    expect(kept).toHaveLength(1);
  });

  it('gracefully handles an empty candidate vectors map', () => {
    const candidates = [makeCandidate({
      summary: 'Test content here',
      content: 'Test content here for dedup',
    })];

    const { kept, skipped } = deduplicateCandidates(candidates, [], new Map(), policyAt(0.45));
    expect(kept).toHaveLength(1);
    expect(skipped).toBe(0);
  });

  describe('intra-batch dedup runs regardless of existing-memory match (finding: dedup gap)', () => {
    // 384-dim vector with all mass in the first two dims — lets us dial
    // exact cosine similarities between candidates and existing memories.
    function vecAtAngle(theta: number): Float32Array {
      const v = new Float32Array(384);
      v[0] = Math.cos(theta);
      v[1] = Math.sin(theta);
      return v;
    }

    it('skips a candidate that duplicates a kept candidate even when it also matches an existing memory', () => {
      // Existing X at angle 0.
      // Candidate A at 60°: cos vs X = 0.5 < threshold → kept as new.
      // Candidate B at acos(0.8): cos vs X = 0.8 → merge range [0.75, 0.85);
      //   cos vs A ≈ 0.92 ≥ intra-batch threshold → must be SKIPPED, not
      //   merged into X (near-identical content must not land twice).
      const existing = [makeMemory({
        id: 'existing-x',
        summary: 'existing memory about topic',
        content: 'existing memory about topic',
        local_embedding: vecAtAngle(0),
      })];

      const candidates = [
        makeCandidate({ summary: 'first kept candidate', content: 'first kept candidate' }),
        makeCandidate({ summary: 'second near duplicate', content: 'second near duplicate' }),
      ];
      const { kept, skipped, merges } = deduplicateCandidates(
        candidates, existing, ownVectors(vecAtAngle(Math.acos(0.5)), vecAtAngle(Math.acos(0.8))), BGE_POLICY
      );

      expect(kept).toHaveLength(1);
      expect(kept[0]).toBe(candidates[0]);
      expect(merges).toHaveLength(0); // B must NOT merge into X
      expect(skipped).toBe(1);        // B skipped as intra-batch duplicate
    });

    it('still merges into an existing memory when no kept candidate duplicates it', () => {
      const existing = [makeMemory({
        id: 'existing-x',
        summary: 'existing memory about topic',
        content: 'existing memory about topic',
        local_embedding: vecAtAngle(0),
      })];

      const candidates = [
        makeCandidate({ summary: 'merge range candidate', content: 'merge range candidate' }),
      ];
      const { kept, skipped, merges } = deduplicateCandidates(
        candidates, existing, ownVectors(vecAtAngle(Math.acos(0.8))), BGE_POLICY
      );

      expect(kept).toHaveLength(0);
      expect(skipped).toBe(0);
      expect(merges).toHaveLength(1);
      expect(merges[0].existingMemoryId).toBe('existing-x');
    });
  });

  describe('intra-batch dedup covers every candidate the batch already accounted for', () => {
    // Jaccard path (no vectors): policyAt(0.75, 0.85, 0.75).
    const existing = () => [makeMemory({
      id: 'existing-x',
      summary: 'Use functional core imperative shell pattern for commands',
      content: 'Use functional core imperative shell pattern to separate pure logic from IO in all commands',
    })];
    // Jaccard vs existing-x 0.83: the merge band.
    const mergedIntoX = makeCandidate({
      summary: 'Functional core imperative shell pattern for commands',
      content: 'Apply functional core imperative shell pattern to separate pure logic from IO in all services',
    });

    it('skips a second candidate restating one that merged into an existing memory (Jaccard path)', () => {
      // Jaccard 0.70 to existing-x (on its own it would be kept as new) but
      // 0.84 to mergedIntoX, past the 0.75 intra-batch bar.
      const restatesMerged = makeCandidate({
        summary: 'Functional core imperative shell pattern for services',
        content: 'Apply functional core imperative shell pattern to separate pure logic from IO in all services and workers',
      });
      const { kept, skipped, merges } = deduplicateCandidates(
        [mergedIntoX, restatesMerged], existing(), new Map(), policyAt(0.75, 0.85, 0.75)
      );
      expect(merges.map((m) => m.candidate)).toEqual([mergedIntoX]);
      expect(kept).toEqual([]);
      expect(skipped).toBe(1);
    });

    it('skips a second candidate restating one that merged into an existing memory (cosine path)', () => {
      // BGE bands: merge [0.75, 0.85), intra-batch 0.75. A at cos 0.80 to X merges;
      // B at cos 0.70 to X would be kept, but sits at cos ~0.99 to A.
      const x = [makeMemory({ id: 'existing-x', summary: 'alpha', content: 'alpha', local_embedding: vecAt(1) })];
      const pair = [
        makeCandidate({ summary: 'bravo', content: 'bravo' }),
        makeCandidate({ summary: 'charlie', content: 'charlie' }),
      ];
      const { kept, skipped, merges } = deduplicateCandidates(
        pair, x, ownVectors(vecAt(0.8), vecAt(0.7)), BGE_POLICY
      );
      expect(merges.map((m) => m.candidate)).toEqual([pair[0]]);
      expect(kept).toEqual([]);
      expect(skipped).toBe(1);
    });

    it('skips a second candidate restating one that was itself skipped as a copy of an existing memory', () => {
      // Potion: A at cos 0.93 to X is skipped; B at cos 0.90 to X would be kept,
      // but sits at cos ~0.997 to A — it restates content X already holds.
      const x = [makeMemory({ id: 'existing-x', summary: 'alpha', content: 'alpha', local_embedding: vecAt(1) })];
      const pair = [
        makeCandidate({ summary: 'bravo', content: 'bravo' }),
        makeCandidate({ summary: 'charlie', content: 'charlie' }),
      ];
      const { kept, skipped, reused } = deduplicateCandidates(
        pair, x, ownVectors(vecAt(0.93), vecAt(0.9)), POTION_POLICY
      );
      expect(kept).toEqual([]);
      expect(skipped).toBe(2);
      expect(reused.map((m) => m.id)).toEqual(['existing-x']);
    });
  });

  describe('the other database (skip-only)', () => {
    const heldThere = () => [makeMemory({
      id: 'held-elsewhere', summary: 'alpha bravo charlie', content: 'alpha bravo charlie', local_embedding: vecAt(1),
    })];
    const oneCandidate = [makeCandidate({ summary: 'delta echo foxtrot', content: 'delta echo foxtrot' })];

    it('skips a candidate the other database already holds at the skip floor, compared with its other-database embedding', () => {
      // Own-prefix vector says "new" (cos 0.5); embedded as the other database
      // would store it, it is a copy (cos 0.95).
      const { kept, skipped, heldElsewhere, reused } = deduplicateCandidates(
        oneCandidate, [], pairedVectors([vecAt(0.5), vecAt(0.95)]), POTION_POLICY, heldThere()
      );
      expect(kept).toEqual([]);
      expect(heldElsewhere).toBe(1);
      expect(skipped).toBe(0);
      // The copy lives in another database: nothing to replay edges against.
      expect(reused).toEqual([]);
    });

    it('keeps a candidate the other database holds only below the skip floor', () => {
      const { kept, heldElsewhere } = deduplicateCandidates(
        oneCandidate, [], pairedVectors([vecAt(0.5), vecAt(0.9)]), POTION_POLICY, heldThere()
      );
      expect(kept).toEqual(oneCandidate);
      expect(heldElsewhere).toBe(0);
    });

    it('never merges across databases: a Jaccard merge-band match there is kept here', () => {
      const other = [makeMemory({
        id: 'held-elsewhere',
        summary: 'Use functional core imperative shell pattern for commands',
        content: 'Use functional core imperative shell pattern to separate pure logic from IO in all commands',
      })];
      const candidate = [makeCandidate({
        summary: 'Functional core imperative shell pattern for commands',
        content: 'Apply functional core imperative shell pattern to separate pure logic from IO in all services',
      })];
      const { kept, merges, heldElsewhere } = deduplicateCandidates(
        candidate, [], new Map(), POTION_POLICY, other
      );
      expect(kept).toEqual(candidate);
      expect(merges).toEqual([]);
      expect(heldElsewhere).toBe(0);
    });

    it('a copy found in this database wins: it is reused for retry replay, not counted as held elsewhere', () => {
      const here = [makeMemory({ id: 'here', summary: 'alpha', content: 'alpha', local_embedding: vecAt(1) })];
      const { skipped, heldElsewhere, reused } = deduplicateCandidates(
        oneCandidate, here, pairedVectors([vecAt(0.95), vecAt(0.95)]), POTION_POLICY, heldThere()
      );
      expect(skipped).toBe(1);
      expect(heldElsewhere).toBe(0);
      expect(reused.map((m) => m.id)).toEqual(['here']);
    });

    it('a merge-band match here does not merge when the other database holds the candidate: it is held elsewhere', () => {
      // BGE: cos 0.8 to the memory here is its merge band [0.75, 0.85); the
      // other-database vector sits at cos 0.9, past its 0.85 skip floor there.
      const here = [makeMemory({ id: 'here', summary: 'alpha', content: 'alpha', local_embedding: vecAt(1) })];
      const { kept, merges, skipped, heldElsewhere } = deduplicateCandidates(
        oneCandidate, here, pairedVectors([vecAt(0.8), vecAt(0.9)]), BGE_POLICY, heldThere()
      );
      expect(merges).toEqual([]);
      expect(kept).toEqual([]);
      expect(skipped).toBe(0);
      expect(heldElsewhere).toBe(1);
    });

    it('a later candidate restating one held elsewhere is skipped as an intra-batch duplicate', () => {
      const pair = [
        makeCandidate({ summary: 'delta', content: 'delta' }),
        makeCandidate({ summary: 'echo', content: 'echo' }),
      ];
      const { kept, skipped, heldElsewhere } = deduplicateCandidates(
        pair, [], pairedVectors([vecAt(0.5), vecAt(0.95)], [vecAt(0.51), vecAt(0.6)]), POTION_POLICY, heldThere()
      );
      expect(kept).toEqual([]);
      expect(heldElsewhere).toBe(1);
      expect(skipped).toBe(1);
    });
  });

  describe('per-model calibration', () => {
    const existingAtZero = () => [makeMemory({
      id: 'existing-x',
      summary: 'alpha bravo charlie',
      content: 'alpha bravo charlie',
      local_embedding: vecAt(1),
    })];
    const oneCandidate = [makeCandidate({ summary: 'delta echo foxtrot', content: 'delta echo foxtrot' })];

    it('potion has no merge band: a 0.88 cosine (two rules on one subject) is kept, not merged', () => {
      const { kept, merges, skipped } = deduplicateCandidates(
        oneCandidate, existingAtZero(), ownVectors(vecAt(0.88)), POTION_POLICY
      );
      expect(merges).toHaveLength(0);
      expect(skipped).toBe(0);
      expect(kept).toHaveLength(1);
    });

    it('potion skips a candidate at cosine >= 0.92 and reuses the match', () => {
      const { kept, reused, skipped } = deduplicateCandidates(
        oneCandidate, existingAtZero(), ownVectors(vecAt(0.93)), POTION_POLICY
      );
      expect(kept).toHaveLength(0);
      expect(skipped).toBe(1);
      expect(reused.map((m) => m.id)).toEqual(['existing-x']);
    });

    it('BGE keeps its merge band: 0.8 merges, 0.88 is past its 0.85 ceiling and skips', () => {
      expect(deduplicateCandidates(oneCandidate, existingAtZero(), ownVectors(vecAt(0.88)), BGE_POLICY).skipped).toBe(1);
      expect(deduplicateCandidates(oneCandidate, existingAtZero(), ownVectors(vecAt(0.8)), BGE_POLICY).merges).toHaveLength(1);
    });

    it('potion intra-batch skips from 0.92 only', () => {
      const pair = [
        makeCandidate({ summary: 'one', content: 'one' }),
        makeCandidate({ summary: 'two', content: 'two' }),
      ];
      const near = deduplicateCandidates(pair, [], ownVectors(vecAt(1), vecAt(0.93)), POTION_POLICY);
      expect(near.kept).toHaveLength(1);
      const apart = deduplicateCandidates(pair, [], ownVectors(vecAt(1), vecAt(0.9)), POTION_POLICY);
      expect(apart.kept).toHaveLength(2);
    });

    it('an uncalibrated policy ignores vectors entirely, even identical ones', () => {
      const { kept, skipped } = deduplicateCandidates(
        oneCandidate, existingAtZero(), ownVectors(vecAt(1)), dedupPolicyFor(null)
      );
      expect(skipped).toBe(0);
      expect(kept).toHaveLength(1);
    });

    it('a Jaccard comparison is read against the Jaccard bands even under potion', () => {
      // No vector on the existing memory → Jaccard ≈ 0.82, in Jaccard's merge
      // band [0.75, 0.85) although potion itself has no merge band.
      const existing = [makeMemory({
        summary: 'Use functional core imperative shell pattern for commands',
        content: 'Use functional core imperative shell pattern to separate pure logic from IO in all commands',
      })];
      const candidates = [makeCandidate({
        summary: 'Functional core imperative shell pattern for commands',
        content: 'Apply functional core imperative shell pattern to separate pure logic from IO in all services',
      })];
      const { merges } = deduplicateCandidates(candidates, existing, ownVectors(vecAt(1)), POTION_POLICY);
      expect(merges).toHaveLength(1);
    });
  });
});

// ============================================================================
// applyDedupMerges — dead merge targets (finding: merge target may be dead)
// ============================================================================

describe('applyDedupMerges', () => {
  const gitContext = { branch: 'main', recent_commits: [], changed_files: [] };
  const now = new Date().toISOString();

  function makeMemory(overrides: Partial<Memory>): Memory {
    return createMemory({
      id: 'target-id',
      content: 'target content',
      summary: 'target summary',
      memory_type: 'context',
      scope: 'project',
      confidence: 0.9,
      priority: 5,
      source_type: 'extraction',
      source_session: 'sess',
      source_context: '{}',
      created_at: now,
      updated_at: now,
      last_accessed_at: now,
      ...overrides,
    });
  }

  const candidate: MemoryCandidate = {
    content: 'candidate content',
    summary: 'candidate summary',
    memory_type: 'context',
    scope: 'project',
    confidence: 0.8,
    priority: 5,
    tags: [],
  };

  it('appends to an active merge target', () => {
    const db = openDatabase(':memory:');
    insertMemory(db, makeMemory({ id: 'active-target' }));

    const result = applyDedupMerges(
      db,
      [{ candidate, existingMemoryId: 'active-target' }],
      () => null,
      'sess',
      gitContext
    );

    expect(result.merged).toBe(1);
    expect(result.fallbackInserted).toHaveLength(0);
    expect(getMemory(db, 'active-target')!.content).toContain('candidate content');
    db.close();
  });

  it('keeps the target embedded: a merge leaves its summary, and so its vector, unchanged', () => {
    const db = openDatabase(':memory:');
    const vector = new Float32Array([0.6, 0.8, 0, 0]);
    insertMemory(db, makeMemory({ id: 'embedded-target', local_embedding: vector }));

    applyDedupMerges(db, [{ candidate, existingMemoryId: 'embedded-target' }], () => null, 'sess', gitContext);

    const merged = getMemory(db, 'embedded-target')!;
    expect(merged.content).toBe(`target content\n---\n${candidate.content}`);
    expect(merged.summary).toBe('target summary');
    expect(merged.local_embedding).toEqual(vector);
    db.close();
  });

  it('is idempotent when a checkpoint retry replays an already merged candidate', () => {
    const db = openDatabase(':memory:');
    insertMemory(db, makeMemory({
      id: 'replayed-target',
      content: `target content\n---\n${candidate.content}`,
    }));

    const result = applyDedupMerges(
      db,
      [{ candidate, existingMemoryId: 'replayed-target' }],
      () => null,
      'sess',
      gitContext
    );

    expect(result).toMatchObject({ merged: 1, writeFailures: 0 });
    expect(getMemory(db, 'replayed-target')!.content).toBe(
      `target content\n---\n${candidate.content}`
    );
    db.close();
  });

  it('reports a merge write failure so the caller can withhold the checkpoint', async () => {
    const db = openDatabase(':memory:');
    insertMemory(db, makeMemory({ id: 'busy-target' }));
    const dbModule = await import('../infra/db.js');
    const updateSpy = vi.spyOn(dbModule, 'updateMemory')
      .mockImplementationOnce(() => { throw new Error('SQLITE_BUSY: database is locked'); });

    try {
      const result = applyDedupMerges(
        db,
        [{ candidate, existingMemoryId: 'busy-target' }],
        () => null,
        'sess',
        gitContext
      );

      expect(result).toMatchObject({ merged: 0, writeFailures: 1 });
      expect(result.fallbackInserted).toHaveLength(0);
    } finally {
      updateSpy.mockRestore();
      db.close();
    }
  });

  it('inserts the candidate as a NEW memory when the target was archived concurrently', () => {
    const db = openDatabase(':memory:');
    insertMemory(db, makeMemory({ id: 'dead-target', status: 'archived' }));

    const result = applyDedupMerges(
      db,
      [{ candidate, existingMemoryId: 'dead-target' }],
      () => null,
      'sess',
      gitContext
    );

    expect(result.merged).toBe(0);
    expect(result.fallbackInserted).toHaveLength(1);
    // Target untouched, candidate landed as its own active memory
    expect(getMemory(db, 'dead-target')!.content).toBe('target content');
    const active = getActiveMemories(db);
    expect(active).toHaveLength(1);
    expect(active[0].content).toBe('candidate content');
    db.close();
  });

  it('inserts the candidate as a NEW memory when the target is missing entirely', () => {
    const db = openDatabase(':memory:');

    const result = applyDedupMerges(
      db,
      [{ candidate, existingMemoryId: 'no-such-id' }],
      () => null,
      'sess',
      gitContext
    );

    expect(result.merged).toBe(0);
    expect(result.fallbackInserted).toHaveLength(1);
    expect(getActiveMemories(db)).toHaveLength(1);
    db.close();
  });
});

// ============================================================================
// executeExtract — checkpoint semantics, chunk loop, concurrency lock
// ============================================================================

describe('executeExtract (mocked LLM)', () => {
  const tempDirs: string[] = [];

  function makeTestProject(transcript: string): { cwd: string; transcriptPath: string } {
    const cwd = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'cortex-extract-test-'));
    tempDirs.push(cwd);
    const transcriptPath = nodePath.join(cwd, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, transcript);
    return { cwd, transcriptPath };
  }

  function memoriesResponse(...contents: string[]): string {
    return JSON.stringify({
      memories: contents.map((content) => ({
        content,
        summary: content,
        memory_type: 'decision',
        scope: 'project',
        confidence: 0.9,
        priority: 5,
        tags: [],
      })),
      entities: [],
    });
  }

  beforeEach(() => {
    mockExtractMemories.mockReset();
  });

  afterAll(() => {
    for (const dir of tempDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });

  it('skips gracefully when another extraction holds the lock', async () => {
    const { cwd, transcriptPath } = makeTestProject('{"role":"user","content":"hello"}\n');
    const lockDir = nodePath.join(cwd, '.memory', 'locks');
    fs.mkdirSync(lockDir, { recursive: true });
    // Live PID → lock is held
    fs.writeFileSync(nodePath.join(lockDir, 'extract.lock'), String(process.pid));

    const db = openDatabase(':memory:');
    const result = await executeExtract(
      { session_id: 's-lock', transcript_path: transcriptPath, cwd }, db
    );

    expect(result).toMatchObject({
      kind: 'deferred',
      reason: expect.stringContaining('another extraction is running'),
    });
    expect(mockExtractMemories).not.toHaveBeenCalled();
    db.close();
  });

  it('succeeds with nothing extracted when the session never wrote a transcript', async () => {
    // A session that ends before its first line leaves no file behind. That
    // is an empty input: an ERROR and a failed result made the hook skip its
    // follow-up work for a session that had nothing to give.
    const { cwd } = makeTestProject('');
    const db = openDatabase(':memory:');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      const result = await executeExtract(
        { session_id: 's-no-transcript', transcript_path: nodePath.join(cwd, 'never-written.jsonl'), cwd }, db
      );

      expect(result).toEqual({ kind: 'succeeded', extracted_count: 0, edge_count: 0, cursor_position: 0 });
      expect(mockExtractMemories).not.toHaveBeenCalled();
      expect(getExtractionCheckpoint(db, 's-no-transcript')).toBeNull();
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('nothing to extract'));
      expect(stderr).not.toHaveBeenCalledWith(expect.stringContaining('ERROR'));
    } finally {
      stderr.mockRestore();
      db.close();
    }
  });

  it('still fails, terminally, on a transcript that exists but cannot be read', async () => {
    // Only absence is an empty input. A path that cannot be read is a real
    // fault, and asking again right away would meet the same fault.
    const { cwd } = makeTestProject('');
    const unreadable = nodePath.join(cwd, 'a-directory.jsonl');
    fs.mkdirSync(unreadable);
    const db = openDatabase(':memory:');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      const result = await executeExtract(
        { session_id: 's-unreadable', transcript_path: unreadable, cwd }, db
      );

      expect(result).toMatchObject({
        kind: 'failed',
        retryable: false,
        error: expect.stringContaining('Failed to read transcript'),
      });
      expect(mockExtractMemories).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      db.close();
    }
  });

  it('does NOT advance the checkpoint on LLM parse failure', async () => {
    const transcript = '{"role":"user","content":"we decided to use sqlite"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');

    mockExtractMemories.mockResolvedValue('this is definitely { not valid json');

    const result = await executeExtract(
      { session_id: 's-parse', transcript_path: transcriptPath, cwd }, db
    );

    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') expect(result.error).toContain('parse');
    expect(result.cursor_position).toBe(0);
    // Transcript must NOT be consumed — no checkpoint saved
    expect(getExtractionCheckpoint(db, 's-parse')).toBeNull();

    // Retry with a genuinely-empty response now succeeds from cursor 0
    mockExtractMemories.mockResolvedValue('{"memories": [], "entities": []}');
    const retry = await executeExtract(
      { session_id: 's-parse', transcript_path: transcriptPath, cwd }, db
    );
    expect(retry.kind).toBe('succeeded');
    expect(retry.cursor_position).toBe(transcript.length);
    expect(getExtractionCheckpoint(db, 's-parse')!.cursor_position).toBe(transcript.length);
    db.close();
  });

  it('does not advance the checkpoint for a non-array entities envelope', async () => {
    const transcript = '{"role":"user","content":"remember Cortex uses SQLite"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');
    mockExtractMemories.mockResolvedValue(JSON.stringify({
      memories: [],
      entities: { entity_name: 'Cortex', entity_type: 'project', predicate: 'uses', object: 'SQLite' },
    }));

    const result = await executeExtract(
      { session_id: 's-malformed-entities', transcript_path: transcriptPath, cwd }, db
    );

    expect(result).toMatchObject({
      kind: 'failed',
      cursor_position: 0,
      error: expect.stringContaining('entities to be an array'),
    });
    expect(getExtractionCheckpoint(db, 's-malformed-entities')).toBeNull();
    expect(getActiveMemories(db)).toHaveLength(0);
    db.close();
  });

  it('does not persist survivors or advance the checkpoint for mixed-validity output', async () => {
    const transcript = '{"role":"user","content":"one valid and one malformed memory"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');
    mockExtractMemories.mockResolvedValue(JSON.stringify({
      memories: [
        {
          content: 'valid storage decision',
          summary: 'valid storage decision',
          memory_type: 'decision',
          scope: 'project',
          confidence: 0.9,
          priority: 5,
          tags: [],
        },
        { content: 'missing required fields' },
      ],
      entities: [],
    }));

    const result = await executeExtract(
      { session_id: 's-mixed-parse', transcript_path: transcriptPath, cwd }, db
    );

    expect(result).toMatchObject({ kind: 'failed', cursor_position: 0 });
    expect(getExtractionCheckpoint(db, 's-mixed-parse')).toBeNull();
    expect(getActiveMemories(db)).toHaveLength(0);
    db.close();
  });

  it('advances the checkpoint on a genuinely-empty extraction', async () => {
    const transcript = '{"role":"user","content":"nothing memorable"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');

    mockExtractMemories.mockResolvedValue('{"memories": [], "entities": []}');

    const result = await executeExtract(
      { session_id: 's-empty', transcript_path: transcriptPath, cwd }, db
    );

    expect(result.kind).toBe('succeeded');
    expect(result.extracted_count).toBe(0);
    expect(result.cursor_position).toBe(transcript.length);
    const checkpoint = getExtractionCheckpoint(db, 's-empty');
    expect(checkpoint!.cursor_position).toBe(transcript.length);
    expect(checkpoint!.transcript_length).toBe(transcript.length);
    db.close();
  });

  it('checkpoints a blank chunk and continues to later extractable content', async () => {
    const laterLine = '{"role":"user","content":"remember the durable sqlite decision"}\n';
    const transcript = `${' '.repeat(100_000)}${laterLine}`;
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');
    mockExtractMemories.mockResolvedValue(memoriesResponse('durable sqlite decision'));

    const result = await executeExtract(
      { session_id: 's-blank-window', transcript_path: transcriptPath, cwd }, db
    );

    expect(result).toMatchObject({
      kind: 'succeeded',
      extracted_count: 1,
      cursor_position: transcript.length,
    });
    expect(mockExtractMemories).toHaveBeenCalledTimes(1);
    expect(mockExtractMemories.mock.calls[0][0]).toContain('durable sqlite decision');
    expect(getExtractionCheckpoint(db, 's-blank-window')?.cursor_position).toBe(transcript.length);
    db.close();
  });

  it('uses complete candidate metadata for deterministic extraction IDs', async () => {
    const transcript = '{"role":"user","content":"two interpretations of shared evidence"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const response = JSON.stringify({
      memories: [
        {
          content: 'shared evidence',
          summary: 'alpha bravo charlie delta echo foxtrot golf hotel',
          memory_type: 'decision',
          scope: 'project',
          confidence: 0.9,
          priority: 8,
          tags: ['alpha'],
        },
        {
          content: 'shared evidence',
          summary: 'india juliet kilo lima mike november oscar papa',
          memory_type: 'gotcha',
          scope: 'project',
          confidence: 0.7,
          priority: 6,
          tags: ['beta'],
        },
      ],
      entities: [],
    });
    mockExtractMemories.mockResolvedValue(response);
    const firstDb = openDatabase(':memory:');
    const secondDb = openDatabase(':memory:');

    const first = await executeExtract(
      { session_id: 's-candidate-identity', transcript_path: transcriptPath, cwd }, firstDb
    );
    const second = await executeExtract(
      { session_id: 's-candidate-identity', transcript_path: transcriptPath, cwd }, secondDb
    );
    const firstIds = getActiveMemories(firstDb).map((memory) => memory.id).sort();
    const secondIds = getActiveMemories(secondDb).map((memory) => memory.id).sort();

    expect(first).toMatchObject({ kind: 'succeeded', extracted_count: 2 });
    expect(second).toMatchObject({ kind: 'succeeded', extracted_count: 2 });
    expect(firstIds).toHaveLength(2);
    expect(new Set(firstIds).size).toBe(2);
    expect(secondIds).toEqual(firstIds);
    expect(getExtractionCheckpoint(firstDb, 's-candidate-identity')?.cursor_position).toBe(transcript.length);
    firstDb.close();
    secondDb.close();
  });

  it('injects only the 20 most recent nameable entities into the Known Entities block', async () => {
    const transcript = '{"role":"user","content":"entities prompt"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');
    const source = createMemory({
      id: 'entity-source',
      content: 'Cortex tracks tools and configuration',
      summary: 'Cortex tracks entities',
      memory_type: 'context',
      scope: 'project',
      confidence: 0.9,
      priority: 5,
      source_type: 'extraction',
      source_session: 'seed',
      source_context: '{}',
    });
    insertMemory(db, source);
    const addEntity = (name: string, entityType: EntityType, createdAt: string) => {
      const entityId = upsertEntity(db, name, entityType);
      insertFact(db, createFact({
        id: `fact-${name}`,
        entity_id: entityId,
        predicate: 'used_with',
        object: 'Cortex',
        source_memory_id: source.id,
        confidence: 0.8,
        valid_from: createdAt,
        created_at: createdAt,
      }));
    };
    for (let i = 0; i < 25; i++) {
      addEntity(
        `Named${String(i).padStart(2, '0')}`,
        'tool',
        `2026-11-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`,
      );
    }
    addEntity('--gpus', 'tool', '2026-12-30T00:00:00.000Z');
    addEntity('src/cli.ts', 'tool', '2026-12-29T00:00:00.000Z');
    mockExtractMemories.mockResolvedValue('{"memories": [], "entities": []}');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      const result = await executeExtract(
        { session_id: 's-known-entities', transcript_path: transcriptPath, cwd }, db
      );
      expect(result.kind).toBe('succeeded');
      const prompt = String(mockExtractMemories.mock.calls[0][0]);
      expect(prompt).toContain('Known Entities (already tracked):');
      const entityLines = prompt.split('\n').filter((line) => line.startsWith('- Named'));
      expect(entityLines).toHaveLength(20);
      expect(entityLines.some((line) => line.startsWith('- Named24 ('))).toBe(true);
      expect(entityLines.some((line) => line.startsWith('- Named05 ('))).toBe(true);
      expect(prompt).not.toContain('Named04');
      expect(prompt).not.toContain('--gpus');
      expect(prompt).not.toContain('src/cli.ts');
    } finally {
      stderr.mockRestore();
      db.close();
    }
  });

  it('falls back to Jaccard dedup, and still extracts, when the calibrated model fails to load', async () => {
    // The active model (potion) is calibrated for dedup, so extraction asks
    // for the model. A load failure is surfaced and the run carries on with
    // Jaccard-only dedup instead of failing the chunk.
    const transcript = '{"role":"user","content":"a durable decision"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');
    mockExtractMemories.mockResolvedValue(memoriesResponse('durable decision about storage'));
    mockEnsureModelLoaded.mockRejectedValue(new Error('ONNX initialization failed'));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      const result = await executeExtract(
        { session_id: 's-model-fallback', transcript_path: transcriptPath, cwd }, db
      );
      expect(result).toMatchObject({ kind: 'succeeded', extracted_count: 1 });
      expect(mockEnsureModelLoaded).toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('ONNX initialization failed'),
      );
      expect(getActiveMemories(db)[0].local_embedding).toBeNull();
    } finally {
      stderr.mockRestore();
      db.close();
    }
  });

  it('embeds candidates with the calibrated model, skips a paraphrase by cosine and stores the vector', async () => {
    // Different words, identical vectors: Jaccard alone would keep both, the
    // calibrated cosine (1.0 >= potion's 0.92) recognises the restatement.
    const transcript = '{"role":"user","content":"two decisions"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');
    const vector = new Float32Array(512).fill(0.1);
    insertMemory(db, createMemory({
      id: 'stored-decision',
      content: 'Always run migrations before deploying',
      summary: 'Always run migrations before deploying',
      memory_type: 'decision',
      scope: 'project',
      confidence: 0.9,
      priority: 5,
      source_type: 'extraction',
      source_session: 'older',
      source_context: '{}',
      local_embedding: vector,
    }));
    mockExtractMemories.mockResolvedValue(memoriesResponse(
      'Execute schema migrations first whenever shipping a release',
      'Frontend state lives in one store',
    ));
    mockEnsureModelLoaded.mockResolvedValue(true);
    mockEmbedLocal.mockImplementation(async (text: string) =>
      text.includes('migrations') ? vector : new Float32Array(512).map((_, i) => (i % 2 === 0 ? 1 : -1))
    );

    try {
      const result = await executeExtract(
        { session_id: 's-cosine-dedup', transcript_path: transcriptPath, cwd }, db
      );
      expect(result).toMatchObject({ kind: 'succeeded', extracted_count: 1, dedup_skipped: 1 });
      const inserted = getActiveMemories(db).find((m) => m.id !== 'stored-decision');
      expect(inserted?.summary).toBe('Frontend state lives in one store');
      expect(inserted?.local_embedding?.length).toBe(512);
      // No global database, so no other database to compare with: one embed per candidate.
      expect(mockEmbedLocal).toHaveBeenCalledTimes(2);
      expect(mockEmbedLocal.mock.calls.some(([text]) => String(text).includes('[project:global]'))).toBe(false);
    } finally {
      db.close();
    }
  });

  describe('a fact the other database already holds is not stored again (skip-only)', () => {
    /** Deterministic fake embedder: identical text, identical vector; any other text, an unrelated one. */
    const hashEmbed = async (text: string): Promise<Float32Array> => {
      const digest = createHash('sha256').update(text).digest();
      return Float32Array.from({ length: 512 }, (_, i) => digest[i % 32] - 127.5);
    };
    const stored = (id: string, summary: string, scope: 'project' | 'global', embeddingText: string) =>
      hashEmbed(embeddingText).then((vector) => createMemory({
        id, content: `${summary} (stored wording)`, summary, memory_type: 'decision', scope,
        confidence: 0.9, priority: 5, source_type: 'extraction', source_session: 'older', source_context: '{}',
        local_embedding: vector,
      }));
    const response = (summary: string, scope: 'project' | 'global') => JSON.stringify({
      memories: [{ content: `${summary} (new wording)`, summary, memory_type: 'decision', scope, confidence: 0.9, priority: 5, tags: [] }],
      entities: [],
    });

    beforeEach(() => {
      mockEnsureModelLoaded.mockResolvedValue(true);
      mockEmbedLocal.mockImplementation(hashEmbed);
    });

    it('a project-scoped candidate the global database holds is skipped, not inserted into the project database', async () => {
      const summary = 'Prefer small pull requests over large ones';
      const { cwd, transcriptPath } = makeTestProject('{"role":"user","content":"small PRs"}\n');
      const projectDb = openDatabase(':memory:');
      const globalDb = openDatabase(':memory:');
      insertMemory(globalDb, await stored('global-fact', summary, 'global', `[decision] [project:global] ${summary}`));
      mockExtractMemories.mockResolvedValue(response(summary, 'project'));

      try {
        const result = await executeExtract({ session_id: 's-held-global', transcript_path: transcriptPath, cwd }, projectDb, globalDb);
        expect(result).toMatchObject({ kind: 'succeeded', extracted_count: 0, dedup_skipped: 1 });
        expect(getActiveMemories(projectDb)).toEqual([]);
        expect(getActiveMemories(globalDb).map((m) => m.id)).toEqual(['global-fact']);
      } finally {
        projectDb.close();
        globalDb.close();
      }
    });

    it('one fact a batch files under both scopes is stored once, in the project database', async () => {
      const summary = 'Run the linter before every commit';
      const { cwd, transcriptPath } = makeTestProject('{"role":"user","content":"lint"}\n');
      const projectDb = openDatabase(':memory:');
      const globalDb = openDatabase(':memory:');
      mockExtractMemories.mockResolvedValue(JSON.stringify({
        memories: (['project', 'global'] as const).map((scope) => ({
          content: `${summary} (${scope} wording)`, summary, memory_type: 'decision', scope, confidence: 0.9, priority: 5, tags: [],
        })),
        entities: [],
      }));

      try {
        const result = await executeExtract({ session_id: 's-both-scopes', transcript_path: transcriptPath, cwd }, projectDb, globalDb);
        expect(result).toMatchObject({ kind: 'succeeded', extracted_count: 1, dedup_skipped: 1 });
        expect(getActiveMemories(projectDb).map((m) => m.summary)).toEqual([summary]);
        expect(getActiveMemories(globalDb)).toEqual([]);
      } finally {
        projectDb.close();
        globalDb.close();
      }
    });

    it('a global-scoped candidate the project database holds is skipped, not inserted into the global database', async () => {
      const summary = 'The deploy script lives in scripts/deploy.sh';
      const { cwd, transcriptPath } = makeTestProject('{"role":"user","content":"deploy"}\n');
      const projectName = locateProject(cwd, { kind: 'not-a-repository' }, new Set()).name;
      const projectDb = openDatabase(':memory:');
      const globalDb = openDatabase(':memory:');
      insertMemory(projectDb, await stored('project-fact', summary, 'project', `[decision] [project:${projectName}] ${summary}`));
      mockExtractMemories.mockResolvedValue(response(summary, 'global'));

      try {
        const result = await executeExtract({ session_id: 's-held-project', transcript_path: transcriptPath, cwd }, projectDb, globalDb);
        expect(result).toMatchObject({ kind: 'succeeded', extracted_count: 0, dedup_skipped: 1 });
        expect(getActiveMemories(globalDb)).toEqual([]);
        expect(getActiveMemories(projectDb).map((m) => m.id)).toEqual(['project-fact']);
      } finally {
        projectDb.close();
        globalDb.close();
      }
    });

    it('a failed other-database embed costs only the cross-database cosine: the own vector still dedups and is stored', async () => {
      // Both candidates are project-scoped, so their other-database text is the
      // `[project:global]` one, and only that embed fails.
      const paraphrase = 'Execute schema migrations first whenever shipping a release';
      const fresh = 'Frontend state lives in one store';
      const { cwd, transcriptPath } = makeTestProject('{"role":"user","content":"two facts"}\n');
      const projectName = locateProject(cwd, { kind: 'not-a-repository' }, new Set()).name;
      const projectDb = openDatabase(':memory:');
      const globalDb = openDatabase(':memory:');
      // Different words, same vector as the paraphrase's own text: only the own
      // vector can see that the project database holds it.
      insertMemory(projectDb, await stored(
        'project-fact', 'Always run migrations before deploying', 'project', `[decision] [project:${projectName}] ${paraphrase}`
      ));
      // Different words, same vector as `fresh` embedded under the global
      // prefix: held there only on cosine, which the failed embed cannot give.
      insertMemory(globalDb, await stored(
        'global-fact', 'Client data is cached per tab', 'global', `[decision] [project:global] ${fresh}`
      ));
      mockEmbedLocal.mockImplementation(async (text: string) =>
        text.includes('[project:global]') ? Promise.reject(new Error('embed failed')) : hashEmbed(text)
      );
      mockExtractMemories.mockResolvedValue(JSON.stringify({
        memories: [paraphrase, fresh].map((summary) => ({
          content: summary, summary, memory_type: 'decision', scope: 'project', confidence: 0.9, priority: 5, tags: [],
        })),
        entities: [],
      }));

      try {
        const result = await executeExtract({ session_id: 's-other-embed-fails', transcript_path: transcriptPath, cwd }, projectDb, globalDb);
        expect(result).toMatchObject({ kind: 'succeeded', extracted_count: 1, dedup_skipped: 1 });
        const inserted = getActiveMemories(projectDb).filter((m) => m.id !== 'project-fact');
        expect(inserted.map((m) => m.summary)).toEqual([fresh]);
        expect(inserted[0].local_embedding).toEqual(await hashEmbed(`[decision] [project:${projectName}] ${fresh}`));
        expect(getActiveMemories(globalDb).map((m) => m.id)).toEqual(['global-fact']);
      } finally {
        projectDb.close();
        globalDb.close();
      }
    });
  });

  it('resets the cursor when the transcript shrank below the stored cursor', async () => {
    const transcript = '{"role":"user","content":"rewritten short transcript"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');

    // Stale checkpoint from before the transcript was rewritten shorter. It
    // carries the current projection version, so the shrink check is the only
    // thing that can reset it.
    saveExtractionCheckpoint(db, {
      session_id: 's-shrink',
      cursor_position: 5000,
      extracted_at: new Date().toISOString(),
      transcript_length: 5000,
      projection_version: PROJECTION_VERSION,
    });

    mockExtractMemories.mockResolvedValue(memoriesResponse('alpha decision about sqlite storage'));

    const result = await executeExtract(
      { session_id: 's-shrink', transcript_path: transcriptPath, cwd }, db
    );

    expect(result.kind).toBe('succeeded');
    // Extraction re-ran from 0 over the full (new) content
    expect(mockExtractMemories).toHaveBeenCalledTimes(1);
    expect(mockExtractMemories.mock.calls[0][0]).toContain('rewritten short transcript');
    expect(result.extracted_count).toBe(1);
    expect(result.cursor_position).toBe(transcript.length);
    expect(getExtractionCheckpoint(db, 's-shrink')!.cursor_position).toBe(transcript.length);
    db.close();
  });

  it('resets the cursor when the stored transcript length exceeds the current length', async () => {
    const transcript = '{"role":"user","content":"compacted transcript"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');

    // Cursor is still within bounds, but the stored length reveals a rewrite
    saveExtractionCheckpoint(db, {
      session_id: 's-shrink2',
      cursor_position: 10,
      extracted_at: new Date().toISOString(),
      transcript_length: 9999,
      projection_version: PROJECTION_VERSION,
    });

    mockExtractMemories.mockResolvedValue('{"memories": [], "entities": []}');

    const result = await executeExtract(
      { session_id: 's-shrink2', transcript_path: transcriptPath, cwd }, db
    );

    expect(result.kind).toBe('succeeded');
    // Re-extracted from 0: prompt contains the very start of the transcript
    expect(mockExtractMemories.mock.calls[0][0]).toContain('compacted transcript');
    expect(getExtractionCheckpoint(db, 's-shrink2')!.cursor_position).toBe(transcript.length);
    db.close();
  });

  it('restarts from 0 on a legacy checkpoint, which has no projection version', async () => {
    // Only the code from before projection existed wrote these rows (no writer
    // can now: saveExtractionCheckpoint requires a version), so the row is
    // planted directly. Its cursor is a character offset into the raw file and
    // must not be resumed from, even though it lies within the transcript.
    const transcript = '{"role":"user","content":"legacy cursor transcript"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');
    db.run(
      `INSERT INTO extraction_checkpoints (id, session_id, cursor_position, extracted_at, transcript_length, projection_version)
       VALUES ('legacy', 's-legacy', 10, ?, NULL, NULL)`,
      [new Date().toISOString()],
    );
    mockExtractMemories.mockResolvedValue('{"memories": [], "entities": []}');

    const result = await executeExtract(
      { session_id: 's-legacy', transcript_path: transcriptPath, cwd }, db
    );

    expect(result.kind).toBe('succeeded');
    expect(mockExtractMemories.mock.calls[0][0]).toContain('legacy cursor transcript');
    expect(getExtractionCheckpoint(db, 's-legacy')).toMatchObject({
      cursor_position: transcript.length,
      projection_version: PROJECTION_VERSION,
    });
    db.close();
  });

  it('defers after five chunks and drains a transcript larger than 500KB on retry', async () => {
    const line = JSON.stringify({ role: 'user', content: 'z'.repeat(90) }) + '\n';
    const transcript = line.repeat(Math.ceil(550_000 / line.length));
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');
    mockExtractMemories.mockResolvedValue('{"memories": [], "entities": []}');

    const first = await executeExtract(
      { session_id: 's-budget', transcript_path: transcriptPath, cwd }, db
    );

    expect(first).toMatchObject({ kind: 'deferred' });
    expect(first.cursor_position).toBeGreaterThan(0);
    expect(first.cursor_position).toBeLessThan(transcript.length);
    expect(mockExtractMemories).toHaveBeenCalledTimes(5);

    const retry = await executeExtract(
      { session_id: 's-budget', transcript_path: transcriptPath, cwd }, db
    );

    expect(retry.kind).toBe('succeeded');
    expect(retry.cursor_position).toBe(transcript.length);
    expect(getExtractionCheckpoint(db, 's-budget')!.cursor_position).toBe(transcript.length);
    expect(mockExtractMemories.mock.calls.length).toBeGreaterThan(5);
    db.close();
  });

  it('drains a 250KB transcript fully in one run via the chunk loop', async () => {
    // ~250KB of JSONL — 3 chunks at the 100KB cap
    const line = JSON.stringify({ role: 'user', content: 'x'.repeat(90) }) + '\n';
    const transcript = line.repeat(Math.ceil(250_000 / line.length));
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');

    mockExtractMemories
      .mockResolvedValueOnce(memoriesResponse('alpha bravo first unique insight'))
      .mockResolvedValueOnce(memoriesResponse('charlie delta second distinct learning'))
      .mockResolvedValueOnce(memoriesResponse('echo foxtrot third separate observation'));

    const result = await executeExtract(
      { session_id: 's-chunks', transcript_path: transcriptPath, cwd }, db
    );

    expect(result.kind).toBe('succeeded');
    expect(mockExtractMemories).toHaveBeenCalledTimes(3);
    expect(result.cursor_position).toBe(transcript.length);
    expect(result.extracted_count).toBe(3);
    expect(getExtractionCheckpoint(db, 's-chunks')!.cursor_position).toBe(transcript.length);
    expect(getActiveMemories(db)).toHaveLength(3);
    db.close();
  });

  it('does not checkpoint a chunk when an individual memory insert fails', async () => {
    const transcript = '{"role":"user","content":"two durable decisions"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');
    mockExtractMemories.mockResolvedValue(
      memoriesResponse('alpha storage decision', 'bravo transport decision')
    );
    const dbModule = await import('../infra/db.js');
    const realInsert = dbModule.insertMemory;
    const insertSpy = vi.spyOn(dbModule, 'insertMemory')
      .mockImplementationOnce(() => { throw new Error('SQLITE_BUSY: database is locked'); })
      .mockImplementation((database, memory) => realInsert(database, memory));

    try {
      const result = await executeExtract(
        { session_id: 's-write-failure', transcript_path: transcriptPath, cwd }, db
      );

      expect(result.kind).toBe('failed');
      if (result.kind === 'failed') expect(result.error).toContain('memory candidate write');
      expect(result.extracted_count).toBe(1);
      expect(result.cursor_position).toBe(0);
      expect(getExtractionCheckpoint(db, 's-write-failure')).toBeNull();
      expect(getActiveMemories(db)).toHaveLength(1);
    } finally {
      insertSpy.mockRestore();
      db.close();
    }
  });

  it('does not checkpoint when a global-scoped memory write fails', async () => {
    const transcript = '{"role":"user","content":"a durable global decision"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const projectDb = openDatabase(':memory:');
    const globalDb = openDatabase(':memory:');
    mockExtractMemories.mockResolvedValue(JSON.stringify({
      memories: [{
        content: 'global transport decision',
        summary: 'global transport decision',
        memory_type: 'decision',
        scope: 'global',
        confidence: 0.9,
        priority: 5,
        tags: [],
      }],
      entities: [],
    }));
    const dbModule = await import('../infra/db.js');
    const realInsert = dbModule.insertMemory;
    const insertSpy = vi.spyOn(dbModule, 'insertMemory').mockImplementation((database, memory) => {
      if (database === globalDb) throw new Error('SQLITE_BUSY: global database is locked');
      return realInsert(database, memory);
    });

    try {
      const result = await executeExtract(
        { session_id: 's-global-write-failure', transcript_path: transcriptPath, cwd },
        projectDb,
        globalDb,
      );

      expect(result).toMatchObject({ kind: 'failed', cursor_position: 0 });
      if (result.kind === 'failed') expect(result.error).toContain('memory candidate write');
      expect(getExtractionCheckpoint(projectDb, 's-global-write-failure')).toBeNull();
      expect(getActiveMemories(globalDb)).toHaveLength(0);
    } finally {
      insertSpy.mockRestore();
      projectDb.close();
      globalDb.close();
    }
  });

  it('does not checkpoint a chunk when edge persistence fails', async () => {
    const transcript = '{"role":"user","content":"SQLite backs durable project storage"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');
    const now = new Date().toISOString();
    insertMemory(db, createMemory({
      id: 'existing-edge-target',
      content: 'SQLite provides durable project storage',
      summary: 'durable SQLite storage',
      memory_type: 'decision',
      scope: 'project',
      confidence: 0.9,
      priority: 5,
      source_type: 'manual',
      source_session: 'seed',
      source_context: '{}',
      created_at: now,
      updated_at: now,
      last_accessed_at: now,
    }));
    mockExtractMemories.mockResolvedValue(memoriesResponse(
      'SQLite migration keeps durable project database storage',
    ));
    const dbModule = await import('../infra/db.js');
    const insertEdgeSpy = vi.spyOn(dbModule, 'insertEdge')
      .mockImplementationOnce(() => { throw new Error('SQLITE_BUSY: database is locked'); });

    try {
      const result = await executeExtract(
        { session_id: 's-edge-failure', transcript_path: transcriptPath, cwd }, db
      );

      expect(result).toMatchObject({ kind: 'failed', retryable: true });
      if (result.kind === 'failed') expect(result.error).toContain('Edge persistence failed');
      expect(getExtractionCheckpoint(db, 's-edge-failure')).toBeNull();

      insertEdgeSpy.mockRestore();
      const retry = await executeExtract(
        { session_id: 's-edge-failure', transcript_path: transcriptPath, cwd }, db
      );
      expect(retry.kind).toBe('succeeded');
      expect(getExtractionCheckpoint(db, 's-edge-failure')?.cursor_position).toBe(transcript.length);
      expect(db.query('SELECT relation_type FROM edges').all()).toEqual([
        { relation_type: 'relates_to' },
      ]);
    } finally {
      insertEdgeSpy.mockRestore();
      db.close();
    }
  });

  it('does not replay relationships for an ordinary exact duplicate', async () => {
    const transcript = '{"role":"user","content":"repeat an existing storage decision"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');
    const now = new Date().toISOString();
    const duplicate = createMemory({
      id: 'existing-duplicate',
      content: 'SQLite migration keeps durable project database storage',
      summary: 'durable SQLite project storage',
      memory_type: 'decision',
      scope: 'project',
      confidence: 0.9,
      priority: 5,
      source_type: 'manual',
      source_session: 'earlier-session',
      source_context: '{}',
      created_at: now,
      updated_at: now,
      last_accessed_at: now,
    });
    const related = createMemory({
      id: 'typed-edge-target',
      content: 'SQLite provides durable project database storage',
      summary: 'durable SQLite database storage',
      memory_type: 'architecture',
      scope: 'project',
      confidence: 0.9,
      priority: 5,
      source_type: 'manual',
      source_session: 'earlier-session',
      source_context: '{}',
      created_at: now,
      updated_at: now,
      last_accessed_at: now,
    });
    insertMemory(db, duplicate);
    insertMemory(db, related);
    db.run(`
      INSERT INTO edges (
        id, source_id, target_id, relation_type, strength,
        bidirectional, status, created_at, classified_at, classify_hash
      ) VALUES ('typed-edge', 'existing-duplicate', 'typed-edge-target', 'refines', 0.9, 1, 'active', ?, NULL, NULL)
    `, [now]);
    mockExtractMemories.mockResolvedValue(memoriesResponse(duplicate.content));

    const result = await executeExtract(
      { session_id: 's-ordinary-duplicate', transcript_path: transcriptPath, cwd }, db
    );

    expect(result.kind).toBe('succeeded');
    expect(getActiveMemories(db)).toHaveLength(2);
    expect(db.query('SELECT relation_type FROM edges ORDER BY relation_type').all()).toEqual([
      { relation_type: 'refines' },
    ]);
    db.close();
  });

  it('does not checkpoint a chunk when entity persistence fails', async () => {
    const transcript = '{"role":"user","content":"NixOS configures this workstation"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');
    mockExtractMemories.mockResolvedValue(JSON.stringify({
      memories: [],
      entities: [{
        entity_name: 'NixOS',
        entity_type: 'tool',
        predicate: 'configures',
        object: 'this workstation',
      }],
    }));
    const dbModule = await import('../infra/db.js');
    const entitySpy = vi.spyOn(dbModule, 'upsertEntity')
      .mockImplementationOnce(() => { throw new Error('SQLITE_IOERR: write failed'); });

    try {
      const result = await executeExtract(
        { session_id: 's-entity-failure', transcript_path: transcriptPath, cwd }, db
      );

      expect(result).toMatchObject({ kind: 'failed', retryable: true });
      if (result.kind === 'failed') expect(result.error).toContain('Entity processing failed');
      expect(getExtractionCheckpoint(db, 's-entity-failure')).toBeNull();
      const [provenanceBeforeRetry] = getActiveMemories(db).filter(
        (memory) => memory.tags.includes('extraction-provenance')
      );
      expect(provenanceBeforeRetry).toBeDefined();

      entitySpy.mockRestore();
      const retry = await executeExtract(
        { session_id: 's-entity-failure', transcript_path: transcriptPath, cwd }, db
      );
      expect(retry.kind).toBe('succeeded');
      const [entity] = getAllEntities(db);
      const [fact] = getCurrentFacts(db, entity.id);
      expect(fact.source_memory_id).toBe(provenanceBeforeRetry.id);
      expect(getActiveMemories(db).filter(
        (memory) => memory.tags.includes('extraction-provenance')
      )).toHaveLength(1);
      expect(getExtractionCheckpoint(db, 's-entity-failure')?.cursor_position).toBe(transcript.length);
    } finally {
      entitySpy.mockRestore();
      db.close();
    }
  });

  it('rolls back fact supersession when replacement insertion fails', async () => {
    const transcript = '{"role":"user","content":"Cortex now uses PostgreSQL"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');
    const now = new Date().toISOString();
    const source = createMemory({
      id: 'old-fact-source',
      content: 'Cortex uses SQLite',
      summary: 'Cortex storage',
      memory_type: 'architecture',
      scope: 'project',
      confidence: 0.9,
      priority: 8,
      source_type: 'manual',
      source_session: 'seed',
      source_context: '{}',
      created_at: now,
      updated_at: now,
      last_accessed_at: now,
    });
    insertMemory(db, source);
    const dbModule = await import('../infra/db.js');
    const entityId = dbModule.upsertEntity(db, 'Cortex', 'project');
    dbModule.insertFact(db, {
      id: 'old-storage-fact',
      entity_id: entityId,
      predicate: 'uses',
      object: 'SQLite',
      source_memory_id: source.id,
      confidence: 0.9,
      valid_from: now,
      valid_to: null,
      created_at: now,
    });
    mockExtractMemories.mockResolvedValue(JSON.stringify({
      memories: [{
        content: 'Cortex storage migrated from SQLite to PostgreSQL',
        summary: 'Cortex uses PostgreSQL',
        memory_type: 'architecture',
        scope: 'project',
        confidence: 0.9,
        priority: 8,
        tags: [],
      }],
      entities: [{
        entity_name: 'Cortex',
        entity_type: 'project',
        predicate: 'uses',
        object: 'PostgreSQL',
      }],
    }));
    const insertFactSpy = vi.spyOn(dbModule, 'insertFact')
      .mockImplementation(() => { throw new Error('SQLITE_IOERR: replacement insert failed'); });

    try {
      const result = await executeExtract(
        { session_id: 's-fact-rollback', transcript_path: transcriptPath, cwd }, db
      );

      expect(result).toMatchObject({ kind: 'failed', retryable: true });
      expect(getExtractionCheckpoint(db, 's-fact-rollback')).toBeNull();
      expect(getCurrentFacts(db, entityId)).toEqual([
        expect.objectContaining({ id: 'old-storage-fact', object: 'SQLite', valid_to: null }),
      ]);
    } finally {
      insertFactSpy.mockRestore();
      db.close();
    }
  });

  it('persists entity-only extraction with a deterministic project provenance memory', async () => {
    const transcript = '{"role":"user","content":"NixOS configures this workstation"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');
    mockExtractMemories.mockResolvedValue(JSON.stringify({
      memories: [],
      entities: [{
        entity_name: 'NixOS',
        entity_type: 'tool',
        predicate: 'configures',
        object: 'this workstation',
      }],
    }));

    const result = await executeExtract(
      { session_id: 's-entity-only', transcript_path: transcriptPath, cwd }, db
    );

    expect(result.kind).toBe('succeeded');
    expect(result.extracted_count).toBe(1);
    const [entity] = getAllEntities(db);
    expect(entity.name).toBe('NixOS');
    const [fact] = getCurrentFacts(db, entity.id);
    expect(fact.object).toBe('this workstation');
    expect(getMemory(db, fact.source_memory_id)?.tags).toContain('extraction-provenance');
    db.close();
  });

  it('persists entity facts when all model memories are routed to the global DB', async () => {
    const transcript = '{"role":"user","content":"SQLite is used globally"}\n';
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const projectDb = openDatabase(':memory:');
    const globalDb = openDatabase(':memory:');
    mockExtractMemories.mockResolvedValue(JSON.stringify({
      memories: [{
        content: 'SQLite is a portable embedded database.',
        summary: 'SQLite is portable.',
        memory_type: 'context',
        scope: 'global',
        confidence: 0.9,
        priority: 5,
        tags: ['sqlite'],
      }],
      entities: [{
        entity_name: 'SQLite',
        entity_type: 'tool',
        predicate: 'is',
        object: 'an embedded database',
      }],
    }));

    const result = await executeExtract(
      { session_id: 's-global-entity', transcript_path: transcriptPath, cwd },
      projectDb,
      globalDb,
    );

    expect(result.kind).toBe('succeeded');
    expect(getActiveMemories(globalDb)).toHaveLength(1);
    expect(getActiveMemories(projectDb)).toHaveLength(1);
    const [entity] = getAllEntities(projectDb);
    expect(getCurrentFacts(projectDb, entity.id)).toHaveLength(1);
    projectDb.close();
    globalDb.close();
  });

  // A timeout may pass on the worker's next attempt; a provider refusal will be
  // refused again, so retrying it in the same run only burns quota. Either way
  // the cursor stays at the failed chunk and the next run resumes there.
  it.each([
    ['a failure that may pass', new Error('LLM timeout'), true],
    [
      'a provider refusal',
      new LlmProviderRefusedError({ kind: 'http-status', status: 429 }, 'Extraction LLM CLI exited with code 1: 429 quota exceeded'),
      false,
    ],
  ])('stops the chunk loop at %s without advancing past it', async (_what, error, retryable) => {
    const line = JSON.stringify({ role: 'user', content: 'y'.repeat(90) }) + '\n';
    const transcript = line.repeat(Math.ceil(250_000 / line.length));
    const { cwd, transcriptPath } = makeTestProject(transcript);
    const db = openDatabase(':memory:');

    mockExtractMemories
      .mockResolvedValueOnce(memoriesResponse('alpha bravo first unique insight'))
      .mockRejectedValueOnce(error);

    const result = await executeExtract(
      { session_id: 's-chunk-fail', transcript_path: transcriptPath, cwd }, db
    );

    expect(result).toMatchObject({ kind: 'failed', retryable });
    if (result.kind === 'failed') expect(result.error).toContain('Claude extraction failed');
    // First chunk's progress persisted; cursor parked at the failed chunk
    expect(result.extracted_count).toBe(1);
    expect(result.cursor_position).toBeGreaterThan(0);
    expect(result.cursor_position).toBeLessThan(transcript.length);
    expect(getExtractionCheckpoint(db, 's-chunk-fail')!.cursor_position).toBe(result.cursor_position);
    db.close();
  });
});


// ============================================================================
// computeEdgeCandidates — space-aware classification + per-memory edge cap
// ============================================================================

describe('computeEdgeCandidates', () => {
  const now = new Date().toISOString();

  function makeEdgeMemory(id: string, overrides: Partial<Memory> = {}): Memory {
    return createMemory({
      id,
      content: 'default content',
      summary: 'default content',
      memory_type: 'context',
      scope: 'project',
      confidence: 0.9,
      priority: 5,
      pinned: false,
      source_type: 'extraction',
      source_session: 'sess',
      source_context: '{}',
      tags: [],
      embedding: null,
      local_embedding: null,
      access_count: 0,
      last_accessed_at: now,
      created_at: now,
      updated_at: now,
      status: 'active',
      ...overrides,
    });
  }

  /** Float32 vector with cosine exactly `c` against [1, 0] */
  const localVecAt = (c: number): Float32Array =>
    new Float32Array([c, Math.sqrt(1 - c * c)]);

  /** The only measured cosine edge bands; the active model (potion) has none. */
  const BGE_EDGE_BANDS = cosineCalibrationFor('Xenova/bge-small-en-v1.5')?.edgeBands ?? null;

  // Orthogonal vocabulary so Jaccard is ~0 and cosine drives everything
  const newMemText = { summary: 'alpha bravo', content: 'alpha bravo charlie delta' };
  const existingText = (i: number) => ({
    summary: `word${i}a word${i}b`,
    content: `word${i}a word${i}b word${i}c word${i}d`,
  });

  it('BGE-realistic same-domain distribution (0.6-0.72) produces few, capped edges (regression)', () => {
    // Raw local-BGE cosine puts nearly every same-project pair at 0.6-0.75.
    // Under the old Jaccard bands ALL of these were consolidate → O(n²)
    // active edges. With calibrated bands they are 'relate' at most, and the
    // structural cap keeps only the strongest 3.
    const newMem = makeEdgeMemory('new', { ...newMemText, local_embedding: localVecAt(1) });
    const cosines = [0.60, 0.62, 0.64, 0.65, 0.66, 0.68, 0.69, 0.70, 0.71, 0.72];
    const existing = cosines.map((c, i) =>
      makeEdgeMemory(`e${i}`, { ...existingText(i), local_embedding: localVecAt(c) })
    );

    const edges = computeEdgeCandidates(newMem, existing, MAX_EDGES_PER_MEMORY, BGE_EDGE_BANDS);

    expect(edges.length).toBe(3); // cap, not 10
    // Strongest three, sorted descending
    expect(edges.map(e => e.targetId)).toEqual(['e9', 'e8', 'e7']);
    // Same-domain band is relate → active edges with band strength, never suggested
    for (const edge of edges) {
      expect(edge.status).toBe('active');
      expect(edge.strength).toBeCloseTo(edge.score, 10);
    }
  });

  it('BGE cosine below 0.6 creates NO edges (same-domain background)', () => {
    const newMem = makeEdgeMemory('new', { ...newMemText, local_embedding: localVecAt(1) });
    const existing = [0.3, 0.45, 0.55, 0.59].map((c, i) =>
      makeEdgeMemory(`e${i}`, { ...existingText(i), local_embedding: localVecAt(c) })
    );

    expect(computeEdgeCandidates(newMem, existing, MAX_EDGES_PER_MEMORY, BGE_EDGE_BANDS)).toEqual([]);
  });

  it('BGE cosine maps bands: relate→active, suggest→suggested, consolidate→active', () => {
    const newMem = makeEdgeMemory('new', { ...newMemText, local_embedding: localVecAt(1) });
    const existing = [
      makeEdgeMemory('relate', { ...existingText(0), local_embedding: localVecAt(0.7) }),
      makeEdgeMemory('suggest', { ...existingText(1), local_embedding: localVecAt(0.78) }),
      makeEdgeMemory('consolidate', { ...existingText(2), local_embedding: localVecAt(0.9) }),
    ];

    const edges = computeEdgeCandidates(newMem, existing, MAX_EDGES_PER_MEMORY, BGE_EDGE_BANDS);

    expect(edges.map(e => e.targetId)).toEqual(['consolidate', 'suggest', 'relate']);
    expect(edges.find(e => e.targetId === 'relate')!.status).toBe('active');
    expect(edges.find(e => e.targetId === 'suggest')!.status).toBe('suggested');
    expect(edges.find(e => e.targetId === 'consolidate')!.status).toBe('active');
    // consolidate uses the raw score as strength
    expect(edges.find(e => e.targetId === 'consolidate')!.strength).toBeCloseTo(0.9, 5);
  });

  it('Jaccard fallback behavior unchanged: 0.25 overlap still creates a relate edge', () => {
    // No embeddings on either side → Jaccard with the original FR-059 bands
    const newMem = makeEdgeMemory('new', {
      summary: 'one two', content: 'one two three four',
    });
    // Jaccard: intersection {one,two} = 2, union 6 → 0.333 → relate
    const existing = [makeEdgeMemory('e0', {
      summary: 'one two', content: 'one two five six',
    })];

    const edges = computeEdgeCandidates(newMem, existing);

    expect(edges.length).toBe(1);
    expect(edges[0].status).toBe('active');
    expect(edges[0].score).toBeCloseTo(2 / 6, 5);
  });

  it('a model without edge bands (potion, the default) classifies on Jaccard even when both sides carry vectors', () => {
    // Cosine 0.9 would be 'consolidate' under BGE's bands; with no bands the
    // vectors are ignored and the disjoint vocabulary scores Jaccard ~0.
    const newMem = makeEdgeMemory('new', { ...newMemText, local_embedding: localVecAt(1) });
    const existing = [makeEdgeMemory('e0', { ...existingText(0), local_embedding: localVecAt(0.9) })];

    expect(computeEdgeCandidates(newMem, existing)).toEqual([]);
    expect(computeEdgeCandidates(newMem, existing, MAX_EDGES_PER_MEMORY, null)).toEqual([]);
  });

  // Overlapping vocabulary: Jaccard 2/6 → a relate edge in the default (Jaccard) space.
  const relatedPair = (): readonly [Memory, Memory] => [
    makeEdgeMemory('new', { summary: 'one two', content: 'one two three four', local_embedding: localVecAt(1) }),
    makeEdgeMemory('existing', { summary: 'one two', content: 'one two five six', local_embedding: localVecAt(0.7) }),
  ];

  it('reports non-unique edge insertion failures', async () => {
    const db = openDatabase(':memory:');
    const [newMem, existing] = relatedPair();
    insertMemory(db, newMem);
    insertMemory(db, existing);
    const dbModule = await import('../infra/db.js');
    const insertSpy = vi.spyOn(dbModule, 'insertEdge')
      .mockImplementationOnce(() => { throw new Error('SQLITE_BUSY: database is locked'); });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      expect(() => computeSimilarityAndCreateEdges(db, [newMem], [existing])).toThrow(
        'Failed to create edge new -> existing: SQLITE_BUSY',
      );
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      insertSpy.mockRestore();
      db.close();
    }
  });

  it('treats an existing edge as an idempotent retry success', () => {
    const db = openDatabase(':memory:');
    const [newMem, existing] = relatedPair();
    insertMemory(db, newMem);
    insertMemory(db, existing);
    db.run(`
      INSERT INTO edges (
        id, source_id, target_id, relation_type, strength,
        bidirectional, status, created_at, classified_at, classify_hash
      ) VALUES (?, ?, ?, 'relates_to', 0.7, 1, 'active', ?, NULL, NULL)
    `, ['existing-edge', 'new', 'existing', new Date().toISOString()]);

    expect(() => computeSimilarityAndCreateEdges(db, [newMem], [existing])).not.toThrow();
    expect(computeSimilarityAndCreateEdges(db, [newMem], [existing])).toBe(0);
    db.close();
  });

  it('per-memory edge cap is enforced for Jaccard edges too', () => {
    const newMem = makeEdgeMemory('new', { summary: 'one two', content: 'one two three four' });
    const existing = Array.from({ length: 8 }, (_, i) =>
      makeEdgeMemory(`e${i}`, { summary: 'one two', content: 'one two five six' })
    );

    expect(computeEdgeCandidates(newMem, existing).length).toBe(3);
    expect(computeEdgeCandidates(newMem, existing, 5).length).toBe(5);
  });

  it('skips self-comparison', () => {
    const mem = makeEdgeMemory('same', { ...newMemText, local_embedding: localVecAt(1) });
    expect(computeEdgeCandidates(mem, [mem])).toEqual([]);
  });

  it('computes one list per memory in order, pairing tokens with their memories', () => {
    const [newMem, existing] = relatedPair();
    const secondNew = makeEdgeMemory('second', { summary: 'one two', content: 'one two seven eight' });

    expect(computeEdgeCandidatesForBatch([newMem, existing, secondNew], [existing])).toEqual([
      computeEdgeCandidates(newMem, [existing]),
      [],
      computeEdgeCandidates(secondNew, [existing]),
    ]);
    expect(computeEdgeCandidatesForBatch([], [existing])).toEqual([]);
    expect(computeEdgeCandidatesForBatch([newMem], [])).toEqual([[]]);
  });
});
