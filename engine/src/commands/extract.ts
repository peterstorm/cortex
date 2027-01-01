/**
 * Extract command: Session-end memory extraction pipeline
 *
 * Satisfies:
 * - FR-001: Extract memories automatically at session end
 * - FR-004: Track cursor position via extraction_checkpoints table
 * - FR-009: Keep session shutdown non-blocking through bounded detached work
 * - FR-010: Handle extraction errors without blocking session closure
 * - FR-011: Log extraction errors to inspect later
 * - FR-012: Support resumable extraction if transcript >100KB
 *
 * Imperative shell - orchestrates I/O and pure functions:
 * 1. Get the extraction checkpoint (reset on a projection-version change)
 * 2. Read a bounded window of projected transcript chunks from the cursor
 *    (reset and re-read if the transcript shrank)
 * 3. Get git context and the known entities
 * 4. For each chunk:
 *    - Build extraction prompt (pure)
 *    - Call the LLM (direct endpoint first, CLI subprocess as fallback)
 *    - Parse response (pure)
 *    - Dedup (pure), insert, create similarity edges, record entity facts
 *    - Save the checkpoint at the chunk's end
 * 5. At the transcript's end: invalidate the surface cache (lifecycle runs in maintenance)
 */

import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Database } from 'bun:sqlite';
import type { GitContext, HookInput, Memory, MemoryCandidate } from '../core/types.js';
import type { ProjectLocation } from '../core/project-location.js';
import { createMemory, serializeSourceContext } from '../core/types.js';
import {
  buildExtractionPrompt,
  parseExtractionResponse,
  MERGED_CONTENT_SEPARATOR,
} from '../core/extraction.js';
import { PROJECTION_VERSION } from '../core/transcript-projection.js';
import {
  readProjectedChunks,
  type ReadProjectedResult,
} from '../infra/transcript-reader.js';
import type { EntityFactCandidate, EntityProfile } from '../core/entities.js';
import {
  tokenize,
  hybridSimilarityScored,
  classifySimilarity,
} from '../core/similarity.js';
import {
  compareForDedup,
  dedupVerdict,
  type CosineCalibration,
  type CosineEdgeBands,
  type DedupPolicy,
  type DedupVerdict,
} from '../core/calibration.js';
import { copyCheckAgainst, embeddingTextsFor, type CandidateVectors } from '../core/cross-database.js';
import { embedLocal, ensureModelLoaded } from '../infra/local-embed.js';
import {
  insertMemory,
  updateMemory,
  getMemory,
  getExtractionCheckpoint,
  saveExtractionCheckpoint,
  getActiveMemories,
  insertEdge,
  upsertEntity,
  insertFact,
  getCurrentFacts,
  getEntityProfilesWithCurrentFacts,
  supersedeFact,
} from '../infra/db.js';
import { selectSurfaceEntities } from '../core/surface.js';
import { extractMemories, isClaudeLlmAvailable } from '../infra/claude-llm.js';
import { stopsFurtherLlmCalls } from '../infra/llm-failure.js';
import { resolveOpenAiCompatEndpoint } from '../infra/llm-client.js';
import { getGitContext } from '../infra/git-context.js';
import { acquireLock, releaseLock } from '../infra/lock.js';
import { invalidateSurfaceCache } from './generate.js';
import {
  ACTIVE_COSINE_CALIBRATION,
  ACTIVE_DEDUP_POLICY,
  EXTRACT_MAX_CHUNKS_PER_RUN,
  MAX_EDGES_PER_MEMORY,
  MAX_TRANSCRIPT_BYTES,
  LOCAL_EMBED_MODEL,
  getLockDir,
} from '../config.js';

// ============================================================================
// RESULT TYPES
// ============================================================================

export interface FactConflict {
  readonly entityName: string;
  readonly predicate: string;
  readonly oldValue: string;
  readonly newValue: string;
}

type ExtractionProgress = Readonly<{
  extracted_count: number;
  edge_count: number;
  cursor_position: number;
  dedup_skipped?: number;
  dedup_merged?: number;
  entity_conflicts?: readonly FactConflict[];
}>;

/**
 * One extraction attempt outcome. The discriminator makes success, deferral,
 * retryable failure, and terminal failure mutually exclusive.
 */
export type ExtractionResult =
  | Readonly<{ kind: 'succeeded' } & ExtractionProgress>
  | Readonly<{ kind: 'deferred'; reason: string } & ExtractionProgress>
  | Readonly<{ kind: 'failed'; retryable: boolean; error: string } & ExtractionProgress>;

// ============================================================================
// IMPERATIVE SHELL - I/O ORCHESTRATION
// ============================================================================

/**
 * Execute extraction command
 * I/O boundary - orchestrates pure functions with external operations
 *
 * NEVER throws - all errors caught and returned in result for FR-010
 *
 * @param input - Hook input from stdin
 * @param projectDb - Project database instance
 * @param globalDb - Global database, or null to keep global-scoped memories in the project's
 * @param project - Where the project's memory lives and its name: required, so
 *   a caller cannot fall back to the session's directory by omission. The
 *   session's own directory (`input.cwd`) still supplies the git context.
 * @returns Extraction result
 */
