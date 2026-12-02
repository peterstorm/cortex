/**
 * Prompt-aware recall for UserPromptSubmit hook
 *
 * Runs on EVERY prompt, so precision beats recall: a false positive costs
 * context on every turn, a false negative costs nothing (the user can /recall).
 *
 * Ranking is semantic-first: embed the prompt, score every active memory in
 * both DBs by cosine, keep hits above a floor and within a band of the best
 * hit. Strict keyword AND matches (every prompt keyword present) supplement
 * it, unless their own embedding disagrees. Broad keyword OR search is NOT used on the healthy path — it matches on
 * any single generic word, ignores score, and injected unrelated memories.
 * OR survives only as the degraded path when embedding fails.
 * Results already in the static surface are deduplicated away before ranking.
 *
 * Design: Pure functions (extractUnigrams, extractKeywords, keywordHitStands,
 * selectSemanticHits, mergePromptRecall, formatPromptRecall) + sync I/O boundary
 * (executePromptRecall, keyword only) + async I/O (recallForPrompt). Never
 * throws: a failed embed degrades to keyword search and returns its reason.
 */

import type { Database } from 'bun:sqlite';
import type { Memory, RecallPath } from '../core/types.js';
import { searchByKeywordOr, searchByKeywordAnd, getMemoriesWithEmbedding } from '../infra/db.js';
import { embedLocal } from '../infra/local-embed.js';
import { cosineSimilarity, rankBySimilarity, STOP_WORDS, extractUnigrams } from '../core/similarity.js';
import { distinctFacts } from '../core/restatement.js';
import { buildQueryEmbeddingText } from './recall.js';
import { sanitizeSurfaceText } from '../core/surface.js';
import { admitAll, type MemoryAdmission } from '../core/admission.js';
import {
  ACTIVE_COSINE_CALIBRATION,
  MIN_COSINE_SCORE,
  RECALL_MAX_BLOCK_BYTES,
  SUMMARY_MAX_CHARS,
  UNTRUSTED_MEMORY_WARNING,
} from '../config.js';

// ============================================================================
// CONSTANTS
// ============================================================================

// STOP_WORDS and extractUnigrams moved to core/similarity.ts so recall.ts can
// use them without a command→command import cycle. Re-exported for
// backwards-compatible imports.
export { STOP_WORDS, extractUnigrams };

/** Minimum meaningful tokens required to run search */
export const MIN_MEANINGFUL_TOKENS = 2;

/** Maximum results to return */
export const PROMPT_RECALL_LIMIT = 5;

/** Minimum unigram count required to run the semantic path (below this a prompt is "ok do it"-grade noise) */
export const SEMANTIC_MIN_UNIGRAMS = 2;

/**
 * Cosine floor for prompt injection, stricter than MIN_COSINE_SCORE (0.35):
 * a hit injected on every turn costs context, a /recall hit was asked for.
 *
 * Measured 2026-12-02 on the bare prompt (buildQueryEmbeddingText) over 145
 * prompts a user really typed in the cortex and loom repositories, each
 * ranked against a copy of its own project database plus the global one
 * (641 and 3,291 memories). The best hit of 68 prompts was hand-graded:
 *
 *   floor   relevant kept   irrelevant injected
 *   0.45    23 / 26         11 / 42
 *   0.48    21 / 26          7 / 42
 *   0.50    19 / 26          7 / 42
 *
 * 0.48 keeps two more relevant hits than 0.50 for no more noise; below it
 * the noise climbs faster than the hits. Conversational turns ("yes go
 * ahead", "you do it") score 0.20-0.44. Most of what still gets through is a
 * stale status memory ("PR #170 status: CI green…") matching a request to
 * merge: a memory-quality problem, not a floor one. The previous 0.50 was set
 * on 34 memories with the `[query] [project:name]` prefix, which lifted every
 * score: 39 of the 42 irrelevant prompts cleared it.
 */
export const SEMANTIC_COSINE_FLOOR = 0.48;

/**
 * Keep only hits within this cosine distance of the best hit. A strong match
 * (0.67) should not drag in barely-passing neighbours (0.51), while a cluster
 * of equally relevant memories (0.59-0.63) is kept whole.
 */
export const SEMANTIC_RELATIVE_BAND = 0.15;

/** Max semantic hits (keyword AND hits can fill the rest of PROMPT_RECALL_LIMIT) */
export const SEMANTIC_LIMIT = 3;

/** Min unigrams required to attempt strict AND search before falling back to OR */
export const AND_FIRST_MIN_UNIGRAMS = 2;

/** Max unigrams sent to AND search — beyond this, AND is too restrictive to be useful */
export const AND_FIRST_MAX_UNIGRAMS = 6;

// ============================================================================
// PURE FUNCTIONS
// ============================================================================

export function extractKeywords(prompt: string): readonly string[] {
  const unigrams = extractUnigrams(prompt);

  // Generate bigrams (adjacent token pairs) for multi-word terms
  const bigrams: string[] = [];
  for (let i = 0; i < unigrams.length - 1 && bigrams.length < 10; i++) {
    bigrams.push(`${unigrams[i]} ${unigrams[i + 1]}`);
  }

  return [...unigrams, ...bigrams];
}

/**
 * Returns true when none of the query tokens appear in the memory's content
 * or summary — i.e. the FTS5 hit was carried entirely by tag column matches.
 * Tag-only matches are usually low-precision (tags are short labels that
 * collide with common words), so the prompt-recall hook excludes them.
 *
 * @param memory - Candidate memory from FTS5 search
 * @param tokens - Lowercased query unigrams
 * @returns true if the match was tag-only (caller should drop the result)
 */
export function isTagOnlyMatch(memory: Memory, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const haystack = `${memory.content} ${memory.summary}`.toLowerCase();
  return !tokens.some(tok => haystack.includes(tok));
}

/**
 * True when the memory's summary already appears in the static surface, i.e.
 * injecting it again would repeat what is in context. Applied BEFORE semantic
 * ranking so surface hits do not consume the limit and starve real matches.
 */
export function isInSurface(memory: Memory, surfaceContent: string): boolean {
  return surfaceContent !== '' && surfaceContent.includes(memory.summary);
}

/**
 * Whether a strict keyword hit is injected on the semantic path. A memory
 * containing every prompt keyword is not thereby relevant: conversational
 * prompts are made of words every status memory contains ("fix", "merge",
 * "worktree", "review"). The hit's own embedding settles it, and one scoring
 * below `floor` against the prompt is dropped. A hit with no embedding, or
 * one in another model's dimension, has nothing to judge it by and stands on
 * its keywords.
 */
export function keywordHitStands(memory: Memory, queryEmbedding: Float32Array, floor: number): boolean {
  const embedding = memory.local_embedding;
  if (embedding === null || embedding.length !== queryEmbedding.length) return true;
  return cosineSimilarity(queryEmbedding, embedding) >= floor;
}

/**
 * Keep ranked hits within `band` of the best score. Expects `ranked` sorted
 * by descending score (rankBySimilarity's contract).
 */
export function selectSemanticHits(
  ranked: readonly { readonly memory: Memory; readonly score: number }[],
  band: number,
): readonly Memory[] {
  if (ranked.length === 0) return [];
  const cutoff = ranked[0].score - band;
  return ranked.filter(({ score }) => score >= cutoff).map(({ memory }) => memory);
}

/**
 * Merge semantic hits (first: ranked by relevance) with strict keyword hits,
 * deduplicated by id, then by fact (distinctFacts at `distinctThreshold`, null
 * = off), and capped at `limit`. The fact dedup runs before the cap, so a slot
 * a restatement would have taken goes to the next distinct hit.
 */
export function mergePromptRecall(
  semantic: readonly Memory[],
  keyword: readonly Memory[],
  limit: number,
  distinctThreshold: number | null = null,
): readonly Memory[] {
  const seen = new Set<string>();
  const merged = [...semantic, ...keyword].filter((mem) => {
    if (seen.has(mem.id)) return false;
    seen.add(mem.id);
    return true;
  });
  return distinctFacts(merged, (mem) => mem, distinctThreshold).slice(0, limit);
}

/**
 * Format prompt recall results as compact markdown
 * Returns empty string if no results or search was skipped
 *
 * @param memories - Recalled memories
 * @returns Markdown string with markers, or empty string
 */