export async function executeExtract(
  input: HookInput,
  projectDb: Database,
  globalDb: Database | null,
  project: Pick<ProjectLocation, 'root' | 'name'>,
): Promise<ExtractionResult> {
  // Concurrency guard: extraction runs detached on SessionEnd with no other
  // coordination — two overlapping runs would snapshot active memories at
  // the same time and double-insert candidates. Same per-project PID-lock
  // pattern as semantic-edges. Per project, not per worktree: worktrees of
  // one repository write the same database.
  const lockFile = join(getLockDir(project.root), 'extract.lock');
  const lock = acquireLock(lockFile);
  if (!lock.acquired) {
    logInfo(`Extraction skipped: lock ${lock.reason}`);
    return {
      kind: 'deferred',
      reason: 'another extraction is running',
      extracted_count: 0,
      edge_count: 0,
      cursor_position: 0,
    };
  }

  try {
    // Validate LLM availability: the direct OpenAI-compatible endpoint
    // needs no CLI binary, so the gate accepts either transport.
    if (!isClaudeLlmAvailable() && resolveOpenAiCompatEndpoint() === null) {
      logInfo('No LLM available (no OpenAI-compatible endpoint configured and no LLM CLI on PATH) — extraction skipped');
      return {
        kind: 'failed',
        retryable: false,
        extracted_count: 0,
        edge_count: 0,
        cursor_position: 0,
        error: 'No LLM available: no OpenAI-compatible endpoint configured and no LLM CLI on PATH',
      };
    }

    // I/O: Get extraction checkpoint for resumable extraction (FR-004)
    const checkpoint = getExtractionCheckpoint(projectDb, input.session_id);
    let cursor = checkpoint?.cursor_position ?? 0;

    // Projection-version invalidation. The cursor is a raw byte offset that is
    // only meaningful under the projection that produced it; a legacy row
    // (null) held a character offset into the whole file. Reusing either across
    // versions would resume mid-content and skip transcript permanently.
    // Dedup absorbs the re-extraction.
    if (cursor > 0 && checkpoint?.projection_version !== PROJECTION_VERSION) {
      logInfo(
        `Checkpoint projection_version=${checkpoint?.projection_version ?? 'legacy'} != ${PROJECTION_VERSION} — resetting cursor to 0`
      );
      cursor = 0;
    }

    // I/O: Read and project a bounded window of the transcript. Projection
    // drops everything no model saw (pi `message.details`, Claude Code
    // `toolUseResult`/snapshots) — measured at 96% of session bytes — and the
    // reader streams from the cursor, so cost is O(new bytes), not O(session).
    // Both the initial read and any post-shrink re-read go through here, so a
    // read failure is classified identically wherever it happens.
    const readWindow = (startByte: number): Promise<ReadProjectedResult> =>
      readProjectedChunks(input.transcript_path, {
        startByte,
        maxChunkBytes: MAX_TRANSCRIPT_BYTES,
        maxChunks: EXTRACT_MAX_CHUNKS_PER_RUN,
      });

    let read: ReadProjectedResult;
    try {
      read = await readWindow(cursor);

      // Checkpoint invalidation: if the transcript was rewritten shorter
      // (compaction/resume), a stale cursor points past EOF and extraction
      // stays dead forever. Re-read from 0 — dedup absorbs any re-extraction.
      //
      // Guarded on cursor > 0: when the cursor is already 0 the window began at
      // the start, so there is nothing to correct and a re-read would just
      // repeat the same work. That matters for legacy checkpoints, whose
      // transcript_length was recorded in characters and is not comparable with
      // a byte size — they would otherwise trigger a redundant second read.
      const shrank =
        cursor > read.rawSize ||
        (checkpoint?.transcript_length != null && checkpoint.transcript_length > read.rawSize);
      if (shrank && cursor > 0) {
        logInfo(
          `Transcript shrank (cursor=${cursor}, stored_length=${checkpoint?.transcript_length ?? 'n/a'}, current_size=${read.rawSize}) — resetting cursor to 0`
        );
        cursor = 0;
        read = await readWindow(0);
      }
    } catch (err) {
      // A session that ended before writing a single line has no transcript
      // file at all. That is an empty input, not a failure: reporting it as
      // one logged an ERROR and made the hook skip its follow-up work for a
      // session that had nothing to extract.
      if (isMissingFile(err)) {
        logInfo(`No transcript at ${input.transcript_path} — nothing to extract`);
        return {
          kind: 'succeeded',
          extracted_count: 0,
          edge_count: 0,
          cursor_position: cursor,
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      logError(`Failed to read transcript: ${message}`);
      return {
        kind: 'failed',
        retryable: false,
        extracted_count: 0,
        edge_count: 0,
        cursor_position: 0,
        error: `Failed to read transcript: ${message}`,
      };
    }

    // I/O: chunk-invariant context, fetched once per run
    const gitContext = getGitContext(input.cwd);
    const projectName = project.name;
    const knownEntityProfiles = buildKnownEntityProfiles(projectDb);
    if (knownEntityProfiles.length > 0) {
      logInfo(`Injecting ${knownEntityProfiles.length} known entities into extraction prompt`);
    }

    // Aggregate stats across chunks
    let totalInserted = 0;
    let edgeCount = 0;
    let dedupSkipped = 0;
    let dedupMergedCount = 0;
    const entityConflicts: FactConflict[] = [];

    // Per-chunk failure result: cursor stays at the failed chunk's start so
    // the next run retries it; progress from earlier chunks in this run is
    // already checkpointed. `retryable` only says whether the detached worker
    // may ask again right away.
    const chunkFailure = (error: string, retryable = true): ExtractionResult => ({
      kind: 'failed',
      retryable,
      extracted_count: totalInserted,
      edge_count: edgeCount,
      cursor_position: cursor,
      dedup_skipped: dedupSkipped > 0 ? dedupSkipped : undefined,
      dedup_merged: dedupMergedCount > 0 ? dedupMergedCount : undefined,
      entity_conflicts: entityConflicts.length > 0 ? entityConflicts : undefined,
      error,
    });

    // The reader consumed lines that projected to nothing (subagent details,
    // file-history snapshots). That is durable progress: persist it, or every
    // later run re-reads the same skipped bytes.
    if (read.chunks.length === 0 && read.finalByte > cursor) {
      saveExtractionCheckpoint(projectDb, {
        session_id: input.session_id,
        cursor_position: read.finalByte,
        extracted_at: new Date().toISOString(),
        transcript_length: read.rawSize,
        projection_version: PROJECTION_VERSION,
      });
      cursor = read.finalByte;
    }

    // FR-012: process 100KB chunks until the transcript is drained. The hook
    // fires once per session end, so a single chunk per run would leave most
    // of a long session unextracted. Capped to bound worst-case runtime.
    for (let chunkIndex = 0; chunkIndex < read.chunks.length; chunkIndex++) {
      const chunk = read.chunks[chunkIndex];
      const truncated = chunk.text;
      const newCursor = chunk.endByte;

      // A whitespace-only window still represents durable progress. Persist it
      // before continuing so a retry cannot reload the old cursor and stall on
      // the same blank bytes forever.
      if (truncated.trim() === '') {
        saveExtractionCheckpoint(projectDb, {
          session_id: input.session_id,
          cursor_position: newCursor,
          extracted_at: new Date().toISOString(),
          transcript_length: read.rawSize,
          projection_version: PROJECTION_VERSION,
        });
        cursor = newCursor;
        continue;
      }

      // Pure: Build extraction prompt (with entity context)
      const prompt = buildExtractionPrompt(truncated, gitContext, projectName, knownEntityProfiles);

      // I/O: Call the LLM for extraction (async)
      logInfo(`LLM extraction (chunk ${chunkIndex + 1}, cursor ${cursor})`);
      let response: string;
      try {
        response = await extractMemories(prompt);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logError(`Claude extraction failed: ${message}`);
        // Leave the cursor where it was: a transient LLM failure (timeout,
        // rate limit) must not permanently discard up to 100KB of transcript.
        // The next extract run for this session retries the same chunk. A
        // saturated endpoint or a refusing provider answers an immediate
        // retry the same way, so only the next run may ask again.
        return chunkFailure(`Claude extraction failed: ${message}`, !stopsFurtherLlmCalls(err));
      }

      // Pure: Parse extraction response (memories + entities)
      const parseOutcome = parseExtractionResponse(response);
      if (parseOutcome.kind === 'parse_error') {
        // Malformed LLM output is NOT "nothing to extract" — advancing the
        // checkpoint would permanently consume this chunk with zero
        // extraction. Mirror the invocation-failure path above.
        logError(`Extraction response could not be parsed (${parseOutcome.reason}) — checkpoint not advanced`);
        return chunkFailure(`Extraction response parse error: ${parseOutcome.reason}`);
      }
      const candidates = parseOutcome.memories;
      const entityCandidates = parseOutcome.entities;
      if (parseOutcome.refiledEntityTypes.length > 0) {
        logInfo(`Filed ${parseOutcome.refiledEntityTypes.length} entity type(s) outside the vocabulary under 'other': ${parseOutcome.refiledEntityTypes.join(', ')}`);
      }

      if (candidates.length === 0 && entityCandidates.length === 0) {
        // Genuinely-empty chunk — advance checkpoint and move on
        saveExtractionCheckpoint(projectDb, {
          session_id: input.session_id,
          cursor_position: newCursor,
          extracted_at: new Date().toISOString(),
          transcript_length: read.rawSize,
          projection_version: PROJECTION_VERSION,
        });
        cursor = newCursor;
        continue;
      }

      // I/O: Fetch existing memories fresh per chunk — dedup and edges must
      // see memories inserted by earlier chunks in this run
      const existingMemories = getActiveMemories(projectDb);

      // Route by scope (FR-008): global-scoped candidates go to the global DB
      // so they're visible from other projects; without this the scope
      // classification is dead weight. Falls back to project when no global
      // DB was provided (tests, legacy callers).
      const routesToGlobal = (candidate: MemoryCandidate): boolean =>
        globalDb !== null && candidate.scope === 'global';

      // I/O: Generate local embeddings for candidates (async, for hybrid dedup)
      // Non-fatal: if embedding fails, dedup falls back to Jaccard-only. With
      // no global DB there is no other database, so no second embed.
      const candidateVectors = await generateCandidateEmbeddings(candidates, projectName, globalDb !== null);

      // One database's share of the batch, with its vectors re-indexed by
      // position within that share.
      type ScopedBatch = {
        candidates: MemoryCandidate[];
        vectors: Map<number, CandidateVectors>;
      };
      const projectBatch: ScopedBatch = { candidates: [], vectors: new Map() };
      const globalBatch: ScopedBatch = { candidates: [], vectors: new Map() };

      candidates.forEach((candidate, i) => {
        const batch = routesToGlobal(candidate) ? globalBatch : projectBatch;
        const vectors = candidateVectors.get(i);
        if (vectors !== undefined) batch.vectors.set(batch.candidates.length, vectors);
        batch.candidates.push(candidate);
      });

      // I/O: the global DB's active memories, read once per chunk: global
      // candidates are deduplicated against them, and project candidates are
      // checked against them (skip-only, see core/cross-database.ts).
      const globalStore = globalDb === null ? null : { db: globalDb, memories: getActiveMemories(globalDb) };

      // Dedup + merge + insert one scope's candidates against one DB, skipping
      // what the other DB (null: none) already holds
      const processScope = (
        db: Database,
        batch: ScopedBatch,
        existing: readonly Memory[],
        otherDatabaseMemories: readonly Memory[] | null
      ): { inserted: Memory[]; reused: Memory[]; skipped: number; merged: number; writeFailures: number } => {
        const scopedCandidates = batch.candidates;
        const { kept, reused, skipped, merges, heldElsewhere } = deduplicateCandidates(
          scopedCandidates,
          existing,
          batch.vectors,
          ACTIVE_DEDUP_POLICY,
          otherDatabaseMemories,
        );
        if (heldElsewhere > 0) {
          logInfo(`Dedup: skipped ${heldElsewhere} candidate(s) the other database already holds`);
        }

        // Process merges: append new content to existing memories. Dead
        // merge targets (archived/superseded since the snapshot) cause the
        // candidate to be inserted as a NEW memory instead of being dropped.
        const embeddingFor = (candidate: MemoryCandidate): Float32Array | null =>
          batch.vectors.get(scopedCandidates.indexOf(candidate))?.own ?? null;
        const idForCandidate = (candidate: MemoryCandidate): string =>
          extractionMemoryId(input.session_id, cursor, candidate);
        const mergeResult = applyDedupMerges(
          db, merges, embeddingFor, input.session_id, gitContext, idForCandidate
        );

        // Continue best-effort writes within the chunk, but retain every
        // failure. The chunk checkpoint is withheld below if any candidate
        // failed, so successful siblings survive while failed candidates are
        // retried instead of being permanently consumed (FR-010).
        const inserted: Memory[] = [...mergeResult.fallbackInserted];
        let writeFailures = mergeResult.writeFailures;
        for (const candidate of kept) {
          try {
            const memory = candidateToMemory(
              candidate,
              input.session_id,
              gitContext,
              embeddingFor(candidate),
              idForCandidate(candidate),
            );
            insertMemory(db, memory);
            inserted.push(memory);
          } catch (err) {
            writeFailures++;
            const message = err instanceof Error ? err.message : String(err);
            logError(`Failed to insert memory: ${message}`);
          }
        }

        return { inserted, reused, skipped: skipped + heldElsewhere, merged: mergeResult.merged, writeFailures };
      };

      // Global candidates are checked against the project memories this chunk
      // just inserted too, so one fact the batch filed under both scopes is
      // stored once (in the project, which was written first).
      const projectResult = processScope(projectDb, projectBatch, existingMemories, globalStore?.memories ?? null);
      const globalResult = globalStore !== null && globalBatch.candidates.length > 0
        ? processScope(globalStore.db, globalBatch, globalStore.memories, [...existingMemories, ...projectResult.inserted])
        : { inserted: [] as Memory[], reused: [] as Memory[], skipped: 0, merged: 0, writeFailures: 0 };

      if (globalResult.inserted.length > 0) {
        logInfo(`Routed ${globalResult.inserted.length} global-scoped memories to global DB`);
      }

      const chunkSkipped = projectResult.skipped + globalResult.skipped;
      const chunkMerged = projectResult.merged + globalResult.merged;
      dedupSkipped += chunkSkipped;
      dedupMergedCount += chunkMerged;
      if (chunkSkipped > 0) {
        logInfo(`Dedup: skipped ${chunkSkipped} near-duplicate candidates (hybrid)`);
      }
      if (chunkMerged > 0) {
        logInfo(`Dedup: merged ${chunkMerged} candidates into existing memories`);
      }

      totalInserted += projectResult.inserted.length + globalResult.inserted.length;
      const memoryWriteFailures = projectResult.writeFailures + globalResult.writeFailures;
      if (memoryWriteFailures > 0) {
        return chunkFailure(
          `${memoryWriteFailures} memory candidate write(s) failed; checkpoint not advanced`
        );
      }

      // Edges and entity facts stay project-DB-only: edges/facts have FK
      // constraints into the same database, so cross-DB links are impossible.
      // A deterministic session/chunk/candidate identity proves whether an
      // exact match came from this checkpoint retry. Ordinary duplicates have
      // a different identity and must not replay generic relationships.
      const retryMemoryIds = new Set(
        projectBatch.candidates.map((candidate) => extractionMemoryId(input.session_id, cursor, candidate))
      );
      const insertedMemories: Memory[] = [
        ...projectResult.inserted,
        ...projectResult.reused.filter((memory) => retryMemoryIds.has(memory.id)),
      ];

      // Entity-only and global-only responses still need project-local fact
      // provenance. Persist one deterministic context memory for this chunk so
      // retries reuse the same source instead of duplicating it.
      if (entityCandidates.length > 0 && insertedMemories.length === 0) {
        try {
          const provenance = ensureEntityFactProvenanceMemory(
            projectDb,
            entityCandidates,
            input.session_id,
            cursor,
            gitContext,
          );
          insertedMemories.push(provenance.memory);
          if (provenance.inserted) totalInserted++;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logError(`Failed to persist entity-fact provenance: ${message}`);
          return chunkFailure('Entity-fact provenance write failed; checkpoint not advanced');
        }
      }

      // Compute similarity and create edges (FR-061). Non-duplicate edge
      // persistence failures are checkpoint-critical: retrying the chunk is
      // the only way to recover relationships that never reached the DB.
      if (insertedMemories.length > 0) {
        try {
          edgeCount += computeSimilarityAndCreateEdges(
            projectDb,
            insertedMemories,
            existingMemories
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logError(`Failed to persist similarity edge: ${message}`);
          return chunkFailure('Edge persistence failed; checkpoint not advanced');
        }
      }

      // Process entity-fact candidates from extraction. Fact persistence is
      // checkpoint-critical: partial inserts are idempotent on retry, while
      // advancing here would make failed facts unrecoverable.
      if (entityCandidates.length > 0) {
        try {
          const entityResult = processEntityFacts(projectDb, entityCandidates, insertedMemories);
          if (entityResult.entitiesCreated > 0 || entityResult.factsCreated > 0) {
            logInfo(`Entities: ${entityResult.entitiesCreated} entities, ${entityResult.factsCreated} facts created`);
          }
          // Log conflicts prominently
          for (const conflict of entityResult.conflicts) {
            logInfo(`FACT CHANGED: ${conflict.entityName} "${conflict.predicate}" was "${conflict.oldValue}" → now "${conflict.newValue}"`);
          }
          entityConflicts.push(...entityResult.conflicts);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logError(`Entity processing failed: ${message}`);
          return chunkFailure('Entity processing failed; checkpoint not advanced');
        }
      }

      // I/O: Save checkpoint (FR-004) — per chunk so partial progress persists
      saveExtractionCheckpoint(projectDb, {
        session_id: input.session_id,
        cursor_position: newCursor,
        extracted_at: new Date().toISOString(),
        transcript_length: read.rawSize,
        projection_version: PROJECTION_VERSION,
      });
      cursor = newCursor;
    }

    if (!read.reachedEnd) {
      return {
        kind: 'deferred',
        reason: `Extraction chunk budget exhausted at cursor ${cursor} of ${read.rawSize}; retry required`,
        extracted_count: totalInserted,
        edge_count: edgeCount,
        cursor_position: cursor,
        dedup_skipped: dedupSkipped > 0 ? dedupSkipped : undefined,
        dedup_merged: dedupMergedCount > 0 ? dedupMergedCount : undefined,
        entity_conflicts: entityConflicts.length > 0 ? entityConflicts : undefined,
      };
    }

    // I/O: Invalidate surface cache since new memories were extracted (FR-022).
    // Lifecycle (decay, archive, prune, vacuum, telemetry) runs in maintenance
    // right after extraction+backfill, avoiding a redundant full-DB scan here.
    if (totalInserted > 0) {
      try {
        invalidateSurfaceCache(project.root);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logError(`Cache invalidation failed: ${message}`);
        // Non-fatal - continue
      }
    }

    return {
      kind: 'succeeded',
      extracted_count: totalInserted,
      edge_count: edgeCount,
      cursor_position: cursor,
      dedup_skipped: dedupSkipped > 0 ? dedupSkipped : undefined,
      dedup_merged: dedupMergedCount > 0 ? dedupMergedCount : undefined,
      entity_conflicts: entityConflicts.length > 0 ? entityConflicts : undefined,
    };
  } catch (err) {
    // Catch-all for unexpected errors (FR-010, FR-011)
    const message = err instanceof Error ? err.message : String(err);
    logError(`Unexpected extraction error: ${message}`);
    return {
      kind: 'failed',
      retryable: true,
      extracted_count: 0,
      edge_count: 0,
      cursor_position: 0,
      error: `Unexpected error: ${message}`,
    };
  } finally {
    releaseLock(lockFile);
  }
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Convert a memory candidate to a persisted Memory shape.
 * This persistence-boundary helper allocates identity and timestamps.
 */
function extractionMemoryId(
  sessionId: string,
  chunkCursor: number,
  candidate: MemoryCandidate,
): string {
  const canonicalCandidate = JSON.stringify({
    scope: candidate.scope,
    content: candidate.content,
    summary: candidate.summary,
    memory_type: candidate.memory_type,
    confidence: candidate.confidence,
    priority: candidate.priority,
    tags: [...candidate.tags].sort(),
  });
  const digest = createHash('sha256')
    .update(`${sessionId}\0${chunkCursor}\0${canonicalCandidate}`)
    .digest('hex')
    .slice(0, 32);
  return `extraction-${digest}`;
}

function candidateToMemory(
  candidate: MemoryCandidate,
  sessionId: string,
  gitContext: { branch: string; recent_commits: readonly string[]; changed_files: readonly string[] },
  localEmbedding: Float32Array | null = null,
  id: string = randomUUID(),
): Memory {
  const now = new Date().toISOString();

  const sourceContext = serializeSourceContext({
    source: 'extraction',
    session_id: sessionId,
    branch: gitContext.branch,
    commits: gitContext.recent_commits.slice(0, 3), // Top 3 commits
    files: gitContext.changed_files.slice(0, 10),   // Top 10 files
  });

  return createMemory({
    id,
    content: candidate.content,
    summary: candidate.summary,
    memory_type: candidate.memory_type,
    scope: candidate.scope,
    confidence: candidate.confidence,
    priority: candidate.priority,
    pinned: false,
    source_type: 'extraction',
    source_session: sessionId,
    source_context: sourceContext,
    tags: candidate.tags,
    local_embedding: localEmbedding, // Store if generated (saves backfill step)
    access_count: 0,
    last_accessed_at: now,
    created_at: now,
    updated_at: now,
    status: 'active',
  });
}

/** A merge target: candidate content should be appended to an existing memory */
export interface DeduplicateMerge {
  readonly candidate: MemoryCandidate;
  readonly existingMemoryId: string;
}

/**
 * Apply dedup merges: append each candidate's content to its existing
 * merge-target memory.
 *
 * The merge targets come from a snapshot of active memories; a target may
 * have been archived/superseded/pruned (or deleted) concurrently. In that
 * case the candidate is inserted as a NEW memory instead — silently merging
 * into a dead memory (or dropping the candidate) would lose the extraction.
 *
 * I/O boundary — writes to database.
 *
 * @param db - Database instance
 * @param merges - Merge targets from deduplicateCandidates
 * @param embeddingFor - Lookup for a candidate's local embedding (may return null)
 * @param sessionId - Current session ID for source tracking
 * @param gitContext - Git context for fallback-inserted memories
 * @returns Successful merges, fallback memories, and checkpoint-blocking write failures
 */
export function applyDedupMerges(
  db: Database,
  merges: readonly DeduplicateMerge[],
  embeddingFor: (candidate: MemoryCandidate) => Float32Array | null,
  sessionId: string,
  gitContext: GitContext,
  idForCandidate: (candidate: MemoryCandidate) => string = () => randomUUID(),
): { merged: number; fallbackInserted: Memory[]; writeFailures: number } {
  let merged = 0;
  let writeFailures = 0;
  const fallbackInserted: Memory[] = [];

  for (const merge of merges) {
    try {
      const existingMem = getMemory(db, merge.existingMemoryId);
      if (!existingMem || existingMem.status !== 'active') {
        // Merge target is gone or no longer active — insert as new memory
        logInfo(
          `Merge target ${merge.existingMemoryId} is ${existingMem ? `'${existingMem.status}'` : 'missing'} — inserting candidate as new memory`
        );
        const memory = candidateToMemory(
          merge.candidate,
          sessionId,
          gitContext,
          embeddingFor(merge.candidate),
          idForCandidate(merge.candidate),
        );
        insertMemory(db, memory);
        fallbackInserted.push(memory);
        continue;
      }
      const mergedSegments = existingMem.content.split(MERGED_CONTENT_SEPARATOR);
      if (!mergedSegments.includes(merge.candidate.content)) {
        // Content only: the summary, the one text embedded (buildEmbeddingText),
        // is unchanged, so the memory's vector stays valid and it stays in
        // semantic recall and cosine dedup.
        updateMemory(db, merge.existingMemoryId, {
          content: `${existingMem.content}${MERGED_CONTENT_SEPARATOR}${merge.candidate.content}`,
        });
      }
      merged++;
    } catch (err) {
      writeFailures++;
      const message = err instanceof Error ? err.message : String(err);
      logError(`Failed to merge into ${merge.existingMemoryId}: ${message}`);
    }
  }

  return { merged, fallbackInserted, writeFailures };
}

/** How strongly a verdict claims the candidate: a skip outranks a merge outranks a keep. */
const VERDICT_RANK: Readonly<Record<DedupVerdict, number>> = { keep: 0, merge: 1, skip: 2 };

/**
 * Deduplicate extraction candidates against existing memories and each other.
 * Pure function — uses hybrid Jaccard+cosine similarity to filter near-duplicates.
 *
 * Every comparison is read against the thresholds of the space it was scored
 * in (compareForDedup): cosine only when the policy is calibrated for it and
 * both sides carry a vector, Jaccard otherwise. Across existing memories the
 * strongest verdict wins (skip, then merge, then keep; the higher score breaks
 * a tie), because scores from two spaces are not comparable with each other.
 *
 * Five outcomes per candidate:
 * - intra-batch duplicate (score at or above its space's intraBatch against an
 *   earlier candidate of the batch that was kept, merged, skipped as a copy
 *   of an existing memory, or held by the other database): **always skip**,
 *   regardless of the existing-memory match outcome. Each of those is content
 *   a database now holds, so a later candidate restating it would store it
 *   twice; only candidates skipped as intra-batch duplicates themselves are
 *   not compared against, so a chain of near-copies cannot drift away from
 *   what was stored.
 * - 'skip' verdict against an existing memory: **skip** (true duplicate)
 * - the other database holds it at its space's skip floor (copyCheckAgainst,
 *   on the candidate's asOtherDatabase vector, Jaccard without one): **skip**,
 *   counted in `heldElsewhere`. Checked only for a candidate this database
 *   would merge or keep, so a copy here is found first and reused for retry
 *   replay. Never a merge: scope decides which database a fact lives in.
 * - 'merge' verdict: **merge** into that existing memory (only a
 *   merge-then-skip space has a merge band)
 * - otherwise: **keep** (new memory)
 *
 * @param candidates - Parsed extraction candidates
 * @param existingMemories - All active memories from DB
 * @param candidateVectors - Map of candidate index → its current-model vectors
 *   (optional; a candidate without an entry compares on Jaccard)
 * @param policy - Duplicate thresholds per space (default: the active model's)
 * @param otherDatabaseMemories - The other database's active memories; null
 *   when there is no other database
 * @returns Kept candidates, exact existing matches reusable for idempotent
 * persistence retries, count of skipped duplicates, merge targets, and count
 * of candidates the other database already holds
 */
export function deduplicateCandidates(
  candidates: readonly MemoryCandidate[],
  existingMemories: readonly Memory[],
  candidateVectors: ReadonlyMap<number, CandidateVectors> = new Map(),
  policy: DedupPolicy = ACTIVE_DEDUP_POLICY,
  otherDatabaseMemories: readonly Memory[] | null = null
): { kept: MemoryCandidate[]; reused: Memory[]; skipped: number; merges: DeduplicateMerge[]; heldElsewhere: number } {
  // Pre-tokenize existing memories once
  const existingTokenSets = existingMemories.map(
    (m) => tokenize(`${m.summary} ${m.content}`)
  );
  const holdsCopy = otherDatabaseMemories === null ? null : copyCheckAgainst(otherDatabaseMemories, policy);
  const heldByOtherDatabase = (tokens: ReadonlySet<string>, vectors: CandidateVectors | undefined): boolean =>
    holdsCopy !== null && holdsCopy(tokens, vectors?.asOtherDatabase ?? null) !== null;

  const kept: MemoryCandidate[] = [];
  /** Candidates of this batch whose content a database now holds: kept, merged, skipped as a copy, or held elsewhere. */
  const stored: { tokens: ReadonlySet<string>; embedding: Float32Array | null }[] = [];
  const merges: DeduplicateMerge[] = [];
  const reused: Memory[] = [];
  let skipped = 0;
  let heldElsewhere = 0;

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    const candidateTokens = tokenize(`${candidate.summary} ${candidate.content}`);
    const vectors = candidateVectors.get(i);
    const candidateEmbedding = vectors?.own ?? null;

    // Check against existing memories. Only local_embedding is compared, and
    // the read boundary fills it only with a current-model vector, so a row
    // embedded by another model scores on Jaccard.
    let best: Readonly<{ verdict: DedupVerdict; score: number; index: number }> = {
      verdict: 'keep', score: 0, index: -1,
    };
    for (let j = 0; j < existingTokenSets.length; j++) {
      const { score, thresholds } = compareForDedup(
        candidateTokens,
        existingTokenSets[j],
        candidateEmbedding,
        existingMemories[j].local_embedding,
        policy
      );
      const verdict = dedupVerdict(score, thresholds.existing);
      const stronger = VERDICT_RANK[verdict] > VERDICT_RANK[best.verdict]
        || (verdict === best.verdict && score > best.score);
      if (stronger) best = { verdict, score, index: j };
    }

    // Check against the batch's earlier stored candidates (intra-batch dedup).
    // Runs REGARDLESS of the existing-memory match outcome: a candidate that
    // duplicates an earlier one must be skipped even when it also matches an
    // existing memory — otherwise near-identical content lands twice (say, as
    // the earlier candidate's new memory and appended to this one's match).
    const intraBatchDuplicate = stored.some((earlier) => {
      const { score, thresholds } = compareForDedup(
        candidateTokens, earlier.tokens, candidateEmbedding, earlier.embedding, policy
      );
      return score >= thresholds.intraBatch;
    });

    if (intraBatchDuplicate) {
      // Intra-batch duplicates are always skipped (no merge target)
      skipped++;
      continue;
    }

    if (best.verdict === 'skip') {
      // True duplicate — do not insert again, but retain the persisted match
      // so checkpoint retries can replay idempotent edge/fact writes.
      skipped++;
      reused.push(existingMemories[best.index]);
    } else if (heldByOtherDatabase(candidateTokens, vectors)) {
      // The other database states it already. Its copy cannot be linked from
      // here (edges and facts stay within one database), so nothing is reused.
      heldElsewhere++;
    } else if (best.verdict === 'merge') {
      // Similar but not identical — merge into existing memory
      merges.push({
        candidate,
        existingMemoryId: existingMemories[best.index].id,
      });
    } else {
      kept.push(candidate);
    }
    stored.push({ tokens: candidateTokens, embedding: candidateEmbedding });
  }

  return { kept, reused, skipped, merges, heldElsewhere };
}

/** An edge to create between a new memory and an existing one */
export interface EdgeCandidate {
  readonly targetId: string;
  readonly score: number;
  readonly strength: number;
  readonly status: 'active' | 'suggested';
}

/**
 * Compute the edges a single new memory should get against existing memories.
 * Pure function — no I/O.
 *
 * Classification is SPACE-AWARE: when the active model has calibrated edge
 * bands and both sides have current-model embeddings, the score is cosine and
 * those bands apply (BGE's cosine runs hot — same-domain pairs score
 * 0.6-0.75); otherwise the score is Jaccard with the original FR-059 bands.
 * Without this, nearly every same-project pair landed in consolidate/suggest →
 * O(n²) relates_to edges, all fed to the semantic-edges LLM pass. A model
 * calibrated for dedup but not for edges (potion) compares on Jaccard here
 * even though its memories carry vectors.
 *
 * Structural guard: only the `maxEdges` strongest non-ignore candidates are
 * kept per new memory.
 *
 * Action → edge mapping: relate → active (strength = score band value),
 * suggest → suggested, consolidate → active (strength = score).
 *
 * @param newMem - Newly inserted memory
 * @param existingMemories - Active memories to compare against
 * @param maxEdges - Cap on edges per new memory (default MAX_EDGES_PER_MEMORY)
 * @param edgeBands - Cosine edge bands, or null to classify on Jaccard
 *   (default: the active model's)
 * @returns Edge candidates sorted by score descending, capped at maxEdges
 */
export function computeEdgeCandidates(
  newMem: Memory,
  existingMemories: readonly Memory[],
  maxEdges: number = MAX_EDGES_PER_MEMORY,
  edgeBands: CosineEdgeBands | null = ACTIVE_COSINE_CALIBRATION?.edgeBands ?? null
): readonly EdgeCandidate[] {
  return edgeCandidatesAgainst(
    newMem,
    tokensOf(newMem),
    existingMemories.map(tokenizeMemory),
    maxEdges,
    edgeBands,
  );
}

/**
 * Edge candidates for every memory in a batch against the same existing pool.
 * Pure: pre-tokenizes the existing memories once and pairs each token set with
 * its memory internally, so callers never pass parallel arrays that can drift.
 *
 * @param newMemories - Newly inserted memories
 * @param existingMemories - Active memories to compare against
 * @param maxEdges - Cap on edges per new memory (default MAX_EDGES_PER_MEMORY)
 * @param edgeBands - Cosine edge bands, or null to classify on Jaccard
 *   (default: the active model's)
 * @returns One sorted, capped candidate list per new memory, in input order
 */
export function computeEdgeCandidatesForBatch(
  newMemories: readonly Memory[],
  existingMemories: readonly Memory[],
  maxEdges: number = MAX_EDGES_PER_MEMORY,
  edgeBands: CosineEdgeBands | null = ACTIVE_COSINE_CALIBRATION?.edgeBands ?? null,
): readonly (readonly EdgeCandidate[])[] {
  if (newMemories.length === 0 || existingMemories.length === 0) {
    return newMemories.map(() => []);
  }
  const existing = existingMemories.map(tokenizeMemory);
  return newMemories.map((newMem) =>
    edgeCandidatesAgainst(newMem, tokensOf(newMem), existing, maxEdges, edgeBands)
  );
}

interface TokenizedMemory {
  readonly memory: Memory;
  readonly tokens: ReadonlySet<string>;
}

const tokensOf = (memory: Memory): ReadonlySet<string> =>
  tokenize(`${memory.summary} ${memory.content}`);

const tokenizeMemory = (memory: Memory): TokenizedMemory => ({
  memory,
  tokens: tokensOf(memory),
});

function edgeCandidatesAgainst(
  newMem: Memory,
  newTokens: ReadonlySet<string>,
  existing: readonly TokenizedMemory[],
  maxEdges: number,
  edgeBands: CosineEdgeBands | null,
): readonly EdgeCandidate[] {
  // Vectors are compared only where cosine bands exist for them.
  const embeddingOf = (memory: Memory): Float32Array | null =>
    edgeBands === null ? null : memory.local_embedding;
  const newEmbedding = embeddingOf(newMem);
  const candidates: EdgeCandidate[] = [];

  for (const { memory: existingMem, tokens: existingTokens } of existing) {
    if (newMem.id === existingMem.id) continue;

    const { score, method } = hybridSimilarityScored(
      newTokens, existingTokens, newEmbedding, embeddingOf(existingMem)
    );
    const action = classifySimilarity(score, method === 'cosine' ? edgeBands : null);

    if (action.action === 'ignore') continue;

    candidates.push({
      targetId: existingMem.id,
      score,
      strength: action.action === 'consolidate' ? score : action.strength,
      status: action.action === 'suggest' ? 'suggested' : 'active',
    });
  }

  return candidates
    .sort((a, b) => b.score - a.score)
    .slice(0, maxEdges);
}

/**
 * Compute similarity between new memories and existing, create edges
 * I/O boundary - inserts edges into DB
 *
 * Space-aware classification + per-memory edge cap live in the pure core
 * (computeEdgeCandidatesForBatch); this shell only persists the results (FR-061).
 *
 * @param db - Database instance
 * @param newMemories - Newly inserted memories
 * @param existingMemories - Pre-fetched active memories (avoids redundant DB call)
 * @returns Number of edges created
 */
export function computeSimilarityAndCreateEdges(
  db: Database,
  newMemories: readonly Memory[],
  existingMemories: readonly Memory[]
): number {
  if (newMemories.length === 0 || existingMemories.length === 0) return 0;

  const candidatesByNew = computeEdgeCandidatesForBatch(newMemories, existingMemories);
  let edgeCount = 0;

  for (let i = 0; i < newMemories.length; i++) {
    const newMem = newMemories[i];
    for (const candidate of candidatesByNew[i]) {
      try {
        insertEdge(db, {
          source_id: newMem.id,
          target_id: candidate.targetId,
          relation_type: 'relates_to',
          strength: candidate.strength,
          bidirectional: true,
          status: candidate.status,
        });
        edgeCount++;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // Duplicate edge constraint is the expected idempotent re-ask case
        // (the pair's typed edge may already exist). Every other failure must
        // block checkpoint advancement so the relationship remains retryable.
        if (!/unique constraint/i.test(message)) {
          throw new Error(
            `Failed to create edge ${newMem.id} -> ${candidate.targetId}: ${message}`,
            { cause: err },
          );
        }
      }
    }
  }

  return edgeCount;
}

/**
 * Generate local embeddings for extraction candidates, by candidate index.
 * I/O boundary — calls async local embedding model.
 * Non-fatal: returns an empty map if model unavailable.
 *
 * Each candidate is embedded from its embeddingTextsFor texts: under its own
 * scope, so a stored vector is the one backfill would have written; and, when
 * there is another database, as that database would store it, so it can be
 * compared with that database's vectors (see core/cross-database.ts). The two
 * embeds fail independently: a candidate whose own embed fails has no entry
 * (Jaccard everywhere); one whose other-database embed fails keeps its own
 * vector, and only the cross-database check falls back to Jaccard.
 *
 * @param withOtherDatabase - Whether the candidates have another database to
 *   be checked against; without one the second embed is never made.
 */
async function generateCandidateEmbeddings(
  candidates: readonly MemoryCandidate[],
  projectName: string,
  withOtherDatabase: boolean,
  calibration: CosineCalibration | null = ACTIVE_COSINE_CALIBRATION
): Promise<ReadonlyMap<number, CandidateVectors>> {
  const vectors = new Map<number, CandidateVectors>();

  // Fail closed when the active local model has no dedup calibration. An
  // empty map routes every comparison through Jaccard, which is the
  // already-tested degraded path. Supplying vectors from an uncalibrated space
  // would let a cosine threshold discard genuinely new memories as duplicates —
  // see COSINE_CALIBRATIONS in config.ts for the data.
  //
  // Checked before attempting a load: none of the model would be used.
  if (calibration === null) {
    logInfo(
      `Local cosine dedup disabled: ${LOCAL_EMBED_MODEL} has no cosine calibration — using Jaccard-only dedup`
    );
    return vectors;
  }

  try {
    const modelReady = await ensureModelLoaded();
    if (!modelReady) {
      logInfo('Local embedding model unavailable — falling back to Jaccard-only dedup');
      return vectors;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logInfo(`Local embedding model failed to load (${message}) — falling back to Jaccard-only dedup`);
    return vectors;
  }

  // Non-fatal: a failed embed is logged and leaves that vector out.
  const embedOrNull = async (text: string, what: string): Promise<Float32Array | null> => {
    try {
      return await embedLocal(text);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logError(`Failed to embed ${what}: ${message}`);
      return null;
    }
  };

  for (let i = 0; i < candidates.length; i++) {
    const texts = embeddingTextsFor(candidates[i], projectName);
    const own = await embedOrNull(texts.own, `candidate ${i}`);
    if (own === null) continue;
    const asOtherDatabase = withOtherDatabase
      ? await embedOrNull(texts.asOtherDatabase, `candidate ${i} as the other database would store it`)
      : null;
    vectors.set(i, { own, asOtherDatabase });
  }

  return vectors;
}

/**
 * Ensure entity facts have a project-local source memory even when the model
 * returned no project-scoped memory. The ID is deterministic per session chunk
 * so a retry after partial fact persistence reuses the same provenance row.
 */
function ensureEntityFactProvenanceMemory(
  db: Database,
  candidates: readonly EntityFactCandidate[],
  sessionId: string,
  chunkCursor: number,
  gitContext: GitContext,
): { readonly memory: Memory; readonly inserted: boolean } {
  const id = `entity-provenance-${createHash('sha256')
    .update(`${sessionId}:${chunkCursor}`)
    .digest('hex')
    .slice(0, 32)}`;
  const existing = getMemory(db, id);
  if (existing !== null) return { memory: existing, inserted: false };

  const factLines = candidates.map(
    (candidate) => `- ${candidate.entity_name} ${candidate.predicate} ${candidate.object}`
  );
  const memory = candidateToMemory({
    content: `Entity facts extracted from this session chunk:\n${factLines.join('\n')}`,
    summary: `Entity facts: ${candidates
      .slice(0, 3)
      .map((candidate) => candidate.entity_name)
      .join(', ')}`,
    memory_type: 'context',
    scope: 'project',
    confidence: 0.7,
    priority: 5,
    tags: ['entities', 'extraction-provenance'],
  }, sessionId, gitContext, null, id);
  insertMemory(db, memory);
  return { memory, inserted: true };
}

/**
 * Process extracted entity-fact candidates: upsert entities, insert facts,
 * supersede conflicting facts (same entity + predicate, different object).
 * I/O boundary — writes to database.
 *
 * @param db - Database instance
 * @param candidates - Extracted entity-fact candidates
 * @param sourceMemories - Memories from this extraction batch (for source linking)
 * @returns Count of entities/facts created and any detected conflicts
 */
function processEntityFacts(
  db: Database,
  candidates: readonly EntityFactCandidate[],
  sourceMemories: readonly Memory[]
): { entitiesCreated: number; factsCreated: number; conflicts: readonly FactConflict[] } {
  let entitiesCreated = 0;
  let factsCreated = 0;
  const conflicts: FactConflict[] = [];

  // Use the first inserted memory as default source (best we can do without per-fact attribution)
  const defaultSourceId = sourceMemories[0]?.id;
  if (!defaultSourceId) return { entitiesCreated: 0, factsCreated: 0, conflicts: [] };

  const now = new Date().toISOString();

  for (const candidate of candidates) {
    // Upsert entity (returns existing ID if already known)
    const entityId = upsertEntity(db, candidate.entity_name, candidate.entity_type);

    // Check if this is a new entity (no existing facts = likely new)
    const existingFacts = getCurrentFacts(db, entityId);
    if (existingFacts.length === 0) {
      entitiesCreated++;
    }

    // Check for conflicting fact: same predicate, different object → supersede
    const conflicting = existingFacts.find(
      (f) => f.predicate.toLowerCase() === candidate.predicate.toLowerCase() &&
             f.object.toLowerCase() !== candidate.object.toLowerCase()
    );
    // Skip if exact duplicate fact already exists
    const exactDup = existingFacts.find(
      (f) => f.predicate.toLowerCase() === candidate.predicate.toLowerCase() &&
             f.object.toLowerCase() === candidate.object.toLowerCase()
    );
    if (exactDup) continue;

    // Replacing a current fact is one consistency boundary: insertion failure
    // must leave the old fact current rather than creating a factless gap.
    const persistReplacement = db.transaction(() => {
      if (conflicting) supersedeFact(db, conflicting.id);
      insertFact(db, {
        id: randomUUID(),
        entity_id: entityId,
        predicate: candidate.predicate,
        object: candidate.object,
        source_memory_id: defaultSourceId,
        confidence: 0.7, // Default confidence for extracted facts
        valid_from: now,
        valid_to: null,
        created_at: now,
      });
    });
    persistReplacement();

    if (conflicting) {
      conflicts.push({
        entityName: candidate.entity_name,
        predicate: candidate.predicate,
        oldValue: conflicting.object,
        newValue: candidate.object,
      });
    }
    factsCreated++;
  }

  return { entitiesCreated, factsCreated, conflicts };
}

/**
 * Build entity profiles from the project DB for injection into extraction prompt.
 * Picks the 20 most recently learned-about nameable entities, in one SQL JOIN
 * instead of alphabetical N+1 reads. The selector owns path and flag exclusion
 * (see isNameableEntityName), so this stays a one-line projection.
 * I/O: Reads from database.
 */
function buildKnownEntityProfiles(db: Database): readonly EntityProfile[] {
  return selectSurfaceEntities(getEntityProfilesWithCurrentFacts(db), 20);
}

/** Whether a filesystem error says the path does not exist. */
function isMissingFile(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === 'ENOENT';
}

/**
 * Log error to stderr (FR-011)
 * Non-blocking error reporting
 */
function logError(message: string): void {
  process.stderr.write(`[cortex:extract] ERROR: ${message}\n`);
}

/**
 * Log info to stderr
 */
function logInfo(message: string): void {
  process.stderr.write(`[cortex:extract] INFO: ${message}\n`);
}