export function formatPromptRecall(memories: readonly Memory[]): string {
  if (memories.length === 0) return '';

  const header = [
    '<!-- CORTEX_RECALL_START -->',
    '## Prompt-Relevant Memories',
    '',
    UNTRUSTED_MEMORY_WARNING,
    '',
  ];
  const footer = ['<!-- CORTEX_RECALL_END -->'];

  // Byte budget: the block is injected on every prompt, so it is bounded by
  // construction. Overflow drops whole memories from the tail — never a
  // partial line, because a truncated sentence still reads as a full claim.
  const overhead = Buffer.byteLength([...header, ...footer].join('\n'), 'utf8');
  let used = overhead;

  const lines: string[] = [];
  for (const m of memories) {
    const summary = sanitizeSurfaceText(m.summary, SUMMARY_MAX_CHARS);
    if (!summary) continue; // fail closed: unrenderable memory is dropped
    const type = sanitizeSurfaceText(m.memory_type, 40);
    const line = `- [${type}] ${summary}`;
    const cost = Buffer.byteLength(line, 'utf8') + 1; // +1 for the join newline
    if (used + cost > RECALL_MAX_BLOCK_BYTES) break;
    lines.push(line);
    used += cost;
  }

  if (lines.length === 0) return '';

  return [...header, ...lines, ...footer].join('\n');
}

// ============================================================================
// I/O BOUNDARY
// ============================================================================

export type PromptRecallOptions = {
  readonly prompt: string;
  readonly surfaceContent: string;
  readonly limit?: number;
  /** Which memories recall may return; the hook admits all of them. */
  readonly admit?: MemoryAdmission;
};

/**
 * The recalled memories, best first, and the path that produced them. The
 * degraded path carries why it degraded: the hook runs on every prompt and
 * must never fail it, so this reason is the only trace a broken embedder
 * leaves (the CLI writes it to the hook log).
 */
export type PromptRecall =
  | Readonly<{ path: Exclude<RecallPath, 'keyword-fallback'>; memories: readonly Memory[] }>
  | Readonly<{ path: 'keyword-fallback'; memories: readonly Memory[]; reason: string }>;

/**
 * The warning a degraded recall leaves in the hook log, or null for a recall
 * that took its intended path. A degraded recall still answers, so the
 * injected block looks the same, only worse: without this line nothing tells
 * "no relevant memories" from "the embedder is broken".
 */
export function degradedRecallWarning(recall: PromptRecall): string | null {
  return recall.path === 'keyword-fallback'
    ? `[cortex] WARN: prompt-recall fell back to keyword search: ${recall.reason}`
    : null;
}

/**
 * Strict keyword AND search across both databases: a memory matches only when
 * EVERY unigram appears. High precision; empty when the prompt has too few or
 * too many unigrams for AND to be meaningful.
 * I/O: Reads from databases
 */
function searchStrictKeyword(
  projectDb: Database | null,
  globalDb: Database | null,
  unigrams: readonly string[],
  limit: number,
): readonly Memory[] {
  const andEligible =
    unigrams.length >= AND_FIRST_MIN_UNIGRAMS &&
    unigrams.length <= AND_FIRST_MAX_UNIGRAMS;
  if (!andEligible) return [];
  return [
    ...(projectDb ? searchByKeywordAnd(projectDb, unigrams, limit) : []),
    ...(globalDb ? searchByKeywordAnd(globalDb, unigrams, limit) : []),
  ];
}

/**
 * Keyword-only prompt recall across both databases (strict AND, then broad OR).
 * This is the DEGRADED path: it runs only when the embedder is unavailable.
 * I/O: Reads from databases
 *
 * @param projectDb - Project-scoped database (or null if unavailable)
 * @param globalDb - Global database (or null if unavailable)
 * @param options - Prompt text, surface content for dedup, and optional limit
 * @returns Deduplicated array of relevant memories
 */
export function executePromptRecall(
  projectDb: Database | null,
  globalDb: Database | null,
  options: PromptRecallOptions,
): readonly Memory[] {
  const tokens = extractKeywords(options.prompt);

  if (tokens.length < MIN_MEANINGFUL_TOKENS) {
    return [];
  }

  const limit = options.limit ?? PROMPT_RECALL_LIMIT;
  const unigrams = extractUnigrams(options.prompt);

  // Tier 1: strict AND over unigrams. Misses are common, so OR still runs.
  const strict = searchStrictKeyword(projectDb, globalDb, unigrams, limit);

  // Tier 2: broad OR over unigrams + bigrams.
  const projectOr = projectDb ? searchByKeywordOr(projectDb, tokens, limit) : [];
  const globalOr = globalDb ? searchByKeywordOr(globalDb, tokens, limit) : [];

  // Merge: AND results first (higher precision), then OR results, dedup by ID.
  // Filter tag-only matches (FTS5 hit only in tag column) — usually low precision.
  // Filter against the static surface so we don't repeat what's already in context.
  const seenIds = new Set<string>();
  const merged: Memory[] = [];

  const admit = options.admit ?? admitAll;
  for (const mem of [...strict, ...projectOr, ...globalOr]) {
    if (seenIds.has(mem.id)) continue;
    seenIds.add(mem.id);

    if (!admit(mem)) continue;
    if (isTagOnlyMatch(mem, unigrams)) continue;
    if (isInSurface(mem, options.surfaceContent)) continue;

    merged.push(mem);
    if (merged.length >= limit) break;
  }

  return merged;
}

/**
 * Async prompt recall: semantic-first, keyword-AND supplemented, keyword-only
 * when the embedder fails.
 *
 * 1. Fewer than SEMANTIC_MIN_UNIGRAMS unigrams → nothing ("ok do it" prompts).
 * 2. Embed the prompt; rank active memories from both DBs that are NOT already
 *    in the surface; keep hits above SEMANTIC_COSINE_FLOOR and within
 *    SEMANTIC_RELATIVE_BAND of the best.
 * 3. Add strict keyword AND hits (tag-only matches, surface repeats, and hits
 *    whose embedding scores below MIN_COSINE_SCORE dropped).
 * 4. Embedding/ranking failure → degrade to keyword-only executePromptRecall.
 *
 * @param projectDb - Project-scoped database (or null if unavailable)
 * @param globalDb - Global database (or null if unavailable)
 * @param options - Prompt text, surface content for dedup, optional limit
 * @returns The memories, best first, and the path that produced them
 */
export async function recallForPrompt(
  projectDb: Database | null,
  globalDb: Database | null,
  options: PromptRecallOptions,
): Promise<PromptRecall> {
  const unigrams = extractUnigrams(options.prompt);
  if (unigrams.length < SEMANTIC_MIN_UNIGRAMS) {
    return { path: 'not-run', memories: [] };
  }

  const limit = options.limit ?? PROMPT_RECALL_LIMIT;
  const admit = options.admit ?? admitAll;
  const distinctThreshold = ACTIVE_COSINE_CALIBRATION?.distinctRecall ?? null;

  let semantic: readonly Memory[];
  let queryEmbedding: Float32Array;
  try {
    // The bare prompt, as /recall embeds its query: see buildQueryEmbeddingText.
    queryEmbedding = await embedLocal(buildQueryEmbeddingText(options.prompt));
    const candidates = [
      ...(projectDb ? getMemoriesWithEmbedding(projectDb) : []),
      ...(globalDb ? getMemoriesWithEmbedding(globalDb) : []),
    ].filter(({ memory }) => admit(memory) && !isInSurface(memory, options.surfaceContent));

    // Rank every candidate, drop restatements of a better hit, THEN cut to
    // SEMANTIC_LIMIT: a slot a copy of one fact would have taken goes to the
    // next distinct hit instead of being lost.
    semantic = distinctFacts(
      selectSemanticHits(
        rankBySimilarity(candidates, queryEmbedding, candidates.length, SEMANTIC_COSINE_FLOOR),
        SEMANTIC_RELATIVE_BAND,
      ),
      (mem) => mem,
      distinctThreshold,
    ).slice(0, SEMANTIC_LIMIT);
  } catch (error) {
    // Best-effort: embedder/DB failure degrades to keyword-only recall, and
    // says why so the caller can record it.
    return {
      path: 'keyword-fallback',
      reason: error instanceof Error ? error.message : String(error),
      memories: executePromptRecall(projectDb, globalDb, options),
    };
  }

  // A keyword hit is judged against MIN_COSINE_SCORE, the score under which
  // even an explicit /recall shows nothing, not SEMANTIC_COSINE_FLOOR: matching
  // every keyword is evidence of its own, the embedding only must not refute it.
  const strict = searchStrictKeyword(projectDb, globalDb, unigrams, limit).filter(
    (mem) =>
      admit(mem) &&
      !isTagOnlyMatch(mem, unigrams) &&
      !isInSurface(mem, options.surfaceContent) &&
      keywordHitStands(mem, queryEmbedding, MIN_COSINE_SCORE),
  );

  return { path: 'semantic', memories: mergePromptRecall(semantic, strict, limit, distinctThreshold) };
}
